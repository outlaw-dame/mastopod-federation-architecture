import type { AtSyncRebuilder } from "./AtIngressVerifier.js";
import {
  RegistryError,
  RegistryErrorCode,
  type AtprotoRepoRegistry,
} from "../../atproto/repo/AtprotoRepoRegistry.js";
import type { RepositoryState } from "../../atproto/repo/AtprotoRepoState.js";
import { HttpAtIdentityResolver } from "./HttpAtIdentityResolver.js";
import { AtIngressHttpClient } from "./AtIngressHttpClient.js";
import { isValidDid } from "../identity/HandleResolutionReader.js";
import { readSignedCommitFromCar } from "./ProductionAtCommitVerifier.js";

/**
 * Re-anchors a repo whose firehose chain broke (a missed commit, a #sync, a
 * tooBig commit): the PDS's latest signed commit becomes the stored head, so
 * the next commit's prevData can be checked against its MST data root.
 *
 * Only the head is needed, so only the commit block is fetched
 * (getLatestCommit, then getBlocks for that one CID, a few hundred bytes),
 * not the whole repo: a full getRepo export ran 100 to 165 seconds for large
 * repos and held its whole intake batch meanwhile. The commit is checked
 * against its CID and the DID's signing key before it is stored.
 */

export interface HttpAtSyncRebuilderOptions {
  repoRegistry: AtprotoRepoRegistry;
  identityResolver: HttpAtIdentityResolver;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  /** No longer used: rebuilds fetch only the commit block, never the whole repo. */
  maxRepoBytes?: number;
  maxJsonBytes?: number;
  didFailureCacheTtlMs?: number;
  originFailureCacheTtlMs?: number;
}

interface SyncRebuildFailureCacheEntry {
  reason: string;
  expiresAt: number;
}

interface SyncRebuildResult {
  success: boolean;
  reason?: string;
}

export class HttpAtSyncRebuilder implements AtSyncRebuilder {
  private readonly repoRegistry: AtprotoRepoRegistry;
  private readonly identityResolver: HttpAtIdentityResolver;
  private readonly httpClient: AtIngressHttpClient;
  private readonly maxJsonBytes: number;
  private readonly didFailureCacheTtlMs: number;
  private readonly originFailureCacheTtlMs: number;
  private readonly didFailureCache = new Map<string, SyncRebuildFailureCacheEntry>();
  private readonly originFailureCache = new Map<string, SyncRebuildFailureCacheEntry>();
  private readonly inFlightRebuilds = new Map<string, Promise<SyncRebuildResult>>();

  public constructor(options: HttpAtSyncRebuilderOptions) {
    this.repoRegistry = options.repoRegistry;
    this.identityResolver = options.identityResolver;
    this.httpClient = new AtIngressHttpClient({
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxAttempts: options.maxAttempts,
    });
    this.maxJsonBytes = clampInteger(options.maxJsonBytes ?? 64_000, 8_192, 1_000_000);
    this.didFailureCacheTtlMs = clampInteger(options.didFailureCacheTtlMs ?? 60_000, 0, 10 * 60_000);
    this.originFailureCacheTtlMs = clampInteger(options.originFailureCacheTtlMs ?? 30_000, 0, 10 * 60_000);
  }

  public async rebuildRepo(
    did: string,
    options: { source?: string | null } = {},
  ): Promise<SyncRebuildResult> {
    if (!isValidDid(did)) {
      return { success: false, reason: `Unsupported or invalid DID: ${did}` };
    }

    const now = Date.now();
    const cachedFailure = this.didFailureCache.get(did);
    if (cachedFailure && cachedFailure.expiresAt > now) {
      return { success: false, reason: cachedFailure.reason };
    }
    if (cachedFailure) {
      this.didFailureCache.delete(did);
    }

    const inFlight = this.inFlightRebuilds.get(did);
    if (inFlight) {
      return inFlight;
    }

    const rebuildPromise = this.rebuildRepoInner(did, options).finally(() => {
      this.inFlightRebuilds.delete(did);
    });
    this.inFlightRebuilds.set(did, rebuildPromise);
    return rebuildPromise;
  }

  private async rebuildRepoInner(
    did: string,
    options: { source?: string | null },
  ): Promise<SyncRebuildResult> {
    void options;
    try {
      let identity = await this.identityResolver.resolveDocument(did);
      if (!identity.pdsEndpoint) {
        return {
          success: false,
          reason: `DID document for ${did} did not contain a valid AtprotoPersonalDataServer endpoint`,
        };
      }

      // The PDS is the authority for its repo's head.
      const latestCommit = await this.fetchLatestCommit(identity.pdsEndpoint, did);
      const carBytes = await this.fetchCommitBlock(identity.pdsEndpoint, did, latestCommit.cid);
      let signed: { dataCid: string };
      try {
        signed = await readSignedCommitFromCar({ did, commitCid: latestCommit.cid, rev: latestCommit.rev, carBytes, didDocument: identity.didDocument });
      } catch (error) {
        // The signing key may have rotated since the DID document was cached.
        if (!/signature/u.test(error instanceof Error ? error.message : "")) throw error;
        await this.identityResolver.invalidate(did);
        identity = await this.identityResolver.resolveDocument(did);
        signed = await readSignedCommitFromCar({ did, commitCid: latestCommit.cid, rev: latestCommit.rev, carBytes, didDocument: identity.didDocument });
      }

      const existing = typeof this.repoRegistry.getRepoState === "function"
        ? await this.repoRegistry.getRepoState(did)
        : await this.repoRegistry.getByDid(did);

      const nextState = buildRebuiltRepoState(existing, {
        did,
        rootCid: signed.dataCid,
        commitCid: latestCommit.cid,
        rev: latestCommit.rev,
      });

      await this.persistRepoState(did, nextState, existing);
      this.didFailureCache.delete(did);
      return { success: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (this.didFailureCacheTtlMs > 0 && isTransientSyncFailure(error)) {
        this.didFailureCache.set(did, {
          reason,
          expiresAt: Date.now() + this.didFailureCacheTtlMs,
        });
      }
      return { success: false, reason };
    }
  }

  private async fetchCommitBlock(origin: string, did: string, commitCid: string): Promise<Uint8Array> {
    const originFailure = this.getOriginFailure(origin);
    if (originFailure) throw new Error(originFailure.reason);
    const url = new URL("/xrpc/com.atproto.sync.getBlocks", origin);
    url.searchParams.set("did", did);
    url.searchParams.set("cids", commitCid);
    try {
      return await this.httpClient.requestBytes(url.toString(), {
        accept: "application/vnd.ipld.car",
        maxBytes: COMMIT_BLOCK_CAR_MAX_BYTES,
      });
    } catch (error) {
      this.maybeCacheOriginFailure(origin, error, "commit block fetch failed");
      throw error;
    }
  }

  private async fetchLatestCommit(origin: string, did: string): Promise<{ cid: string; rev: string }> {
    const originFailure = this.getOriginFailure(origin);
    if (originFailure) {
      throw new Error(originFailure.reason);
    }

    const url = new URL("/xrpc/com.atproto.sync.getLatestCommit", origin);
    url.searchParams.set("did", did);

    let payload: Record<string, unknown>;
    try {
      payload = await this.httpClient.requestJson(url.toString(), {
        accept: "application/json",
        maxBytes: this.maxJsonBytes,
      });
    } catch (error) {
      this.maybeCacheOriginFailure(origin, error, "latest commit fetch failed");
      throw error;
    }

    const cid = typeof payload["cid"] === "string" ? payload["cid"] : null;
    const rev = typeof payload["rev"] === "string" ? payload["rev"] : null;
    if (!cid || !rev) {
      throw new Error(`Latest commit response for ${did} was missing cid or rev`);
    }

    return { cid, rev };
  }

  private async persistRepoState(
    did: string,
    nextState: RepositoryState,
    existing: RepositoryState | null,
  ): Promise<void> {
    try {
      if (existing) {
        await this.repoRegistry.update(nextState);
      } else {
        await this.repoRegistry.register(nextState);
      }
      return;
    } catch (error) {
      if (!isRecoverableRegistryRace(error)) {
        throw error;
      }
    }

    const latestExisting = typeof this.repoRegistry.getRepoState === "function"
      ? await this.repoRegistry.getRepoState(did)
      : await this.repoRegistry.getByDid(did);

    const recoveredState = buildRebuiltRepoState(latestExisting, {
      did,
      rootCid: nextState.rootCid ?? "",
      commitCid: nextState.commits[0]?.cid ?? "",
      rev: nextState.rev,
    });

    if (latestExisting) {
      await this.repoRegistry.update(recoveredState);
    } else {
      await this.repoRegistry.register(recoveredState);
    }
  }

  private getOriginFailure(origin: string): SyncRebuildFailureCacheEntry | null {
    if (this.originFailureCacheTtlMs <= 0) {
      return null;
    }

    const cached = this.originFailureCache.get(origin);
    if (!cached) {
      return null;
    }

    if (cached.expiresAt <= Date.now()) {
      this.originFailureCache.delete(origin);
      return null;
    }

    return cached;
  }

  private maybeCacheOriginFailure(origin: string, error: unknown, prefix: string): void {
    if (this.originFailureCacheTtlMs <= 0 || !isTransientSyncFailure(error)) {
      return;
    }

    const cause = error instanceof Error ? error.message : String(error);
    this.originFailureCache.set(origin, {
      reason: `${prefix}; cooling down ${origin}: ${cause}`,
      expiresAt: Date.now() + this.originFailureCacheTtlMs,
    });
  }
}

function buildRebuiltRepoState(
  existing: RepositoryState | null,
  /** rootCid is the commit's MST data root; commitCid the signed commit's own CID. */
  input: { did: string; rootCid: string; commitCid: string; rev: string },
): RepositoryState {
  const now = new Date().toISOString();

  if (!existing) {
    return {
      did: input.did,
      rootCid: input.rootCid,
      rev: input.rev,
      commits: [
        {
          cid: input.commitCid,
          rootCid: input.rootCid,
          rev: input.rev,
          timestamp: now,
          signature: "",
        },
      ],
      collections: [],
      totalRecords: 0,
      sizeBytes: 0,
      status: "active",
      lastCommitAt: now,
      snapshotAt: now,
      createdAt: now,
      updatedAt: now,
    };
  }

  return {
    ...existing,
    rootCid: input.rootCid,
    rev: input.rev,
    status: "active",
    lastCommitAt: now,
    snapshotAt: now,
    updatedAt: now,
    commits: [
      {
        cid: input.commitCid,
        rootCid: input.rootCid,
        rev: input.rev,
        timestamp: now,
        signature: "",
      },
      ...existing.commits.filter((commit) => commit.rev !== input.rev).slice(0, 99),
    ],
  };
}

const COMMIT_BLOCK_CAR_MAX_BYTES = 256 * 1024;

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isTransientSyncFailure(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toLowerCase();
  if (
    message.includes("network error")
    || message.includes("timed out")
    || message.includes("timeout")
  ) {
    return true;
  }

  if (error instanceof Error && "retryable" in error) {
    const retryable = (error as { retryable?: unknown }).retryable;
    return retryable === true;
  }

  return false;
}

function isRecoverableRegistryRace(error: unknown): boolean {
  return error instanceof RegistryError && (
    error.code === RegistryErrorCode.ALREADY_EXISTS
    || error.code === RegistryErrorCode.NOT_FOUND
  );
}
