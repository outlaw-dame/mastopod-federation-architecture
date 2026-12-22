/**
 * V6.5 Phase 5.5: AT Ingress Verifier
 *
 * Standalone service responsible for consuming raw envelopes from
 * at.firehose.raw.v1, fully decoding them, verifying cryptographic and
 * structural integrity, and emitting trusted events to at.ingress.v1.
 *
 * Verification rules (from spec):
 *   - #commit: self-certifying. Requires structural + cryptographic
 *     verification against the DID's signing key.
 *   - #identity: not self-certifying. Requires re-resolving the DID document
 *     and handle from the PLC directory / DNS.
 *   - #account: authoritative for the emitting service's hosting status.
 *   - #sync: repository state assertion. Triggers full repo refetch/rebuild.
 *
 * Failures at any step result in a structured failure event emitted to
 * at.verify-failed.v1, and NO trusted event is emitted.
 *
 * Security notes:
 *   - Events are strictly validated before trust is conferred.
 *   - Invalid signatures or malformed repos result in rejection.
 *   - Deduplication prevents replay attacks or double-processing.
 *
 * Ref: https://atproto.com/specs/event-stream (verification rules)
 */

import { POST_COLLECTION, quotedUriOf, replyRefsOf, type AtPostCounts, type AtThreadBackfill, type AtThreadPost } from './AtThreadBackfill.js';
import {
  AtAccountStatus,
  AtFirehoseRawEnvelope,
  AtIngressEvent,
  AtVerifyFailedEvent,
} from './AtIngressEvents.js';
import { AtFirehoseDecoder, FirehoseDecodeError } from './AtFirehoseDecoder.js';
import type { AtCrossSourceCommitDedupe } from './AtCrossSourceCommitDedupe.js';
import { metrics } from '../../metrics/index.js';
import { AtIngressEventClassifier } from './AtIngressEventClassifier.js';
import { AtIngressAuditPublisher } from './AtIngressAuditPublisher.js';
import { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import type { SpamEvaluator } from '../../mrf/SpamEvaluator.js';
import { buildEnvelopeFromAT } from '../../mrf/MRFActivityEnvelope.js';
import type {
  AtIngressRelevanceDecision,
  AtIngressRelevancePolicy,
} from './AtIngressRelevancePolicy.js';
import { LONG_FORM_DOCUMENT_COLLECTIONS, STARTER_PACK_REASON } from './AtIngressRelevancePolicy.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const INGRESS_TOPIC = 'at.ingress.v1';

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface AtIngressFrameStats {
  relevant?: boolean;
  reason?: string;
  /** Milliseconds spent in commit verification (CAR, signature, DID key). */
  verifyMs?: number;
  /** Milliseconds waiting for a repo rebuild slot, and rebuilding. */
  rebuildWaitMs?: number;
  rebuildMs?: number;
}

export interface AtIngressVerifier {
  /**
   * Process a raw envelope.
   * Returns true if processing completed (either success or handled failure).
   * Returns false if the event should be retried (e.g. transient network error).
   */
  /**
   * stats, when given, receives the relevance decision so the caller can
   * time relevant and irrelevant frames apart.
   */
  handleRawEvent(event: AtFirehoseRawEnvelope, stats?: AtIngressFrameStats): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Dependencies (Mocked for Phase 5.5 boundary)
// ---------------------------------------------------------------------------

export interface AtCommitVerifyOptions {
  /**
   * Whether a verified repo head may be stored for continuity checks. False
   * for repos the relevance policy only admits for single interaction
   * records, so remote heads are not kept for every repo seen.
   */
  persistHead?: boolean;
}

export interface AtCommitVerifier {
  verifyCommit(body: any, options?: AtCommitVerifyOptions): Promise<{
    isValid: boolean;
    requiresSync?: boolean;
    failureReason?: AtVerifyFailedEvent["reason"];
    reason?: string;
    ops?: Array<{
      action: 'create' | 'update' | 'delete';
      collection: string;
      rkey: string;
      cid: string | null;
      record: Record<string, unknown> | null;
    }>;
  }>;
}

export interface AtIdentityResolver {
  resolveIdentity(did: string): Promise<{
    success: boolean;
    handle?: string;
    didDocument?: Record<string, unknown>;
    reason?: string;
  }>;
  /**
   * The DID document without checking its handle, for the signing key or the
   * PDS. Checking a handle waits on servers its owner runs, so callers that
   * don't need the handle use this one where the resolver has it.
   */
  resolveDidDocument?(did: string): Promise<{
    success: boolean;
    didDocument?: Record<string, unknown>;
    reason?: string;
  }>;
  /** Drop anything cached for this DID, so the next lookup asks the authority. */
  invalidate?(did: string): Promise<void>;
}

/**
 * Told about every verified commit op right after it is published to
 * at.ingress.v1 (for instance block records, see AtBlockRelationService).
 * Must not throw; a failure is logged and never stops ingestion.
 */
export interface AtVerifiedCommitObserver {
  observeVerifiedCommit(commit: {
    did: string;
    operation: 'create' | 'update' | 'delete';
    collection: string;
    rkey: string;
    record: Record<string, unknown> | null;
  }): Promise<void>;
}

export interface AtSyncRebuilder {
  rebuildRepo(did: string, options?: { source?: string | null; recoverOnly?: boolean }): Promise<{
    success: boolean;
    reason?: string;
    /** The repo revision the head now stands at. */
    rev?: string;
    /** Records written while we weren't listening, to publish like a commit's ops. */
    recovered?: Array<{ collection: string; rkey: string; cid: string; record: Record<string, unknown> }>;
    recoveryTruncated?: boolean;
    upToDate?: boolean;
  }>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class DefaultAtIngressVerifier implements AtIngressVerifier {
  constructor(
    private readonly decoder: AtFirehoseDecoder,
    private readonly classifier: AtIngressEventClassifier,
    private readonly auditPublisher: AtIngressAuditPublisher,
    private readonly eventPublisher: EventPublisher,
    private readonly commitVerifier: AtCommitVerifier,
    private readonly identityResolver: AtIdentityResolver,
    private readonly syncRebuilder: AtSyncRebuilder,
    private readonly spamEvaluator?: SpamEvaluator,
    private readonly commitObserver?: AtVerifiedCommitObserver,
    private readonly relevancePolicy?: AtIngressRelevancePolicy,
    private readonly commitDedupe?: AtCrossSourceCommitDedupe,
  ) {}

  /**
   * A rebuild re-anchors a repo's head from its PDS (two small requests).
   * Verification of different repos runs side by side, so cap how many
   * rebuilds run at once, to spare the PDSes and the DID directory.
   */
  private rebuildsRunning = 0;
  private readonly rebuildWaiters: Array<() => void> = [];
  private static readonly MAX_CONCURRENT_REBUILDS = 16;

  private async rebuildLimited(
    did: string,
    options: { source?: string | null; recoverOnly?: boolean },
    stats?: AtIngressFrameStats,
  ): ReturnType<AtSyncRebuilder['rebuildRepo']> {
    const waitStarted = performance.now();
    while (this.rebuildsRunning >= DefaultAtIngressVerifier.MAX_CONCURRENT_REBUILDS) {
      await new Promise<void>((resolve) => this.rebuildWaiters.push(resolve));
    }
    const rebuildStarted = performance.now();
    if (stats) stats.rebuildWaitMs = Math.round(rebuildStarted - waitStarted);
    this.rebuildsRunning += 1;
    try {
      return await this.syncRebuilder.rebuildRepo(did, options);
    } finally {
      if (stats) stats.rebuildMs = Math.round(performance.now() - rebuildStarted);
      this.rebuildsRunning -= 1;
      this.rebuildWaiters.shift()?.();
    }
  }

  private threadBackfill: AtThreadBackfill | null = null;

  /** Conversation backfill, started by verified replies (see AtThreadBackfill). */
  setThreadBackfill(threadBackfill: AtThreadBackfill | null): void {
    this.threadBackfill = threadBackfill;
  }

  private scheduleRecheck: ((uri: string) => void) | null = null;

  /**
   * A second look, later, at first posts taken in only for a followed hashtag:
   * nobody here follows their authors, so their replies won't reach us otherwise.
   */
  setConversationRecheck(schedule: ((uri: string) => void) | null): void {
    this.scheduleRecheck = schedule;
  }

  /**
   * A post thread backfill read from its author's PDS and proved against the
   * repo's signed commit: screened and published like a commit's create,
   * marked thread_backfill.
   */
  async publishThreadPost(post: AtThreadPost): Promise<void> {
    const envelope = { seq: 0, source: 'thread-backfill', did: post.did, eventType: '#commit' } as unknown as AtFirehoseRawEnvelope;
    await this.publishVerifiedOps(
      envelope,
      post.did,
      post.rev,
      [{ action: 'create', collection: POST_COLLECTION, rkey: post.rkey, cid: post.cid, record: post.record }],
      { relevant: true, scope: 'author', reason: 'thread_backfill' },
      false,
      false,
      { ...(post.counts ? { engagement: post.counts } : {}) },
    );
  }

  /**
   * After a missed-frames gap: bring a followed repo's head up to date and
   * publish what it wrote meanwhile. 'current' when nothing was missed.
   */
  async recoverRepo(did: string, source: string): Promise<'recovered' | 'current' | 'failed'> {
    const result = await this.rebuildLimited(did, { source, recoverOnly: true });
    if (!result.success) return 'failed';
    if (result.upToDate) return 'current';
    const envelope = { seq: 0, source, did, eventType: '#commit' } as unknown as AtFirehoseRawEnvelope;
    await this.publishRecovered(envelope, did, result, { relevant: true, scope: 'author', reason: 'followed_or_local_external' });
    return 'recovered';
  }

  async handleRawEvent(envelope: AtFirehoseRawEnvelope, stats?: AtIngressFrameStats): Promise<boolean> {
    try {
      // 2. Decode full payload
      let decoded: any;
      try {
        const frameBytes = Buffer.from(envelope.rawCborBase64, 'base64');
        decoded = this.decoder.decodeFull(frameBytes);
      } catch (err) {
        await this.publishFailure(envelope, 'decode_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      }

      const { header, body } = decoded;

      // 3. Extract DID (header takes precedence over body)
      const did = header.did ?? body?.did ?? body?.repo ?? envelope.did;

      // 5. Route to specific verifier based on event type
      const eventType = header.t || envelope.eventType;

      // 4. Filter by relevance before any CAR, signature or DID work.
      let decision: AtIngressRelevanceDecision = { relevant: true, scope: 'all', reason: 'no_policy' };
      if (did) {
        if (this.relevancePolicy) {
          decision = await this.relevancePolicy.classifyFrame({ eventType, did, body });
        } else {
          decision = (await this.classifier.isRelevantDid(did))
            ? decision
            : { relevant: false, scope: 'interaction', reason: 'classifier' };
        }
        if (stats) {
          stats.relevant = decision.relevant;
          stats.reason = decision.reason;
        }
        metrics.atIngressRelevanceDecisions.inc({
          relevant: decision.relevant ? 'true' : 'false',
          scope: decision.scope,
          reason: decision.reason,
        });
        if (!decision.relevant) {
          // Irrelevant DIDs are silently dropped, not logged as failures.
          // Nothing was published for them, so there is nothing a replay
          // could repeat: skip the per-source replay bookkeeping, which
          // would otherwise cost two Redis round trips for nearly every
          // frame on a full relay.
          return true;
        }
      }

      // Replay guard: a frame this source already delivered and we handled.
      if (await this.classifier.isDuplicate(envelope.source, envelope.seq)) {
        await this.publishFailure(envelope, 'dedupe_rejected', { reason: 'already processed' });
        return true;
      }

      // The same commit arrives once per relay or PDS we take it from.
      const commitRev = eventType === '#commit' && typeof body?.rev === 'string' ? body.rev as string : null;
      if (commitRev && did && this.commitDedupe && await this.commitDedupe.seen(did, commitRev)) {
        metrics.atIngressCrossSourceDuplicates.inc({ source_host: sourceHostLabel(envelope.source) });
        await this.classifier.markProcessed(envelope.source, envelope.seq);
        return true;
      }

      switch (eventType) {
        case '#commit':
          // Only a commit that verified and was handled stops later copies:
          // a bad or failed copy from one source must not hide a good one.
          if (await this.handleCommit(envelope, did, body, decision, stats) && commitRev && did && this.commitDedupe) {
            await this.commitDedupe.remember(did, commitRev);
          }
          break;
        case '#identity':
          await this.handleIdentity(envelope, did);
          break;
        case '#account':
          if (await this.sourceSpeaksFor(envelope, did)) await this.handleAccount(envelope, did, body);
          break;
        case '#sync':
          if (decision.scope !== 'interaction' && await this.sourceSpeaksFor(envelope, did)) {
            await this.handleSync(envelope, did, stats);
          }
          break;
        case '#info':
          // Control frames are silently ignored.
          break;
        default:
          await this.publishFailure(envelope, 'unsupported_event', { eventType });
          break;
      }

      // 6. Mark processed to prevent replay
      await this.classifier.markProcessed(envelope.source, envelope.seq);
      return true;

    } catch (err) {
      if (isPoisonError(err)) {
        // A deterministic failure (an unserialisable value, a malformed
        // structure) fails the same way on every retry. Retrying it would
        // stall every frame behind it on the partition, so record it on
        // at.verify-failed.v1 and move on. Only a failure to record it is
        // retried.
        console.error(`[AtIngressVerifier] Dropping poison frame seq ${envelope.seq}:`, err);
        try {
          await this.publishFailure(envelope, 'processing_failed', {
            error: err instanceof Error ? err.message.slice(0, 512) : String(err).slice(0, 512),
            ...(typeof (err as { code?: unknown }).code === 'string'
              ? { code: (err as { code: string }).code }
              : {}),
          });
          return true;
        } catch (publishErr) {
          console.error(`[AtIngressVerifier] Could not record poison frame seq ${envelope.seq}:`, publishErr);
          return false;
        }
      }
      console.error(`[AtIngressVerifier] Unhandled error processing seq ${envelope.seq}:`, err);
      // Return false to indicate the message should be retried by the consumer group.
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // Event Handlers
  // -------------------------------------------------------------------------

  private async handleCommit(
    envelope: AtFirehoseRawEnvelope,
    did: string | null,
    body: any,
    decision: AtIngressRelevanceDecision,
    stats?: AtIngressFrameStats,
  ): Promise<boolean> {
    if (!did) {
      await this.publishFailure(envelope, 'decode_failed', { reason: 'missing DID in commit' });
      return false;
    }

    const interactionOnly = decision.scope === 'interaction';

    // Perform cryptographic and structural verification. Repo heads are kept
    // only for repos admitted as a whole, never for one-off interactions.
    const verifyStarted = performance.now();
    const result = await this.commitVerifier.verifyCommit(
      body,
      interactionOnly ? { persistHead: false } : undefined,
    );
    if (stats) stats.verifyMs = Math.round(performance.now() - verifyStarted);

    if (!result.isValid) {
      await this.publishFailure(
        envelope,
        result.failureReason ?? 'signature_invalid',
        { reason: result.reason },
      );
      return false;
    }

    if (result.requiresSync) {
      // A full repo rebuild is only worth it for repos admitted as a whole.
      if (interactionOnly) return false;
      const syncResult = await this.rebuildLimited(did, {
        source: envelope.source,
      }, stats);

      if (!syncResult.success) {
        await this.publishFailure(envelope, 'sync_rebuild_failed', {
          reason: syncResult.reason ?? result.reason ?? 'commit verification requested repo rebuild',
        });
        return false;
      }
      await this.publishRecovered(envelope, did, syncResult, decision);
      return true;
    }

    // Emit a trusted event for each operation in the commit
    if (result.ops) {
      const ops = this.relevancePolicy && interactionOnly
        ? await this.relevancePolicy.filterVerifiedOps(did, decision, result.ops)
        : result.ops;
      await this.publishVerifiedOps(envelope, did, body.rev, ops, decision, interactionOnly, false);
    }
    return true;
  }

  /**
   * Records a rebuild found written while we weren't listening (a dropped
   * connection longer than the relay keeps, a commit the relay never sent):
   * published like a commit's ops, marked recovered.
   */
  private async publishRecovered(
    envelope: AtFirehoseRawEnvelope,
    did: string,
    rebuild: Awaited<ReturnType<AtSyncRebuilder['rebuildRepo']>>,
    decision: AtIngressRelevanceDecision,
  ): Promise<void> {
    const recovered = rebuild.recovered ?? [];
    if (recovered.length === 0) return;
    metrics.atIngressRecoveredRecords.inc(recovered.length);
    if (rebuild.recoveryTruncated) {
      console.warn(`[AtIngressVerifier] Recovery for ${did} stopped at ${recovered.length} records; the rest of the gap is not filled`);
    }
    const ops = recovered.map((r) => ({
      action: 'create' as const,
      collection: r.collection,
      rkey: r.rkey,
      cid: r.cid,
      record: r.record,
    }));
    await this.publishVerifiedOps(envelope, did, rebuild.rev ?? '', ops, decision, false, true);
  }

  private async publishVerifiedOps(
    envelope: AtFirehoseRawEnvelope,
    did: string,
    rev: string,
    ops: Array<{ action: 'create' | 'update' | 'delete'; collection: string; rkey: string; cid: string | null; record?: Record<string, unknown> | null }>,
    decision: AtIngressRelevanceDecision,
    interactionOnly: boolean,
    recovered: boolean,
    backfill?: { engagement?: AtPostCounts },
  ): Promise<void> {
    {
      let publishedInteraction = false;
      for (const op of ops) {
        // Content terms on post edits (creates go through the full spam evaluation below).
        if (this.spamEvaluator && op.record && op.action === 'update' && op.collection === 'app.bsky.feed.post') {
          const edited = buildEnvelopeFromAT({ did, collection: op.collection, rkey: op.rkey, record: op.record });
          const termDecision = edited
            ? this.spamEvaluator.screenAtContentTerms(edited, op.record as Record<string, unknown>)
            : null;
          if (termDecision) {
            console.info('[AtIngressVerifier] AT post edit suppressed by content terms', { did, rkey: op.rkey });
            continue;
          }
        }

        // Spam evaluation: post creates and long-form document writes.
        if (
          this.spamEvaluator &&
          op.record &&
          ((op.action === 'create' && op.collection === 'app.bsky.feed.post') ||
            // Long-form documents are taken from repos nobody here follows,
            // so they are checked on every write, edits included.
            ((op.action === 'create' || op.action === 'update') && LONG_FORM_DOCUMENT_COLLECTIONS.has(op.collection)))
        ) {
          const envelope_ = buildEnvelopeFromAT({
            did,
            collection: op.collection,
            rkey: op.rkey,
            record: op.record,
          });
          if (envelope_) {
            let spamDecision: import('../../mrf/SpamEvaluator.js').SpamDecision | null = null;
            try {
              spamDecision = await this.spamEvaluator.evaluateAt(envelope_, { record: op.record as Record<string, unknown> });
            } catch (err) {
              // Fail-open: spam check errors must not drop legitimate content.
              console.warn(`[AtIngressVerifier] Spam evaluation error for ${did}/${op.rkey}:`, err);
            }
            if (spamDecision && (spamDecision.appliedAction === 'filter' || spamDecision.appliedAction === 'reject')) {
              console.info(
                `[AtIngressVerifier] AT post suppressed by spam evaluator`,
                { did, rkey: op.rkey, moduleId: spamDecision.moduleId, action: spamDecision.appliedAction },
              );
              continue;
            }
          }
        }

        const ingressEvent: AtIngressEvent = {
          seq: envelope.seq,
          did,
          eventType: '#commit',
          verifiedAt: new Date().toISOString(),
          source: envelope.source,
          ...(backfill
            ? { admission: 'thread_backfill' as const }
            : decision.reason === 'standard_site_document' ? { admission: 'standard_site' as const }
              : decision.reason === 'followed_tag_post' ? { admission: 'followed_tag' as const }
                : decision.reason === STARTER_PACK_REASON ? { admission: 'starter_pack' as const } : {}),
          ...(recovered ? { recovered: true as const } : {}),
          commit: {
            rev,
            operation: op.action,
            collection: op.collection,
            rkey: op.rkey,
            cid: op.cid,
            record: op.record,
            signatureValid: true,
            ...(backfill?.engagement ? { engagement: backfill.engagement } : {}),
          },
        };

        await this.eventPublisher.publish(INGRESS_TOPIC, ingressEvent as any);
        if (interactionOnly) publishedInteraction = true;

        // A reply brings in the rest of its conversation (not for posts that
        // were themselves brought in that way).
        if (
          this.threadBackfill &&
          !backfill &&
          op.action === 'create' &&
          op.collection === POST_COLLECTION &&
          op.record &&
          replyRefsOf(op.record)
        ) {
          void this.threadBackfill.triggerFromReply({ did, rkey: op.rkey, record: op.record });
        }

        // The post it quotes, from its author's PDS (one step), and a later look
        // at a tagged first post's replies.
        if (this.threadBackfill && !backfill && op.action === 'create' && op.collection === POST_COLLECTION && op.record) {
          if (quotedUriOf(op.record)) void this.threadBackfill.fetchQuoted(op.record);
          if (decision.reason === 'followed_tag_post' && !replyRefsOf(op.record) && this.scheduleRecheck) {
            this.scheduleRecheck(`at://${did}/${POST_COLLECTION}/${op.rkey}`);
          }
        }

        if (this.commitObserver) {
          try {
            await this.commitObserver.observeVerifiedCommit({
              did,
              operation: op.action,
              collection: op.collection,
              rkey: op.rkey,
              record: op.record ?? null,
            });
          } catch (err) {
            console.warn(`[AtIngressVerifier] Commit observer failed for ${did}/${op.collection}/${op.rkey}:`, err);
          }
        }
      }
      if (publishedInteraction && this.relevancePolicy) {
        try {
          await this.relevancePolicy.noteInteractionPublished(did);
        } catch (err) {
          // Best effort: only later deletes from this repo depend on it, and
          // the trusted events are already published.
          console.warn(`[AtIngressVerifier] Interaction marker failed for ${did}:`, err);
        }
      }
    }
  }

  private async handleIdentity(envelope: AtFirehoseRawEnvelope, did: string | null): Promise<void> {
    if (!did) {
      await this.publishFailure(envelope, 'decode_failed', { reason: 'missing DID in identity event' });
      return;
    }

    // Identity events are hints; we must re-resolve from authority, and a
    // cached document is exactly what the event says may be out of date.
    await this.identityResolver.invalidate?.(did);
    const result = await this.identityResolver.resolveIdentity(did);

    if (!result.success || !result.didDocument) {
      await this.publishFailure(envelope, 'did_resolution_failed', { reason: result.reason });
      return;
    }

    const ingressEvent: AtIngressEvent = {
      seq: envelope.seq,
      did,
      eventType: '#identity',
      verifiedAt: new Date().toISOString(),
      source: envelope.source,
      identity: {
        // A DID document need not claim a handle; leave the field out then.
        ...(typeof result.handle === 'string' ? { handle: result.handle } : {}),
        didDocument: result.didDocument,
      },
    };

    await this.eventPublisher.publish(INGRESS_TOPIC, ingressEvent as any);
  }

  /**
   * A PDS speaks only for the accounts it hosts. Commits are signed by the
   * account's key, so any source may carry them, but an #account or #sync
   * frame is a bare claim: from a PDS it counts only when the account's DID
   * document names that PDS. Otherwise any PDS we listen to could mark other
   * people's accounts deleted or taken down and wipe them from search.
   * Relays keep their current standing.
   */
  private async sourceSpeaksFor(envelope: AtFirehoseRawEnvelope, did: string | null): Promise<boolean> {
    if (envelope.sourceType !== 'pds' || !did) return true;
    const sourceHost = hostOf(envelope.source);
    const result = await (this.identityResolver.resolveDidDocument?.(did)
      ?? this.identityResolver.resolveIdentity(did));
    if (!result.success || !result.didDocument) {
      await this.publishFailure(envelope, 'did_resolution_failed', result.reason ? { reason: result.reason } : {});
      return false;
    }
    const pdsHost = atprotoPdsHost(result.didDocument);
    if (sourceHost && pdsHost && sourceHost === pdsHost) return true;
    await this.publishFailure(envelope, 'source_not_authoritative', {
      reason: 'PDS frame about an account the DID document hosts elsewhere',
      sourceHost: sourceHost ?? 'unknown',
      pdsHost: pdsHost ?? 'none',
    });
    return false;
  }

  private async handleAccount(envelope: AtFirehoseRawEnvelope, did: string | null, body: any): Promise<void> {
    if (!did) {
      await this.publishFailure(envelope, 'decode_failed', { reason: 'missing DID in account event' });
      return;
    }

    const active = body.active === true;
    // The firehose omits status for active accounts, and the lexicon lets
    // relays add new values. Carry a short string through and leave the
    // field out otherwise: the event publisher refuses undefined values.
    const status = normaliseAccountStatus(body.status);

    const ingressEvent: AtIngressEvent = {
      seq: envelope.seq,
      did,
      eventType: '#account',
      verifiedAt: new Date().toISOString(),
      source: envelope.source,
      account: {
        active,
        ...(status ? { status } : {}),
      },
    };

    await this.eventPublisher.publish(INGRESS_TOPIC, ingressEvent as any);
  }

  private async handleSync(envelope: AtFirehoseRawEnvelope, did: string | null, stats?: AtIngressFrameStats): Promise<void> {
    if (!did) {
      await this.publishFailure(envelope, 'decode_failed', { reason: 'missing DID in sync event' });
      return;
    }

    // Sync events trigger a full repo rebuild; they are NOT forwarded to ingress.v1
    const result = await this.rebuildLimited(did, {
      source: envelope.source,
    }, stats);

    if (!result.success) {
      await this.publishFailure(envelope, 'sync_rebuild_failed', { reason: result.reason });
      return;
    }
    await this.publishRecovered(envelope, did, result, { relevant: true, scope: 'author', reason: 'followed_or_local_external' });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private async publishFailure(
    envelope: AtFirehoseRawEnvelope,
    reason: AtVerifyFailedEvent['reason'],
    details?: Record<string, unknown>,
  ): Promise<void> {
    const failureEvent: AtVerifyFailedEvent = {
      seq: envelope.seq,
      did: envelope.did,
      source: envelope.source,
      eventType: envelope.eventType,
      failedAt: new Date().toISOString(),
      reason,
      details,
    };

    await this.auditPublisher.publishVerifyFailed(failureEvent);
  }
}

const ACCOUNT_STATUS_PATTERN = /^[a-z][a-zA-Z0-9]{0,63}$/;

function normaliseAccountStatus(value: unknown): AtAccountStatus | undefined {
  return typeof value === 'string' && ACCOUNT_STATUS_PATTERN.test(value)
    ? (value as AtAccountStatus)
    : undefined;
}

/**
 * True for errors that will repeat on every retry of the same frame: errors
 * that say so (`transient === false`, like SafeJsonError) and JavaScript
 * range and syntax errors. Network and storage errors are left to retry.
 */
export function isPoisonError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as { transient?: unknown }).transient === false) return true;
  return err instanceof RangeError || err instanceof SyntaxError;
}

/** Host of a configured firehose source, for a bounded metric label. */
function sourceHostLabel(source: string): string {
  try {
    return new URL(source).host || "unknown";
  } catch {
    return "unknown";
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Host of the #atproto_pds service in a DID document, if it has one. */
export function atprotoPdsHost(didDocument: Record<string, unknown>): string | null {
  const services = didDocument['service'];
  if (!Array.isArray(services)) return null;
  for (const service of services) {
    if (!service || typeof service !== 'object') continue;
    const { id, type, serviceEndpoint } = service as Record<string, unknown>;
    const isPds = (typeof id === 'string' && (id === '#atproto_pds' || id.endsWith('#atproto_pds'))) &&
      (type === undefined || type === 'AtprotoPersonalDataServer');
    if (!isPds || typeof serviceEndpoint !== 'string') continue;
    const host = hostOf(serviceEndpoint);
    if (host) return host;
  }
  return null;
}
