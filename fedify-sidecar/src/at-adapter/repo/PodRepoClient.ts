/**
 * Client for the Pod repository service (activity-pods `atproto-repo`, plan v2 §2.3 and §2.6).
 *
 * Every hosted account's ATProto repository is one SQLite file owned by one repository shard. The sidecar cannot open
 * those files; it calls the owning shard's internal HTTP endpoint (activity-pods `lib/atproto-repo/repo-http.mts`):
 *
 *   POST /internal/atproto/repo/applyWrites   JSON {did, writes, swapCommit?, idempotencyKey?, internal?}
 *   GET  /internal/atproto/repo/getHead       ?did
 *   GET  /internal/atproto/repo/getRecord     ?did&collection&rkey[&cid]
 *   GET  /internal/atproto/repo/listRecords   ?did&collection[&limit&cursor&reverse=true]
 *   GET  /internal/atproto/repo/describeRepo  ?did
 *   GET  /internal/atproto/repo/getRepo       ?did[&since]   streamed CAR, header Atproto-Repo-Rev
 *   GET  /internal/atproto/repo/getRepoStatus ?did           {did, active, status?, rev?}
 *   GET  /internal/atproto/repo/getRecordProof ?did&collection&rkey   streamed proof CAR, header Atproto-Repo-Rev
 *   GET  /internal/atproto/repo/listRepos     [?limit&cursor] per shard, keyset by DID: {repos, cursor?}
 *   GET  /internal/atproto/repo/events        the sequencer shard's frames (PodSequencerClient, Phase 3 contract §4)
 *
 * with `Authorization: Bearer <ACTIVITYPODS_TOKEN>`. Errors come back as `{error, message}`.
 *
 * Behaviour:
 * - The owning shard comes from ATPROTO_REPO_SHARDS (PodRepoShardMap), the same map the pod uses.
 * - Fails closed: no owner, no address, an unreachable shard or an unexpected answer is an error, never a guess.
 * - Retries only what is safe to retry: a 503 the shard marks as transient (RepoBusy, ShardUnavailable, WrongShard
 *   while a shard redeploys) and connection failures, with jittered exponential backoff and a small attempt cap.
 *   Every applyWrites carries an idempotency key (one is made when the caller gives none), so a retried write whose
 *   first attempt did land is answered from the shard's stored receipt instead of being committed twice.
 * - Redirects are refused, so the bearer token never follows one. Neither the token nor a shard address is put into
 *   an error message.
 */

import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { parsePodRepoShardMap, vshardOf, type PodRepoShardMap } from './PodRepoShardMap.js';

const PREFIX = '/internal/atproto/repo/';
const PLC_DID_RE = /^did:plc:[a-z2-7]{24}$/;
const WEB_DID_RE =
  /^did:web:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?:%3A[0-9]{1,5})?$/;
/** Largest JSON answer read from a shard (a listRecords page of 100 records of up to 1 MB each stays far below). */
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Error names a shard answers with that may clear up on their own. */
const RETRYABLE_ERRORS = new Set(['RepoBusy', 'ShardUnavailable', 'WrongShard']);

/** One write of applyWrites, as JSON (records use `$link` / `$bytes` and blob refs as in XRPC JSON). */
export interface PodRepoWrite {
  action: 'create' | 'update' | 'delete';
  collection: string;
  rkey?: string;
  value?: Record<string, unknown>;
  /** For update/delete: the record CID the caller expects, or null for "must not exist". */
  swapRecord?: string | null;
}

export interface PodRepoApplyWritesInput {
  did: string;
  writes: PodRepoWrite[];
  swapCommit?: string;
  idempotencyKey?: string;
  /** Bridge metadata kept with the commit's outbox row for the Phase 3 `at.commit.v1` event. */
  internal?: Record<string, unknown>;
}

export interface PodRepoWriteResult {
  action: 'create' | 'update' | 'delete';
  uri: string;
  cid?: string;
}

export interface PodRepoApplyWritesResult {
  commit: { cid: string; rev: string };
  results: PodRepoWriteResult[];
  /**
   * at:// URIs the same commit deleted besides the requested writes: the shard keeps one follow, block, like or
   * repost per subject, so a new one replaces earlier copies.
   */
  removed?: string[];
}

export interface PodRepoHead {
  did: string;
  cid: string;
  dataCid: string;
  rev: string;
}

export interface PodRepoRecord {
  uri: string;
  cid: string;
  value: Record<string, unknown>;
}

export interface PodRepoListRecordsInput {
  did: string;
  collection: string;
  limit?: number;
  cursor?: string;
  reverse?: boolean;
}

export interface PodRepoListRecordsResult {
  records: PodRepoRecord[];
  cursor?: string;
}

export interface PodRepoDescription {
  did: string;
  rev: string;
  collections: string[];
}

export interface PodRepoCarStream {
  /** The head revision the CAR was cut at (Atproto-Repo-Rev). */
  rev: string;
  /** The CAR bytes, streamed from the shard; destroy it to stop the export. */
  body: Readable;
}

/** One repository of a shard's index (listRepos). */
export interface PodRepoListedRepo {
  did: string;
  /** CID of the head commit. */
  head: string;
  rev: string;
  active: boolean;
  status?: string;
}

export interface PodRepoListReposPage {
  repos: PodRepoListedRepo[];
  /** The last DID of the page when the shard has more. */
  cursor?: string;
}

export interface PodRepoStatus {
  did: string;
  active: boolean;
  status?: string;
  rev?: string;
}

export interface PodRepoReadiness {
  ready: boolean;
  /** Short, log-safe reason when not ready. */
  reason?: string;
  shards: Array<{ shardId: string; ready: boolean; reason?: string }>;
}

export interface PodRepoClient {
  applyWrites(input: PodRepoApplyWritesInput): Promise<PodRepoApplyWritesResult>;
  getHead(did: string): Promise<PodRepoHead>;
  getRecord(did: string, collection: string, rkey: string, cid?: string): Promise<PodRepoRecord>;
  listRecords(input: PodRepoListRecordsInput): Promise<PodRepoListRecordsResult>;
  describeRepo(did: string): Promise<PodRepoDescription>;
  getRepo(did: string, options?: { since?: string; signal?: AbortSignal }): Promise<PodRepoCarStream>;
  /** Account status as the owning shard knows it (RepoNotFound when there is no repository). */
  getRepoStatus(did: string): Promise<PodRepoStatus>;
  /** The record's inclusion (or absence) proof as a CAR: signed commit, MST path, record block. */
  getRecordProof(did: string, collection: string, rkey: string, options?: { signal?: AbortSignal }): Promise<PodRepoCarStream>;
  /** Ids of the shards of the map, in map order. */
  shardIds(): string[];
  /** One page of one shard's repository index, keyset by DID ascending. */
  listRepos(shardId: string, input?: { limit?: number; cursor?: string }): Promise<PodRepoListReposPage>;
  /**
   * An authenticated GET to one shard by id, with no retries; the caller reads (or cancels) the body. Non-2xx answers
   * throw PodRepoError like every other call. Used by the sequencer tail.
   */
  openShardRequest(
    shardId: string,
    method: string,
    request: { query?: Record<string, string>; signal: AbortSignal; accept?: string },
  ): Promise<Response>;
  /** Whether every shard of the map is configured, reachable and accepts our token. */
  checkReady(): Promise<PodRepoReadiness>;
  /**
   * Permissioned spaces, member side: one internal method of the Pod's repository (`space*`, activity-pods
   * lib/atproto-repo/space-repo.mts). Writes are sent once; reads may be retried.
   */
  spaceCall(did: string, method: PodSpaceMethod, input: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The account's repo in a space as a STAR archive, with the commit's rev and any MAC headers. */
  spaceGetRepo(did: string, input: { space: string; acceptSignature?: string }): Promise<PodSpaceStar>;
  /** A space the account governs: its settings, members and writer set as a STAR archive (atproto-space-meta). */
  spaceExportMeta(did: string, input: { space: string }): Promise<Buffer>;
  /** Import a space's settings or the account's repo in a space from a STAR archive (sent once). */
  spaceImport(did: string, method: 'spaceImportMeta' | 'spaceImportRepo', star: Uint8Array): Promise<Record<string, unknown>>;
}

export type PodSpaceMethod =
  | 'spaceApplyWrites'
  | 'spaceClearRecords'
  | 'spaceGetRecord'
  | 'spaceListRecords'
  | 'spaceGetLatestCommit'
  | 'spaceListRepoOps'
  | 'spaceListSpaces'
  | 'spaceCreate'
  | 'spaceUpdate'
  | 'spaceDelete'
  | 'spaceSetHidden'
  | 'spacePutMembers'
  | 'spaceRemoveMembers'
  | 'spaceRecordWriter'
  | 'spaceRemoveWriter'
  | 'spacePutNotifyRegistration'
  | 'spaceClaimNotifyTargets'
  | 'spaceGet'
  | 'spaceListMembers'
  | 'spaceGetMember'
  | 'spaceListWriters'
  | 'spaceSyncState'
  | 'spaceHasBlob'
  | 'spaceListBlobs';

const POD_SPACE_WRITES = new Set<PodSpaceMethod>([
  'spaceApplyWrites',
  'spaceClearRecords',
  // The spaces an account governs (space-authority.mts).
  'spaceCreate',
  'spaceUpdate',
  'spaceSetHidden',
  'spaceDelete',
  'spacePutMembers',
  'spaceRemoveMembers',
  'spaceRecordWriter',
  'spaceRemoveWriter',
  'spacePutNotifyRegistration',
  'spaceClaimNotifyTargets',
]);
const POD_SPACE_READS = new Set<PodSpaceMethod>([
  'spaceGetRecord',
  'spaceListRecords',
  'spaceGetLatestCommit',
  'spaceListRepoOps',
  'spaceListSpaces',
  'spaceGet',
  'spaceListMembers',
  'spaceGetMember',
  'spaceListWriters',
  'spaceSyncState',
  'spaceHasBlob',
  'spaceListBlobs',
]);
/** Largest space repo export read from a shard; the shard refuses one above 32 MiB. */
const MAX_SPACE_STAR_BYTES = 33 * 1024 * 1024;
/** Largest space settings export read from a shard; the shard refuses one above 16 MiB. */
const MAX_SPACE_META_BYTES = 17 * 1024 * 1024;

export interface PodSpaceStar {
  rev: string;
  star: Buffer;
  macHeaders?: Record<string, string>;
}

/** An error answered by (or about) the repository service. `error` is the XRPC error name where one exists. */
export class PodRepoError extends Error {
  public constructor(
    public readonly status: number,
    public readonly error: string,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'PodRepoError';
    Object.setPrototypeOf(this, PodRepoError.prototype);
  }
}

export interface HttpPodRepoClientOptions {
  /** The shard map (ATPROTO_REPO_SHARDS, parsed). */
  shardMap: PodRepoShardMap;
  /** ACTIVITYPODS_TOKEN, the token the shard's internal endpoint expects. */
  token: string;
  /** Timeout of one read request (ms). Default 10 s. */
  requestTimeoutMs?: number;
  /** Timeout of one applyWrites request (ms); commits are signed by the signing service. Default 30 s. */
  writeTimeoutMs?: number;
  /** Time to wait for getRepo's headers (ms). Default 30 s. */
  streamHeadersTimeoutMs?: number;
  /** Longest getRepo stream (ms); the shard caps exports at 10 minutes. Default 11 minutes. */
  streamMaxMs?: number;
  /** Attempts per call, the first included. Default 3. */
  maxAttempts?: number;
  /** First backoff delay (ms), doubled per attempt with ±20 % jitter. Default 200 ms. */
  backoffBaseMs?: number;
  /** Longest backoff delay (ms). Default 2 s. */
  backoffMaxMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

/** Build the client from the environment: ATPROTO_REPO_SHARDS, ACTIVITYPODS_TOKEN, ATPROTO_REPO_* timeouts. */
export function createPodRepoClientFromEnv(
  env: NodeJS.ProcessEnv,
  extra: Pick<HttpPodRepoClientOptions, 'logger' | 'fetchImpl'> = {},
): HttpPodRepoClient {
  const positive = (value: string | undefined): number | undefined => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  return new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(env['ATPROTO_REPO_SHARDS']),
    token: env['ACTIVITYPODS_TOKEN'] ?? '',
    requestTimeoutMs: positive(env['ATPROTO_REPO_TIMEOUT_MS']),
    writeTimeoutMs: positive(env['ATPROTO_REPO_WRITE_TIMEOUT_MS']),
    maxAttempts: positive(env['ATPROTO_REPO_MAX_ATTEMPTS']),
    ...extra,
  });
}

export function isRepoDid(did: unknown): did is string {
  return typeof did === 'string' && did.length <= 2048 && (PLC_DID_RE.test(did) || WEB_DID_RE.test(did));
}

function abortReason(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

export class HttpPodRepoClient implements PodRepoClient {
  private readonly shardMap: PodRepoShardMap;
  private readonly token: string;
  private readonly requestTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly streamHeadersTimeoutMs: number;
  private readonly streamMaxMs: number;
  private readonly maxAttempts: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger?: HttpPodRepoClientOptions['logger'];

  public constructor(options: HttpPodRepoClientOptions) {
    this.shardMap = options.shardMap;
    this.token = options.token;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 30_000;
    this.streamHeadersTimeoutMs = options.streamHeadersTimeoutMs ?? 30_000;
    this.streamMaxMs = options.streamMaxMs ?? 11 * 60_000;
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3));
    this.backoffBaseMs = options.backoffBaseMs ?? 200;
    this.backoffMaxMs = options.backoffMaxMs ?? 2_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.logger = options.logger;
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  public async applyWrites(input: PodRepoApplyWritesInput): Promise<PodRepoApplyWritesResult> {
    const did = this.checkDid(input.did);
    if (!Array.isArray(input.writes) || input.writes.length === 0) {
      throw new PodRepoError(400, 'InvalidRequest', 'writes must be a non-empty array');
    }
    // The key is what makes a retry safe: the shard replays the stored result of a key it has already committed.
    const body = JSON.stringify({
      did,
      writes: input.writes,
      ...(input.swapCommit !== undefined ? { swapCommit: input.swapCommit } : {}),
      idempotencyKey: input.idempotencyKey ?? `sidecar:${randomUUID()}`,
      ...(input.internal !== undefined ? { internal: input.internal } : {}),
    });
    const result = await this.callJson<PodRepoApplyWritesResult>(did, 'applyWrites', {
      method: 'POST',
      body,
      timeoutMs: this.writeTimeoutMs,
    });
    if (
      !result ||
      typeof result.commit?.cid !== 'string' ||
      typeof result.commit?.rev !== 'string' ||
      !Array.isArray(result.results) ||
      result.results.length !== input.writes.length ||
      (result.removed !== undefined &&
        (!Array.isArray(result.removed) || result.removed.some((uri) => typeof uri !== 'string')))
    ) {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered applyWrites with an unexpected shape');
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  public async getHead(did: string): Promise<PodRepoHead> {
    const head = await this.callJson<PodRepoHead>(this.checkDid(did), 'getHead', { query: { did } });
    if (typeof head?.cid !== 'string' || typeof head?.rev !== 'string') {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered getHead with an unexpected shape');
    }
    return head;
  }

  public async getRecord(did: string, collection: string, rkey: string, cid?: string): Promise<PodRepoRecord> {
    const record = await this.callJson<PodRepoRecord>(this.checkDid(did), 'getRecord', {
      query: { did, collection, rkey, ...(cid ? { cid } : {}) },
    });
    if (typeof record?.uri !== 'string' || typeof record?.cid !== 'string' || !record.value || typeof record.value !== 'object') {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered getRecord with an unexpected shape');
    }
    return record;
  }

  public async listRecords(input: PodRepoListRecordsInput): Promise<PodRepoListRecordsResult> {
    const page = await this.callJson<PodRepoListRecordsResult>(this.checkDid(input.did), 'listRecords', {
      query: {
        did: input.did,
        collection: input.collection,
        ...(input.limit !== undefined ? { limit: String(input.limit) } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.reverse ? { reverse: 'true' } : {}),
      },
    });
    if (!page || !Array.isArray(page.records)) {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered listRecords with an unexpected shape');
    }
    return page;
  }

  public async describeRepo(did: string): Promise<PodRepoDescription> {
    const description = await this.callJson<PodRepoDescription>(this.checkDid(did), 'describeRepo', { query: { did } });
    if (!description || !Array.isArray(description.collections) || typeof description.rev !== 'string') {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered describeRepo with an unexpected shape');
    }
    return description;
  }

  /**
   * The repository as a CAR, streamed from the owning shard (with `since`, only the blocks written after that rev).
   * Nothing is buffered here: the caller pipes `body` on and destroys it to stop. Only opening the stream is retried;
   * a stream that fails part way is destroyed with an error (its consumer sees a truncated CAR fail, never a short
   * "valid" one).
   */
  public async getRepo(did: string, options: { since?: string; signal?: AbortSignal } = {}): Promise<PodRepoCarStream> {
    const checked = this.checkDid(did);
    return this.openCarStream(checked, 'getRepo', { did: checked, ...(options.since ? { since: options.since } : {}) }, options.signal);
  }

  public async getRepoStatus(did: string): Promise<PodRepoStatus> {
    const checked = this.checkDid(did);
    const status = await this.callJson<PodRepoStatus>(checked, 'getRepoStatus', { query: { did: checked } });
    if (
      !status ||
      status.did !== checked ||
      typeof status.active !== 'boolean' ||
      !isOptionalStatus(status.status) ||
      (status.rev !== undefined && typeof status.rev !== 'string')
    ) {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered getRepoStatus with an unexpected shape');
    }
    return {
      did: status.did,
      active: status.active,
      ...(status.status ? { status: status.status } : {}),
      ...(status.rev ? { rev: status.rev } : {}),
    };
  }

  /** The record's proof CAR from the owning shard, streamed like getRepo. */
  public async getRecordProof(
    did: string,
    collection: string,
    rkey: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<PodRepoCarStream> {
    const checked = this.checkDid(did);
    return this.openCarStream(checked, 'getRecordProof', { did: checked, collection, rkey }, options.signal);
  }

  // -------------------------------------------------------------------------
  // Permissioned spaces (member side)
  // -------------------------------------------------------------------------

  public async spaceCall(
    did: string,
    method: PodSpaceMethod,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const checked = this.checkDid(did);
    let result: unknown;
    if (POD_SPACE_WRITES.has(method)) {
      // A space write carries no idempotency key, so it is sent once: only a shard that refused it before doing
      // anything (RepoBusy and the like) is asked again, never one that may have committed it and then timed out.
      result = await this.withRetries(checked, method, async () => {
        const signal = AbortSignal.timeout(this.writeTimeoutMs);
        let response: Response;
        try {
          response = await this.send(checked, method, {
            method: 'POST',
            body: JSON.stringify({ ...input, did: checked }),
            signal,
          });
        } catch (error) {
          // A refusal the shard answered (RepoBusy and the like) did nothing and may be retried; a request that may
          // have reached the shard before failing is not.
          if (error instanceof PodRepoError && (error as PodRepoError & { transport?: boolean }).transport) {
            throw new PodRepoError(error.status, error.error, error.message, false);
          }
          throw error;
        }
        try {
          return await this.readJson(response);
        } catch (error) {
          if (abortReason(error)) throw new PodRepoError(504, 'ShardTimeout', 'Repository shard did not answer in time');
          throw error;
        }
      });
    } else if (POD_SPACE_READS.has(method)) {
      const query: Record<string, string> = { did: checked };
      for (const [key, value] of Object.entries(input)) {
        if (value === undefined || value === null || key === 'did') continue;
        query[key] = String(value);
      }
      result = await this.callJson<unknown>(checked, method, { query });
    } else {
      throw new PodRepoError(400, 'InvalidRequest', 'Unknown space method');
    }
    if (result === null) return {};
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new PodRepoError(502, 'InternalServerError', `Repository service answered ${method} with an unexpected shape`);
    }
    return result as Record<string, unknown>;
  }

  public async spaceGetRepo(did: string, input: { space: string; acceptSignature?: string }): Promise<PodSpaceStar> {
    const checked = this.checkDid(did);
    return this.withRetries(checked, 'spaceGetRepo', async () => {
      const signal = AbortSignal.timeout(this.streamHeadersTimeoutMs);
      const response = await this.send(checked, 'spaceGetRepo', {
        query: {
          did: checked,
          space: input.space,
          ...(input.acceptSignature ? { acceptSignature: input.acceptSignature } : {}),
        },
        signal,
        accept: 'application/vnd.dasl.star',
      });
      const rev = response.headers.get('atproto-space-rev') ?? '';
      if (!/^[a-z2-7]{13}$/.test(rev)) {
        await response.body?.cancel().catch(() => undefined);
        throw new PodRepoError(502, 'InternalServerError', 'Repository service answered spaceGetRepo without its rev');
      }
      let macHeaders: Record<string, string> | undefined;
      const rawMac = response.headers.get('x-space-mac-headers');
      if (rawMac) {
        try {
          const parsed = JSON.parse(rawMac) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
          macHeaders = Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === 'string'),
          ) as Record<string, string>;
        } catch {
          await response.body?.cancel().catch(() => undefined);
          throw new PodRepoError(502, 'InternalServerError', 'Repository service answered unreadable MAC headers');
        }
      }
      let star: Buffer;
      try {
        star = Buffer.from(await readBoundedBytes(response, MAX_SPACE_STAR_BYTES));
      } catch (error) {
        if (abortReason(error)) throw new PodRepoError(503, 'ShardUnavailable', 'Repository shard did not answer in time', true);
        throw error;
      }
      return { rev, star, ...(macHeaders ? { macHeaders } : {}) };
    });
  }

  public async spaceExportMeta(did: string, input: { space: string }): Promise<Buffer> {
    const checked = this.checkDid(did);
    return this.withRetries(checked, 'spaceExportMeta', async () => {
      const signal = AbortSignal.timeout(this.streamHeadersTimeoutMs);
      const response = await this.send(checked, 'spaceExportMeta', {
        query: { did: checked, space: input.space },
        signal,
        accept: 'application/vnd.dasl.star',
      });
      try {
        return Buffer.from(await readBoundedBytes(response, MAX_SPACE_META_BYTES));
      } catch (error) {
        if (abortReason(error)) throw new PodRepoError(503, 'ShardUnavailable', 'Repository shard did not answer in time', true);
        throw error;
      }
    });
  }

  public async spaceImport(
    did: string,
    method: 'spaceImportMeta' | 'spaceImportRepo',
    star: Uint8Array,
  ): Promise<Record<string, unknown>> {
    const checked = this.checkDid(did);
    const limit = method === 'spaceImportMeta' ? MAX_SPACE_META_BYTES : MAX_SPACE_STAR_BYTES;
    if (star.length > limit) throw new PodRepoError(413, 'PayloadTooLarge', 'Archive too large');
    // An import replaces state, so like a space write it is sent once: only a refusal before anything was done is retried.
    const result = await this.withRetries(checked, method, async () => {
      const signal = AbortSignal.timeout(this.writeTimeoutMs);
      let response: Response;
      try {
        response = await this.send(checked, method, {
          method: 'POST',
          query: { did: checked },
          body: star,
          contentType: 'application/vnd.dasl.star',
          signal,
        });
      } catch (error) {
        if (error instanceof PodRepoError && (error as PodRepoError & { transport?: boolean }).transport) {
          throw new PodRepoError(error.status, error.error, error.message, false);
        }
        throw error;
      }
      try {
        return await this.readJson(response);
      } catch (error) {
        if (abortReason(error)) throw new PodRepoError(504, 'ShardTimeout', 'Repository shard did not answer in time');
        throw error;
      }
    });
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new PodRepoError(502, 'InternalServerError', `Repository service answered ${method} with an unexpected shape`);
    }
    return result as Record<string, unknown>;
  }

  public shardIds(): string[] {
    return this.shardMap.shards.map((shard) => shard.shardId);
  }

  public async listRepos(shardId: string, input: { limit?: number; cursor?: string } = {}): Promise<PodRepoListReposPage> {
    if (input.cursor !== undefined && !isRepoDid(input.cursor)) {
      throw new PodRepoError(400, 'InvalidRequest', 'cursor must be a DID');
    }
    const base = this.shardUrlById(shardId);
    const page = await this.withRetries(shardId, 'listRepos', async () => {
      const signal = AbortSignal.timeout(this.requestTimeoutMs);
      const response = await this.sendTo(base, 'listRepos', {
        query: {
          ...(input.limit !== undefined ? { limit: String(input.limit) } : {}),
          ...(input.cursor ? { cursor: input.cursor } : {}),
        },
        signal,
      });
      try {
        return (await this.readJson(response)) as PodRepoListReposPage;
      } catch (error) {
        if (abortReason(error)) throw new PodRepoError(503, 'ShardUnavailable', 'Repository shard did not answer in time', true);
        throw error;
      }
    });
    if (!page || !Array.isArray(page.repos) || (page.cursor !== undefined && !isRepoDid(page.cursor))) {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered listRepos with an unexpected shape');
    }
    const repos: PodRepoListedRepo[] = [];
    for (const entry of page.repos) {
      if (
        !entry ||
        !isRepoDid(entry.did) ||
        typeof entry.head !== 'string' ||
        typeof entry.rev !== 'string' ||
        typeof entry.active !== 'boolean' ||
        !isOptionalStatus(entry.status)
      ) {
        throw new PodRepoError(502, 'InternalServerError', 'Repository service answered listRepos with an unexpected entry');
      }
      repos.push({
        did: entry.did,
        head: entry.head,
        rev: entry.rev,
        active: entry.active,
        ...(entry.status ? { status: entry.status } : {}),
      });
    }
    return { repos, ...(page.cursor ? { cursor: page.cursor } : {}) };
  }

  public async openShardRequest(
    shardId: string,
    method: string,
    request: { query?: Record<string, string>; signal: AbortSignal; accept?: string },
  ): Promise<Response> {
    return this.sendTo(this.shardUrlById(shardId), method, request);
  }

  /**
   * Open a streamed CAR answer. Only opening the stream is retried; the returned body pulls from the shard as the
   * consumer reads, and destroying it aborts the request (the shard stops at once).
   */
  private async openCarStream(
    did: string,
    method: string,
    query: Record<string, string>,
    signal: AbortSignal | undefined,
  ): Promise<PodRepoCarStream> {
    // `lifetime` ends the whole export: the caller going away, or the time cap.
    const lifetime = new AbortController();
    const lifetimeTimer = setTimeout(() => lifetime.abort(), this.streamMaxMs);
    lifetimeTimer.unref?.();
    const onCallerAbort = () => lifetime.abort();
    if (signal?.aborted) lifetime.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const cleanup = () => {
      clearTimeout(lifetimeTimer);
      signal?.removeEventListener('abort', onCallerAbort);
    };
    let response: Response;
    try {
      response = await this.withRetries(did, method, async () => {
        // Each attempt has its own controller: the headers timeout aborts this attempt only.
        const attempt = new AbortController();
        const headersTimer = setTimeout(() => attempt.abort(), this.streamHeadersTimeoutMs);
        const onLifetime = () => attempt.abort();
        if (lifetime.signal.aborted) attempt.abort();
        lifetime.signal.addEventListener('abort', onLifetime, { once: true });
        try {
          return await this.send(did, method, {
            query,
            signal: attempt.signal,
            accept: 'application/vnd.ipld.car',
          });
        } catch (error) {
          lifetime.signal.removeEventListener('abort', onLifetime);
          throw error;
        } finally {
          clearTimeout(headersTimer);
        }
      });
    } catch (error) {
      cleanup();
      throw error;
    }
    const rev = response.headers.get('atproto-repo-rev');
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!response.body || !rev || !type.startsWith('application/vnd.ipld.car')) {
      lifetime.abort();
      cleanup();
      throw new PodRepoError(502, 'InternalServerError', `Repository service answered ${method} with an unexpected shape`);
    }
    // Pull the shard's body chunk by chunk as the consumer reads. A consumer that goes away (destroy) aborts the
    // request at once, even while a read waits on the shard, so the shard stops the export; a stream read to its end
    // only cleans up; a shard that fails part way errors the stream (a truncated CAR never looks complete).
    const reader = response.body.getReader();
    let finished = false;
    const body = new Readable({
      read() {
        reader.read().then(
          (next) => {
            if (next.done) {
              finished = true;
              cleanup();
              this.push(null);
            } else {
              this.push(next.value);
            }
          },
          (error: unknown) => {
            // A read aborted because the consumer went away finds the stream already destroyed: nothing to report.
            if (!this.destroyed) this.destroy(error instanceof Error ? error : new Error(String(error)));
          },
        );
      },
      destroy(error, callback) {
        if (!finished) {
          lifetime.abort();
          void reader.cancel().catch(() => undefined);
        }
        cleanup();
        callback(error);
      },
    });
    return { rev, body };
  }

  // -------------------------------------------------------------------------
  // Readiness
  // -------------------------------------------------------------------------

  public async checkReady(): Promise<PodRepoReadiness> {
    const shards: PodRepoReadiness['shards'] = [];
    if (!this.token) {
      return { ready: false, reason: 'ACTIVITYPODS_TOKEN is not set', shards };
    }
    const covered = new Set<string>();
    for (const shard of this.shardMap.shards) {
      for (const vshard of shard.vshards) covered.add(vshard);
      if (!shard.url) {
        shards.push({ shardId: shard.shardId, ready: false, reason: 'no url in ATPROTO_REPO_SHARDS' });
        continue;
      }
      // An authenticated request with no DID: the shard checks the token first, then answers 400 InvalidRequest.
      // 400 proves the shard is up and accepts our token; 401 means the tokens differ; anything else is not ready.
      try {
        const response = await this.fetchImpl(`${shard.url}${PREFIX}getHead`, {
          method: 'GET',
          headers: { authorization: `Bearer ${this.token}`, accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 400) shards.push({ shardId: shard.shardId, ready: true });
        else if (response.status === 401) shards.push({ shardId: shard.shardId, ready: false, reason: 'token refused' });
        else shards.push({ shardId: shard.shardId, ready: false, reason: `answered ${response.status}` });
      } catch (error) {
        shards.push({ shardId: shard.shardId, ready: false, reason: abortReason(error) ? 'timeout' : 'unreachable' });
      }
    }
    const notReady = shards.find((shard) => !shard.ready);
    if (notReady) return { ready: false, reason: `shard ${notReady.shardId}: ${notReady.reason}`, shards };
    if (covered.size < 256) {
      return { ready: false, reason: `${256 - covered.size} vshards have no shard`, shards };
    }
    return { ready: true, shards };
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  private checkDid(did: unknown): string {
    if (!isRepoDid(did)) throw new PodRepoError(400, 'InvalidDid', 'Unsupported or malformed DID');
    return did;
  }

  private shardUrlFor(did: string): { shardId: string; url: string } {
    if (!this.token) {
      throw new PodRepoError(503, 'ServiceUnavailable', 'Repository service token is not configured');
    }
    const shard = this.shardMap.ownerOf(vshardOf(did));
    if (!shard || !shard.url) {
      throw new PodRepoError(503, 'ShardUnavailable', 'No repository shard is configured for this account');
    }
    return { shardId: shard.shardId, url: shard.url };
  }

  private shardUrlById(shardId: string): string {
    if (!this.token) {
      throw new PodRepoError(503, 'ServiceUnavailable', 'Repository service token is not configured');
    }
    const shard = this.shardMap.shards.find((candidate) => candidate.shardId === shardId);
    if (!shard || !shard.url) {
      throw new PodRepoError(503, 'ShardUnavailable', 'Repository shard is not configured');
    }
    return shard.url;
  }

  private async callJson<T>(
    did: string,
    method: string,
    request: { method?: 'GET' | 'POST'; query?: Record<string, string>; body?: string; timeoutMs?: number },
  ): Promise<T> {
    // Reads are always safe to repeat; so is a write, whose idempotency key is fixed before the first attempt.
    return this.withRetries(did, method, async () => {
      // One deadline for the whole exchange, answer body included.
      const signal = AbortSignal.timeout(request.timeoutMs ?? this.requestTimeoutMs);
      const response = await this.send(did, method, { ...request, signal });
      try {
        return (await this.readJson(response)) as T;
      } catch (error) {
        if (abortReason(error)) {
          throw new PodRepoError(503, 'ShardUnavailable', 'Repository shard did not answer in time', true);
        }
        throw error;
      }
    });
  }

  private async send(
    did: string,
    method: string,
    request: {
      method?: 'GET' | 'POST';
      query?: Record<string, string>;
      body?: string | Uint8Array;
      contentType?: string;
      signal: AbortSignal;
      accept?: string;
    },
  ): Promise<Response> {
    return this.sendTo(this.shardUrlFor(did).url, method, request);
  }

  private async sendTo(
    base: string,
    method: string,
    request: {
      method?: 'GET' | 'POST';
      query?: Record<string, string>;
      body?: string | Uint8Array;
      contentType?: string;
      signal: AbortSignal;
      accept?: string;
    },
  ): Promise<Response> {
    const url = new URL(`${base}${PREFIX}${method}`);
    for (const [name, value] of Object.entries(request.query ?? {})) url.searchParams.set(name, value);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: request.method ?? 'GET',
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: request.accept ?? 'application/json',
          ...(request.body !== undefined ? { 'content-type': request.contentType ?? 'application/json' } : {}),
        },
        ...(request.body !== undefined ? { body: request.body as BodyInit } : {}),
        redirect: 'error',
        signal: request.signal,
      });
    } catch (error) {
      const failure = new PodRepoError(
        503,
        'ShardUnavailable',
        abortReason(error) || request.signal.aborted ? 'Repository shard did not answer in time' : 'Repository shard is unreachable',
        true,
      );
      // The request may or may not have reached the shard: a caller that must not repeat a write reads this.
      (failure as PodRepoError & { transport?: boolean }).transport = true;
      throw failure;
    }
    if (!response.ok) throw await this.errorFrom(response);
    return response;
  }

  private async readJson(response: Response): Promise<unknown> {
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!type.startsWith('application/json')) {
      await response.body?.cancel().catch(() => undefined);
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered with a non-JSON body');
    }
    const text = await readBounded(response, MAX_JSON_RESPONSE_BYTES);
    try {
      return JSON.parse(text);
    } catch {
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answered with invalid JSON');
    }
  }

  private async errorFrom(response: Response): Promise<PodRepoError> {
    let error = 'InternalServerError';
    let message = 'Repository service error';
    try {
      const parsed = JSON.parse(await readBounded(response, 64 * 1024)) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === 'string' && /^[A-Za-z]{1,64}$/.test(parsed.error)) error = parsed.error;
      if (typeof parsed.message === 'string') message = parsed.message.slice(0, 500);
    } catch {
      // Not the shard's JSON error (a proxy page, a truncated body): keep the generic one.
    }
    const status = response.status;
    const retryable = status === 503 && RETRYABLE_ERRORS.has(error);
    return new PodRepoError(status, error, message, retryable);
  }

  /** `target` is the DID the call is for, or a shard id for calls addressed to one shard. */
  private async withRetries<T>(target: string, method: string, attempt: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let n = 1; n <= this.maxAttempts; n += 1) {
      try {
        return await attempt();
      } catch (error) {
        lastError = error;
        const retryable = error instanceof PodRepoError && error.retryable;
        if (!retryable || n === this.maxAttempts) break;
        const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** (n - 1));
        const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
        this.logger?.warn('Repository shard call failed; retrying', {
          method,
          attempt: n,
          error: (error as PodRepoError).error,
          shardId: target.startsWith('did:') ? (this.shardMap.ownerOf(vshardOf(target))?.shardId ?? null) : target,
        });
        await this.sleep(jittered);
      }
    }
    throw lastError;
  }
}

/** Account status values of com.atproto.sync.getRepoStatus / listRepos (open set, but plain lower-case words). */
function isOptionalStatus(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === 'string' && /^[a-z]{1,32}$/.test(value));
}

/** Read a response body as text, refusing more than `maxBytes`. */
async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PodRepoError(502, 'InternalServerError', 'Repository service answer is too large');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answer is too large');
    }
    parts.push(value);
  }
  return Buffer.concat(parts);
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new PodRepoError(502, 'InternalServerError', 'Repository service answer is too large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new PodRepoError(502, 'InternalServerError', 'Repository service answer is too large');
    }
    parts.push(value);
  }
  return Buffer.concat(parts).toString('utf8');
}
