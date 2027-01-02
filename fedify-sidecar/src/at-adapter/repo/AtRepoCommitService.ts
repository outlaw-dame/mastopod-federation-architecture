/**
 * Commits repository writes to the account's real ATProto repository.
 *
 * One shared write path for every record the sidecar writes for a hosted account, whichever protocol the intent came
 * from: an ActivityPub activity projected to ATProto and a record written natively over XRPC both become canonical
 * intents, and the projection worker hands their ops here. Each call is one `applyWrites` on the account's Pod
 * repository shard (plan v2 §2.4): the shard checks the writes, builds the MST commit, has it signed by the signing
 * service and stores it in one transaction. Nothing about the repository (heads, revisions, blocks) is kept here.
 *
 * After the commit lands:
 *  - the alias store gets each record's real CID, the commit's revision and CID;
 *  - `at.commit.v1` (internal topic: AT→AP bridging and search) and `at.egress.v1` carry the real CIDs and revision.
 *
 * `at.commit.v1` is an internal event, not a relay frame: the firehose (`#commit` frames to relays) is built from the
 * shard's outbox in Phase 3, and until then the firehose publisher does not turn these events into frames.
 *
 * Retries: the caller passes an idempotency key derived from the event it is handling, so a redelivered event, or the
 * client's own retry of a request that did land, is answered from the shard's stored receipt instead of committing
 * twice.
 */

import type { AtAliasStore } from './AtAliasStore.js';
import type { AtCommitV1, AtEgressV1, AtRepoOpV1 } from '../events/AtRepoEvents.js';
import type { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import type { PodRepoClient, PodRepoWrite } from './PodRepoClient.js';
import { PodRepoError } from './PodRepoClient.js';
import type { AtprotoRepositoryReadiness } from './AtprotoRepositoryReadiness.js';
import type { AtBlockRecordsReplaced } from '../blocks/AtBlockRelationService.js';
import type { AtLocalFollowObserver } from '../ingress/AtIngressRelevancePolicy.js';

/** Bridge metadata kept with the shard's outbox row is capped by the shard at 16 KiB; stay well under it. */
const MAX_INTERNAL_JSON_BYTES = 8 * 1024;

export interface AtRepoCommitResult {
  did: string;
  rev: string;
  commitCid: string;
  ops: Array<AtRepoOpV1 & { uri: string; cid: string | null }>;
}

export interface AtRepoCommitWriter {
  /** Commit `ops` (one account, one commit). */
  commit(ops: AtRepoOpV1[], options: { idempotencyKey: string }): Promise<AtRepoCommitResult>;
  /** Whether the account's repository holds a record at collection/rkey. */
  recordExists(did: string, collection: string, rkey: string): Promise<boolean>;
  /** The record's current value, or null when the repository holds none (one read, like recordExists). */
  getRecordValue?(did: string, collection: string, rkey: string): Promise<Record<string, unknown> | null>;
  /** Fail closed (AtprotoRepositoryNotReadyError) when the repository service cannot take writes. */
  assertReady?(): Promise<void>;
}

/** Who keeps state per record, told when the shard replaced earlier copies of a record. */
export interface AtReplacedRecordObservers {
  follows?: AtLocalFollowObserver;
  blocks?: { replaced(replaced: AtBlockRecordsReplaced): Promise<void> };
}

export class AtRepoCommitService implements AtRepoCommitWriter {
  public constructor(
    private readonly podRepo: PodRepoClient,
    private readonly aliasStore: AtAliasStore,
    private readonly eventPublisher: EventPublisher,
    private readonly readiness?: Pick<AtprotoRepositoryReadiness, 'assertReady'>,
    private readonly observers: AtReplacedRecordObservers = {},
  ) {}

  public async assertReady(): Promise<void> {
    await this.readiness?.assertReady();
  }

  public async recordExists(did: string, collection: string, rkey: string): Promise<boolean> {
    return (await this.getRecordValue(did, collection, rkey)) !== null;
  }

  public async getRecordValue(did: string, collection: string, rkey: string): Promise<Record<string, unknown> | null> {
    await this.readiness?.assertReady();
    try {
      const record = await this.podRepo.getRecord(did, collection, rkey);
      return record.value && typeof record.value === 'object' ? record.value : {};
    } catch (error) {
      if (error instanceof PodRepoError && error.status === 404 && error.error === 'RecordNotFound') return null;
      throw error;
    }
  }

  public async commit(ops: AtRepoOpV1[], options: { idempotencyKey: string }): Promise<AtRepoCommitResult> {
    if (ops.length === 0) throw new Error('Cannot commit with no ops');
    const did = ops[0]!.did;
    if (!did || ops.some((op) => op.did !== did)) throw new Error('All ops of one commit must belong to one account');
    // Fail closed before anything is written anywhere.
    await this.readiness?.assertReady();

    const writes: PodRepoWrite[] = ops.map((op) => {
      if (op.opType === 'delete') return { action: 'delete', collection: op.collection, rkey: op.rkey };
      const record = (op.record && typeof op.record === 'object' ? op.record : {}) as Record<string, unknown>;
      return {
        action: op.opType,
        collection: op.collection,
        rkey: op.rkey,
        value: { ...record, $type: typeof record['$type'] === 'string' ? record['$type'] : op.collection },
      };
    });

    const result = await this.podRepo.applyWrites({
      did,
      writes,
      idempotencyKey: options.idempotencyKey,
      internal: internalMetadata(ops),
    });

    const now = new Date().toISOString();
    const committed = ops.map((op, index) => {
      const written = result.results[index];
      return {
        ...op,
        uri: written?.uri ?? `at://${did}/${op.collection}/${op.rkey}`,
        cid: written?.cid ?? null,
      };
    });

    for (const op of committed) {
      if (op.opType === 'delete') await this.aliasStore.markDeleted(op.canonicalRefId, now);
      else if (op.cid) await this.aliasStore.updateCidAndRev(op.canonicalRefId, op.cid, result.commit.rev, result.commit.cid);
    }

    if (result.removed?.length) await this.forgetRemoved(did, result.removed, ops, now);

    const commitOps = await Promise.all(committed.map(async (op) => {
      const alias = await this.aliasStore.getByCanonicalRefId(op.canonicalRefId);
      return {
        action: op.opType,
        collection: op.collection,
        rkey: op.rkey,
        canonicalRefId: op.canonicalRefId,
        uri: op.uri,
        ...(op.cid ? { cid: op.cid } : {}),
        ...(typeof alias?.subjectDid === 'string' ? { subjectDid: alias.subjectDid } : {}),
        ...(typeof alias?.subjectUri === 'string' ? { subjectUri: alias.subjectUri } : {}),
        ...(typeof alias?.subjectCid === 'string' ? { subjectCid: alias.subjectCid } : {}),
        ...(typeof alias?.reactionContent === 'string' ? { reactionContent: alias.reactionContent } : {}),
        ...(alias?.reactionEmoji ? { reactionEmoji: alias.reactionEmoji } : {}),
        record: op.record as Record<string, unknown> | null | undefined,
        ...(op.bridge ? { bridge: op.bridge } : {}),
      };
    }));

    const commitEvent: AtCommitV1 = {
      did,
      canonicalAccountId: ops[0]!.canonicalAccountId || 'unknown',
      rev: result.commit.rev,
      commitCid: result.commit.cid,
      // applyWrites does not answer the previous head; the Phase 3 firehose takes `since`/`prevData` from the outbox.
      prevCommitCid: null,
      repoVersion: 3,
      ops: commitOps,
      emittedAt: now,
    };
    await this.eventPublisher.publish('at.commit.v1', commitEvent as any);

    for (const op of committed) {
      const egressEvent: AtEgressV1 = {
        did,
        canonicalAccountId: op.canonicalAccountId,
        kind: egressKind(op.collection),
        canonicalRefId: op.canonicalRefId,
        atUri: op.uri,
        ...(op.cid ? { cid: op.cid } : {}),
        emittedAt: now,
      };
      await this.eventPublisher.publish('at.egress.v1', egressEvent as any);
    }

    return { did, rev: result.commit.rev, commitCid: result.commit.cid, ops: committed };
  }

  /**
   * Earlier copies of a follow, block, like or repost, which the shard deleted with this commit. Only what is kept
   * here about those records goes: the account still follows, blocks, likes or reposts the subject, so no
   * `at.commit.v1` delete is published that a bridge could read as undoing it.
   * The commit has landed, so a failure here is not the write's failure.
   */
  private async forgetRemoved(did: string, uris: string[], ops: AtRepoOpV1[], deletedAt: string): Promise<void> {
    try {
      for (const op of ops) {
        const prefix = `at://${did}/${op.collection}/`;
        const rkeys = uris.filter((uri) => uri.startsWith(prefix)).map((uri) => uri.slice(prefix.length));
        if (op.opType === 'delete' || rkeys.length === 0) continue;
        await this.observers.blocks?.replaced({
          by: {
            repoDid: did,
            operation: op.opType,
            collection: op.collection,
            rkey: op.rkey,
            record: op.record as Record<string, unknown> | null,
            source: 'local-repo',
          },
          rkeys,
        });
      }
      for (const uri of new Set(uris)) {
        const [repoDid, collection, rkey] = uri.slice('at://'.length).split('/');
        if (repoDid !== did || !collection || !rkey) continue;
        const alias = await this.aliasStore.getByRecord(did, collection, rkey);
        if (!alias) continue;
        await this.aliasStore.markDeleted(alias.canonicalRefId, deletedAt);
        if (alias.collection !== 'app.bsky.graph.follow') continue;
        await this.observers.follows?.observeLocalFollow({
          action: 'delete',
          followRefId: alias.canonicalRefId,
          subjectDid: alias.subjectDid ?? null,
        });
      }
    } catch {
      // A stale alias keeps a followed account's posts coming in at worst; the repository itself is right.
    }
  }
}

function egressKind(collection: string): AtEgressV1['kind'] {
  switch (collection) {
    case 'app.bsky.actor.profile': return 'profile';
    case 'site.standard.document': return 'article';
    case 'app.bsky.graph.follow': return 'follow';
    case 'app.bsky.graph.block': return 'block';
    case 'app.bsky.graph.listblock': return 'listblock';
    case 'app.bsky.graph.list': return 'list';
    case 'app.bsky.graph.listitem': return 'listitem';
    case 'app.bsky.graph.starterpack': return 'starterpack';
    case 'app.bsky.graph.referencelistoptout': return 'referencelistoptout';
    case 'app.bsky.feed.like': return 'like';
    case 'org.activitypods.emojiReaction': return 'emojiReaction';
    case 'app.bsky.feed.repost': return 'repost';
    default: return 'post';
  }
}

/** What the shard keeps with the commit's outbox row for the Phase 3 `at.commit.v1` (bridge metadata), bounded. */
function internalMetadata(ops: AtRepoOpV1[]): Record<string, unknown> {
  const full = {
    source: 'fedify-sidecar',
    canonicalAccountId: ops[0]?.canonicalAccountId ?? null,
    ops: ops.map((op) => ({
      collection: op.collection,
      rkey: op.rkey,
      canonicalRefId: op.canonicalRefId,
      ...(op.bridge ? { bridge: op.bridge } : {}),
    })),
  };
  if (Buffer.byteLength(JSON.stringify(full)) <= MAX_INTERNAL_JSON_BYTES) return full;
  const lean = {
    source: 'fedify-sidecar',
    canonicalAccountId: ops[0]?.canonicalAccountId ?? null,
    ops: ops.map((op) => ({ collection: op.collection, rkey: op.rkey, canonicalRefId: op.canonicalRefId })),
  };
  if (Buffer.byteLength(JSON.stringify(lean)) <= MAX_INTERNAL_JSON_BYTES) return lean;
  return { source: 'fedify-sidecar', canonicalAccountId: ops[0]?.canonicalAccountId ?? null, truncated: true };
}
