/**
 * V6.5 Phase 7: Default AT Write Gateway
 *
 * Orchestrates the canonical-first XRPC write flow:
 *
 *   1. Normalize XRPC input → CanonicalMutationEnvelope
 *   2. Evaluate write policy
 *   3. Register result waiter BEFORE submitting (to survive fast-projection race)
 *   4. Submit envelope to CanonicalClientWriteService (Tier 1)
 *   5. Await projected AT result (URI + CID) from AtWriteResultStore
 *   6. Return Lexicon-compliant XRPC response
 *
 * Design note on ordering: waitForResult is called before applyClientMutation.
 * This ensures the XRPC route never misses a result that arrives before the
 * await is registered — InMemoryAtWriteResultStore handles this via its
 * earlyResults fast-path.
 *
 * For deleteRecord, no URI/CID is needed in the response, so the route
 * fires-and-confirms without waiting for the projection result.
 */

import { XrpcErrors } from '../xrpc/middleware/XrpcErrorMapper.js';
import type {
  AtCreateRecordInput,
  AtPutRecordInput,
  AtDeleteRecordInput,
  AtWriteResult,
  AtDeleteResult,
  AtWriteGateway,
  AtWriteNormalizer,
  AtWritePolicyGate,
  CanonicalClientWriteService,
} from './AtWriteTypes.js';
import type { AtWriteResultStore } from './AtWriteResultStore.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { IdentityBindingSyncService } from '../identity/IdentityBindingSyncService.js';
import { traceIdentitySync, type IdentitySyncLogger } from '../identity/IdentitySyncTrace.js';
import type { ContentTermScreen } from '../../content-terms/ContentTermScreen.js';
import { buildEnvelopeFromAT } from '../../mrf/MRFActivityEnvelope.js';

// ---------------------------------------------------------------------------
// Dependencies injection interface
// ---------------------------------------------------------------------------

export interface DefaultAtWriteGatewayDeps {
  normalizer: AtWriteNormalizer;
  policyGate: AtWritePolicyGate;
  writeService: CanonicalClientWriteService;
  resultStore: AtWriteResultStore;
  identityBindingSyncService?: IdentityBindingSyncService;
  logger?: IdentitySyncLogger;
  /** How long to wait for the projected result before returning 503 (default 10 s) */
  writeTimeoutMs?: number;
  /** The operator's content terms: a post that matches an enforced term is refused before it is committed. */
  contentTerms?: () => ContentTermScreen | null;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class DefaultAtWriteGateway implements AtWriteGateway {
  private readonly normalizer: AtWriteNormalizer;
  private readonly policyGate: AtWritePolicyGate;
  private readonly writeService: CanonicalClientWriteService;
  private readonly resultStore: AtWriteResultStore;
  private readonly identityBindingSyncService?: IdentityBindingSyncService;
  private readonly logger?: IdentitySyncLogger;
  private readonly writeTimeoutMs: number;
  private readonly contentTerms?: () => ContentTermScreen | null;

  constructor(deps: DefaultAtWriteGatewayDeps) {
    this.normalizer    = deps.normalizer;
    this.policyGate    = deps.policyGate;
    this.writeService  = deps.writeService;
    this.resultStore   = deps.resultStore;
    this.identityBindingSyncService = deps.identityBindingSyncService;
    this.logger = deps.logger;
    this.writeTimeoutMs = deps.writeTimeoutMs ?? 10_000;
    this.contentTerms = deps.contentTerms;
  }

  async createRecord(
    input: AtCreateRecordInput,
    auth: AtSessionContext
  ): Promise<AtWriteResult> {
    return this.executeWithIdentitySyncFallback(input.repo, async () => {
      const envelope = await this.normalizer.normalizeCreate(input, auth);
      const committed = await this._enforcePolicy(envelope, auth);

      // Register waiter BEFORE submit — see design note above
      const resultPromise = this.resultStore.waitForResult(
        envelope.clientMutationId,
        this.writeTimeoutMs
      );

      await this.writeService.applyClientMutation(envelope);

      const result = await resultPromise;
      if (!result) {
        throw XrpcErrors.writeTimeout();
      }
      committed();
      return result;
    });
  }

  async putRecord(
    input: AtPutRecordInput,
    auth: AtSessionContext
  ): Promise<AtWriteResult> {
    return this.executeWithIdentitySyncFallback(input.repo, async () => {
      const envelope = await this.normalizer.normalizePut(input, auth);
      const committed = await this._enforcePolicy(envelope, auth);

      const resultPromise = this.resultStore.waitForResult(
        envelope.clientMutationId,
        this.writeTimeoutMs
      );

      await this.writeService.applyClientMutation(envelope);

      const result = await resultPromise;
      if (!result) {
        throw XrpcErrors.writeTimeout();
      }
      committed();
      return result;
    });
  }

  async deleteRecord(
    input: AtDeleteRecordInput,
    auth: AtSessionContext
  ): Promise<AtDeleteResult> {
    return this.executeWithIdentitySyncFallback(input.repo, async () => {
      const envelope = await this.normalizer.normalizeDelete(input, auth);
      await this._enforcePolicy(envelope, auth);

      await this.writeService.applyClientMutation(envelope);

      // Delete returns empty body per Lexicon spec — no URI/CID to correlate
      return {};
    });
  }

  private async executeWithIdentitySyncFallback<T>(
    repo: string,
    fn: () => Promise<T>
  ): Promise<T> {
    try {
      traceIdentitySync(this.logger, 'debug', 'write:first-attempt', { repo });
      return await fn();
    } catch (error) {
      if (!this.identityBindingSyncService) {
        traceIdentitySync(this.logger, 'warn', 'write:no-sync-service', {
          repo,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      if (!this.isIdentityOrRepoMiss(error)) {
        traceIdentitySync(this.logger, 'warn', 'write:not-syncable-error', {
          repo,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      traceIdentitySync(this.logger, 'info', 'write:sync-fallback-triggered', {
        repo,
        error: error instanceof Error ? error.message : String(error),
      });

      const synced = repo.startsWith('did:')
        ? await this.identityBindingSyncService.syncByDid(repo)
        : await this.identityBindingSyncService.syncByHandle(repo);

      traceIdentitySync(this.logger, 'debug', 'write:sync-result', {
        repo,
        synced,
      });

      if (!synced) {
        traceIdentitySync(this.logger, 'warn', 'write:sync-returned-false', {
          repo,
        });
        throw error;
      }

      // Retry exactly once after successful sync.
      traceIdentitySync(this.logger, 'info', 'write:retry-after-sync', {
        repo,
      });
      try {
        const result = await fn();
        traceIdentitySync(this.logger, 'info', 'write:retry-success', {
          repo,
        });
        return result;
      } catch (retryError) {
        traceIdentitySync(this.logger, 'warn', 'write:retry-failed', {
          repo,
          error: retryError instanceof Error ? retryError.message : String(retryError),
        });
        throw retryError;
      }
    }
  }

  /**
   * A post (created or edited) by one of our users, through an ATProto client, before it is committed.
   * Returns what to do once it is.
   */
  private async _screenContentTerms(envelope: Parameters<AtWritePolicyGate['evaluate']>[0], did: string): Promise<() => void> {
    const screen = this.contentTerms?.();
    if (!screen || envelope.mutationType !== 'post_create') return () => undefined;
    const payload = envelope.payload;
    const collection = typeof payload['_collection'] === 'string' ? payload['_collection'] : 'app.bsky.feed.post';
    const repo = typeof payload['_atRepo'] === 'string' ? payload['_atRepo'] : envelope.canonicalAccountId;
    const rkey = typeof payload['_rkey'] === 'string' ? payload['_rkey'] : 'new';
    const view = buildEnvelopeFromAT({ did: repo, collection, rkey, record: payload });
    const decision = await screen.screenLocalAtproto(payload, view?.content.text ?? null, view?.content.hashtags ?? [], `at://${repo}/${collection}/${rkey}`);
    if (decision?.appliedAction === 'reject') {
      throw XrpcErrors.invalidRequest("This post contains a word or hashtag this server doesn't allow");
    }
    return () => screen.committedAtproto(payload, view?.content.text ?? null, view?.content.hashtags ?? [], did);
  }

  private isIdentityOrRepoMiss(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;

    const err = error as { code?: string; type?: string; message?: string };
    const code = String(err.code ?? err.type ?? '');
    const message = String(err.message ?? '');

    return (
      code === 'IDENTITY_BINDING_NOT_FOUND' ||
      code === 'ACCOUNT_NOT_FOUND' ||
      code === 'REPO_NOT_FOUND' ||
      code === 'UNKNOWN_REPO' ||
      message.includes('Identity binding not found') ||
      message.includes('Account not found') ||
      message.includes('Repo not found') ||
      message.includes('Unknown repo')
    );
  }

  // --------------------------------------------------------------------------
  // Policy enforcement
  // --------------------------------------------------------------------------

  private async _enforcePolicy(
    envelope: Parameters<AtWritePolicyGate['evaluate']>[0],
    auth: AtSessionContext
  ): Promise<() => void> {
    const decision = await this.policyGate.evaluate(envelope, auth);
    if (decision.decision !== 'REJECT') return this._screenContentTerms(envelope, auth.did);

    const msg = decision.message ?? 'Write rejected by policy';
    switch (decision.reasonCode) {
      case 'UnsupportedCollection':
        throw XrpcErrors.unsupportedCollection(msg);
      case 'Forbidden':
        throw XrpcErrors.forbidden(msg);
      case 'WriteNotAllowed':
        throw XrpcErrors.writeNotAllowed(msg);
      case 'BlockedActor':
        throw XrpcErrors.blockedActor(msg);
      case 'BlockedByActor':
        throw XrpcErrors.blockedByActor(msg);
      case 'InvalidRequest':
        throw XrpcErrors.invalidRequest(msg);
      default:
        throw XrpcErrors.writeNotAllowed(msg);
    }
  }
}
