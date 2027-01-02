import type { AtSyncRebuilder, AtSyncRebuildOptions } from "./AtIngressVerifier.js";
import {
  RegistryError,
  RegistryErrorCode,
  type AtprotoRepoRegistry,
} from "../../atproto/repo/AtprotoRepoRegistry.js";
import type { RepositoryState } from "../../atproto/repo/AtprotoRepoState.js";
import { HttpAtIdentityResolver } from "./HttpAtIdentityResolver.js";
import { AtIngressHttpClient, AtIngressHttpError } from "./AtIngressHttpClient.js";
import { isValidDid } from "../identity/HandleResolutionReader.js";
import {
  readChangedRecordsFromDiffCar,
  readProvenRecordFromCar,
  readSignedCommitFromCar,
  type ChangedRecord,
  type ProvenRecord,
} from "./ProductionAtCommitVerifier.js";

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
  /** True when a PDS host is blocked here: its records are never fetched. */
  isBlockedHost?: (host: string) => Promise<boolean>;
  /** Single-record reads (conversation backfill) per PDS host per minute. Default 120. */
  recordReadsPerHostPerMinute?: number;
}

interface SyncRebuildFailureCacheEntry {
  reason: string;
  expiresAt: number;
}

interface SyncRebuildResult {
  success: boolean;
  reason?: string;
  /** The repo revision the head now stands at. */
  rev?: string;
  /**
   * Records written between the head we had and the new one, so posts made
   * while we weren't listening still come in. Absent when we had no head yet.
   */
  recovered?: ChangedRecord[];
  /** The old head recovered counts from. Set only when every change since it was read. */
  recoveredSince?: string;
  /** True when more changed than one recovery takes (MAX_RECOVERED_RECORDS). */
  recoveryTruncated?: boolean;
  /** recoverOnly: nothing to do, the stored head is current (or there is none). */
  upToDate?: boolean;
}

/** Most records one recovery publishes; a longer gap keeps the newest tree walk's first ones. */
const MAX_RECOVERED_RECORDS = 1_000;
/** Tries to read a diff that ends at the commit the PDS just named as its latest. */
const MAX_DIFF_READS = 3;
/** Largest getRepo?since CAR we read; a bigger gap is re-anchored without recovery. */
const DIFF_CAR_MAX_BYTES = 16 * 1024 * 1024;

export class HttpAtSyncRebuilder implements AtSyncRebuilder {
  private readonly repoRegistry: AtprotoRepoRegistry;
  private readonly identityResolver: HttpAtIdentityResolver;
  private readonly httpClient: AtIngressHttpClient;
  private readonly maxJsonBytes: number;
  private readonly didFailureCacheTtlMs: number;
  private readonly originFailureCacheTtlMs: number;
  private readonly didFailureCache = new Map<string, SyncRebuildFailureCacheEntry>();
  private readonly originFailureCache = new Map<string, SyncRebuildFailureCacheEntry>();
  private readonly inFlightRebuilds = new Map<string, { recoverOnly: boolean; result: Promise<SyncRebuildResult> }>();
  private readonly isBlockedHost?: (host: string) => Promise<boolean>;
  private readonly recordReadsPerHostPerMinute: number;

  public constructor(options: HttpAtSyncRebuilderOptions) {
    this.repoRegistry = options.repoRegistry;
    this.isBlockedHost = options.isBlockedHost;
    this.recordReadsPerHostPerMinute = clampInteger(options.recordReadsPerHostPerMinute ?? 120, 1, 10_000);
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
    options: AtSyncRebuildOptions = {},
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

    const recoverOnly = options.recoverOnly === true;
    for (let inFlight = this.inFlightRebuilds.get(did); inFlight; inFlight = this.inFlightRebuilds.get(did)) {
      // A gap check may find nothing to do where a rebuild must re-anchor.
      if (recoverOnly || !inFlight.recoverOnly) return inFlight.result;
      await inFlight.result;
    }

    const result = this.rebuildRepoInner(did, options).finally(() => {
      this.inFlightRebuilds.delete(did);
    });
    this.inFlightRebuilds.set(did, { recoverOnly, result });
    return result;
  }

  private async rebuildRepoInner(
    did: string,
    options: AtSyncRebuildOptions,
  ): Promise<SyncRebuildResult> {
    const deadline = options.timeoutMs === undefined ? null : performance.now() + options.timeoutMs;
    const timeLeft = (): number | undefined => {
      if (deadline === null) return undefined;
      const left = deadline - performance.now();
      if (left <= 0) throw new Error(`Repo re-sync for ${did} timed out`);
      return left;
    };
    try {
      let identity = await this.identityResolver.resolveDocumentOnly(did);
      if (!identity.pdsEndpoint) {
        return {
          success: false,
          reason: `DID document for ${did} did not contain a valid AtprotoPersonalDataServer endpoint`,
        };
      }

      const pdsHost = new URL(identity.pdsEndpoint).hostname.toLowerCase();
      if (this.isBlockedHost && (await this.isBlockedHost(pdsHost).catch(() => false))) {
        return { success: false, reason: "PDS host blocked" };
      }

      // The PDS is the authority for its repo's head.
      let latestCommit = await this.fetchLatestCommit(identity.pdsEndpoint, did, timeLeft());
      const existing = await this.currentState(did);
      // A gap check only matters for a repo whose head we hold and that moved on.
      if (options.recoverOnly && (!existing?.rev || existing.rev >= latestCommit.rev)) {
        return { success: true, rev: existing?.rev ?? latestCommit.rev, upToDate: true };
      }

      // With a head we had before, ask the PDS for what changed since it:
      // the same signed commit, plus the records written in between.
      let recovered: ChangedRecord[] | undefined;
      let recoveryTruncated = false;
      let signed: { dataCid: string } | null = null;
      const pdsEndpoint = identity.pdsEndpoint;
      const since = existing?.rev;
      for (let read = 1; since && since < latestCommit.rev && !signed; read += 1) {
        // Without requireDiff, keep time to re-anchor when the diff doesn't come.
        const left = timeLeft();
        const diffTimeoutMs = left === undefined || options.requireDiff ? left : left / 2;
        // Re-anchoring without the diff skips the records in between for good,
        // so while the caller will come back, a failure that may pass ends this try.
        const diff = await this.fetchDiffCar(pdsEndpoint, did, since, diffTimeoutMs).catch((error: unknown) => {
          if (options.requireDiff && isTransientSyncFailure(error)) throw error;
          return null;
        });
        if (!diff) break;
        const wanted = latestCommit;
        const readDiff = () => readChangedRecordsFromDiffCar({
          did, commitCid: wanted.cid, rev: wanted.rev, carBytes: diff,
          didDocument: identity.didDocument, maxRecords: MAX_RECOVERED_RECORDS,
        });
        try {
          const result = await readDiff().catch(async (error: unknown) => {
            if (!/signature/u.test(error instanceof Error ? error.message : "")) throw error;
            await this.identityResolver.invalidate(did);
            identity = await this.identityResolver.resolveDocumentOnly(did);
            return readDiff();
          });
          signed = { dataCid: result.dataCid };
          recovered = result.records;
          recoveryTruncated = result.truncated;
        } catch (error) {
          // An account that is writing can move on between the two requests:
          // the diff then ends at a newer commit than the one we asked for.
          const newer = read < MAX_DIFF_READS
            ? await this.fetchLatestCommit(pdsEndpoint, did, timeLeft())
            : wanted;
          if (newer.rev > wanted.rev) {
            latestCommit = newer;
            continue;
          }
          if (options.requireDiff) throw error;
          break;
        }
      }

      if (!signed) {
        const carBytes = await this.fetchCommitBlock(pdsEndpoint, did, latestCommit.cid, timeLeft());
        try {
          signed = await readSignedCommitFromCar({ did, commitCid: latestCommit.cid, rev: latestCommit.rev, carBytes, didDocument: identity.didDocument });
        } catch (error) {
          // The signing key may have rotated since the DID document was cached.
          if (!/signature/u.test(error instanceof Error ? error.message : "")) throw error;
          await this.identityResolver.invalidate(did);
          identity = await this.identityResolver.resolveDocumentOnly(did);
          signed = await readSignedCommitFromCar({ did, commitCid: latestCommit.cid, rev: latestCommit.rev, carBytes, didDocument: identity.didDocument });
        }
      }

      const nextState = buildRebuiltRepoState(existing, {
        did,
        rootCid: signed.dataCid,
        commitCid: latestCommit.cid,
        rev: latestCommit.rev,
      });

      // Records first, head second: stopped in between, the next rebuild
      // finds the old head and reads the same records again.
      if (options.mayContinue && !options.mayContinue()) {
        return { success: false, reason: "The re-sync was stopped" };
      }
      if (options.publishRecovered && recovered && recovered.length > 0) {
        await options.publishRecovered({ rev: latestCommit.rev, records: recovered, truncated: recoveryTruncated });
      }
      if (options.mayContinue && !options.mayContinue()) {
        return { success: false, reason: "The re-sync was stopped" };
      }
      const current = existing ? await this.currentState(did) : null;
      if (current && existing && current.rev > existing.rev && current.rev > latestCommit.rev) {
        // Verified commits moved the head past ours while we were reading.
        return {
          success: true,
          rev: latestCommit.rev,
          ...(recovered ? { recovered } : {}),
          ...(recovered && since && !recoveryTruncated ? { recoveredSince: since } : {}),
        };
      }
      await this.persistRepoState(did, nextState, existing);
      this.didFailureCache.delete(did);
      return {
        success: true,
        rev: latestCommit.rev,
        ...(recovered ? { recovered } : {}),
        ...(recovered && since && !recoveryTruncated ? { recoveredSince: since } : {}),
        ...(recoveryTruncated ? { recoveryTruncated } : {}),
      };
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

  /**
   * One record, read from its author's PDS with com.atproto.sync.getRecord
   * and proven against the repo's signed commit (readProvenRecordFromCar).
   * Used to bring in the posts of a conversation from their origin. Returns
   * a failure reason instead of throwing.
   */
  public async fetchProvenRecord(
    did: string,
    collection: string,
    rkey: string,
  ): Promise<ProvenRecord | { status: "failed"; reason: string; pdsHost?: string }> {
    if (!isValidDid(did)) return { status: "failed", reason: "invalid DID" };
    try {
      let identity = await this.identityResolver.resolveDocumentOnly(did);
      if (!identity.pdsEndpoint) return { status: "failed", reason: "no PDS endpoint" };
      const pdsHost = new URL(identity.pdsEndpoint).hostname.toLowerCase();
      if (this.isBlockedHost && (await this.isBlockedHost(pdsHost).catch(() => false))) {
        return { status: "failed", reason: "PDS host blocked", pdsHost };
      }
      const originFailure = this.getOriginFailure(identity.pdsEndpoint);
      if (originFailure) return { status: "failed", reason: originFailure.reason, pdsHost };
      if (!this.takeRecordRead(pdsHost)) return { status: "failed", reason: "rate-limited", pdsHost };
      const url = new URL("/xrpc/com.atproto.sync.getRecord", identity.pdsEndpoint);
      url.searchParams.set("did", did);
      url.searchParams.set("collection", collection);
      url.searchParams.set("rkey", rkey);
      let carBytes: Uint8Array;
      try {
        carBytes = await this.httpClient.requestBytes(url.toString(), {
          accept: "application/vnd.ipld.car",
          maxBytes: RECORD_PROOF_CAR_MAX_BYTES,
        });
      } catch (error) {
        // A record that doesn't exist is answered 400/404 RecordNotFound.
        // RecordNotFound (400/404): the record isn't there (deleted, or the
        // repo is gone). Not a failure to retry on every reply.
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 400) return { status: "absent", rev: "" };
        this.maybeCacheOriginFailure(identity.pdsEndpoint, error, "record proof fetch failed");
        throw error;
      }
      const read = () => readProvenRecordFromCar({ did, collection, rkey, carBytes, didDocument: identity.didDocument });
      try {
        return await read();
      } catch (error) {
        if (!/signature/u.test(error instanceof Error ? error.message : "")) throw error;
        await this.identityResolver.invalidate(did);
        identity = await this.identityResolver.resolveDocumentOnly(did);
        return await read();
      }
    } catch (error) {
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * One page of a collection, read from its author's own PDS (com.atproto.repo.listRecords). Not proven: listRecords
   * has no proof, so callers use it for addresses (list items, say) and prove what they show where it matters. Same
   * guards as fetchProvenRecord: blocked PDS hosts are never contacted, reads per host are limited. Returns a failure
   * reason instead of throwing.
   */
  public async listOriginRecords(
    did: string,
    collection: string,
    options: { cursor?: string; limit?: number } = {},
  ): Promise<
    | { status: "found"; records: Array<{ uri: string; cid: string; value: Record<string, unknown> }>; cursor?: string; pdsEndpoint: string }
    | { status: "failed"; reason: string; pdsHost?: string }
  > {
    if (!isValidDid(did)) return { status: "failed", reason: "invalid DID" };
    try {
      const identity = await this.identityResolver.resolveDocumentOnly(did);
      if (!identity.pdsEndpoint) return { status: "failed", reason: "no PDS endpoint" };
      const pdsHost = new URL(identity.pdsEndpoint).hostname.toLowerCase();
      if (this.isBlockedHost && (await this.isBlockedHost(pdsHost).catch(() => false))) {
        return { status: "failed", reason: "PDS host blocked", pdsHost };
      }
      const originFailure = this.getOriginFailure(identity.pdsEndpoint);
      if (originFailure) return { status: "failed", reason: originFailure.reason, pdsHost };
      if (!this.takeRecordRead(pdsHost)) return { status: "failed", reason: "rate-limited", pdsHost };
      const url = new URL("/xrpc/com.atproto.repo.listRecords", identity.pdsEndpoint);
      url.searchParams.set("repo", did);
      url.searchParams.set("collection", collection);
      url.searchParams.set("limit", String(clampInteger(options.limit ?? 100, 1, 100)));
      if (options.cursor) url.searchParams.set("cursor", options.cursor);
      let page: Record<string, unknown>;
      try {
        page = await this.httpClient.requestJson(url.toString(), { maxBytes: 1_000_000 });
      } catch (error) {
        this.maybeCacheOriginFailure(identity.pdsEndpoint, error, "record listing failed");
        throw error;
      }
      const records: Array<{ uri: string; cid: string; value: Record<string, unknown> }> = [];
      for (const raw of Array.isArray(page["records"]) ? page["records"] : []) {
        if (!raw || typeof raw !== "object") continue;
        const entry = raw as Record<string, unknown>;
        if (typeof entry["uri"] !== "string" || typeof entry["cid"] !== "string") continue;
        if (!entry["value"] || typeof entry["value"] !== "object" || Array.isArray(entry["value"])) continue;
        // Only this DID's own records of this collection count: a PDS cannot list another repo's records as these.
        if (!entry["uri"].startsWith(`at://${did}/${collection}/`)) continue;
        records.push({ uri: entry["uri"], cid: entry["cid"], value: entry["value"] as Record<string, unknown> });
      }
      const cursor = typeof page["cursor"] === "string" && page["cursor"].length <= 512 ? page["cursor"] : undefined;
      return { status: "found", records, ...(cursor ? { cursor } : {}), pdsEndpoint: identity.pdsEndpoint };
    } catch (error) {
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Record reads per PDS host in the last minute (in-process). */
  private readonly recordReads = new Map<string, number[]>();

  private takeRecordRead(host: string): boolean {
    const now = Date.now();
    const recent = (this.recordReads.get(host) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= this.recordReadsPerHostPerMinute) {
      this.recordReads.set(host, recent);
      return false;
    }
    recent.push(now);
    this.recordReads.set(host, recent);
    if (this.recordReads.size > 10_000) {
      for (const [key, times] of this.recordReads) if (times.every((at) => now - at >= 60_000)) this.recordReads.delete(key);
    }
    return true;
  }

  private async fetchDiffCar(origin: string, did: string, since: string, totalTimeoutMs?: number): Promise<Uint8Array> {
    const originFailure = this.getOriginFailure(origin);
    if (originFailure) throw coolingDown(originFailure.reason);
    const url = new URL("/xrpc/com.atproto.sync.getRepo", origin);
    url.searchParams.set("did", did);
    url.searchParams.set("since", since);
    // Its failure says little about the PDS (a diff can be large), so it does
    // not pause the PDS: the commit block may still be read right after.
    return this.httpClient.requestBytes(url.toString(), {
      accept: "application/vnd.ipld.car",
      maxBytes: DIFF_CAR_MAX_BYTES,
      ...(totalTimeoutMs === undefined ? {} : { totalTimeoutMs }),
    });
  }

  private async fetchCommitBlock(origin: string, did: string, commitCid: string, totalTimeoutMs?: number): Promise<Uint8Array> {
    const originFailure = this.getOriginFailure(origin);
    if (originFailure) throw coolingDown(originFailure.reason);
    const url = new URL("/xrpc/com.atproto.sync.getBlocks", origin);
    url.searchParams.set("did", did);
    url.searchParams.set("cids", commitCid);
    try {
      return await this.httpClient.requestBytes(url.toString(), {
        accept: "application/vnd.ipld.car",
        maxBytes: COMMIT_BLOCK_CAR_MAX_BYTES,
        ...(totalTimeoutMs === undefined ? {} : { totalTimeoutMs }),
      });
    } catch (error) {
      this.maybeCacheOriginFailure(origin, error, "commit block fetch failed");
      throw error;
    }
  }

  private async fetchLatestCommit(origin: string, did: string, totalTimeoutMs?: number): Promise<{ cid: string; rev: string }> {
    const originFailure = this.getOriginFailure(origin);
    if (originFailure) {
      throw coolingDown(originFailure.reason);
    }

    const url = new URL("/xrpc/com.atproto.sync.getLatestCommit", origin);
    url.searchParams.set("did", did);

    let payload: Record<string, unknown>;
    try {
      payload = await this.httpClient.requestJson(url.toString(), {
        accept: "application/json",
        maxBytes: this.maxJsonBytes,
        ...(totalTimeoutMs === undefined ? {} : { totalTimeoutMs }),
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

  private currentState(did: string): Promise<RepositoryState | null> {
    return typeof this.repoRegistry.getRepoState === "function"
      ? this.repoRegistry.getRepoState(did)
      : this.repoRegistry.getByDid(did);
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

    const latestExisting = await this.currentState(did);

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

/** Only passing failures are remembered for a PDS, so this one passes too. */
function coolingDown(reason: string): AtIngressHttpError {
  return new AtIngressHttpError(reason, { retryable: true, code: "COOLING_DOWN" });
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
/** A record proof: the commit, one MST path and the record (a post is a few KB). */
const RECORD_PROOF_CAR_MAX_BYTES = 512 * 1024;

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
