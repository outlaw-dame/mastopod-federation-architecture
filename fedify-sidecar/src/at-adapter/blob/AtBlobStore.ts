/**
 * V6.5 Phase 5: AT Blob Store
 *
 * Manages storage and retrieval of blobs (images, video, audio) in the context
 * of an account DID. Every store names a blob by its real CID: CIDv1, raw
 * codec, SHA-256 of the exact bytes (see BlobCid.ts), and checks bytes against
 * that CID when it reads them back.
 *
 * Production stores:
 * - MediaPipelineAtBlobStore: bytes live once in the media pipeline's
 *   hash-keyed bucket (shared with ActivityPub media); a per-DID reference
 *   index in Redis decides which accounts may serve which blob.
 * - RedisAtBlobStore: bytes in Redis; for small deployments without the
 *   media pipeline.
 * DefaultAtBlobStore keeps blobs in process memory and is for tests only.
 */

import { rawBlobCidFromSha256Hex, sha256Hex, sha256HexFromRawBlobCid } from './BlobCid.js';
import { blobSourceBytes, isSpooledBlob, sendSpooledBlob, type BlobSource, type SpooledBlob } from './SpooledBlob.js';
import { logger } from '../../utils/logger.js';

export interface AtBlobRef {
  $type: 'blob';
  ref: { $link: string };
  mimeType: string;
  size: number;
}

export interface StoredBlobMetadata {
  did: string;
  cid: string;
  mimeType: string;
  size: number;
  createdAt: string;
  /** The picture's size, when the pipeline that made it said so (never stored). */
  width?: number;
  height?: number;
}

export interface PutBlobOptions {
  /** Refuse media that carries a location (EXIF GPS, video location atoms). */
  rejectLocationMetadata?: boolean;
  /**
   * No record references the blob yet (uploadBlob): keep its bytes out of
   * public delivery until a record makes it permanent (see publish).
   */
  temporary?: boolean;
}

/** ATProto rendition profiles, matching the media pipeline's (app.bsky lexicon limits). */
export type AtBlobRenditionProfile = 'post-image' | 'external-thumb' | 'profile-image' | 'post-video';

export interface AtBlobStore {
  /** Stores the exact bytes. The returned MIME type may be the sniffed one. */
  putBlob(did: string, source: BlobSource, mimeType: string, options?: PutBlobOptions): Promise<StoredBlobMetadata>;
  getBlob(did: string, cid: string): Promise<Uint8Array | null>;
  getBlobMetadata(did: string, cid: string): Promise<StoredBlobMetadata | null>;
  /** Drops this DID's metadata for a blob (the lifecycle decides when). */
  forget?(did: string, cid: string): Promise<void>;
  /**
   * Stores an ATProto rendition of canonical media (privacy-processed, within
   * lexicon limits) for this DID, from bytes or from an object already stored
   * under a SHA-256. Stores without a media pipeline cannot.
   */
  prepare?(
    did: string,
    source: { bytes: Uint8Array; mimeType: string } | { sha256: string; mimeType: string },
    profile: AtBlobRenditionProfile
  ): Promise<StoredBlobMetadata>;
  /**
   * The same for a file on one of our own Pods, by its address: the pipeline reads it from the Pod and picks the
   * profile, or makes a still PNG or JPEG for an avatar. `presentation` is "gif" for a GIF, which becomes a video. Null
   * when there is no such file.
   */
  preparePodFile?(did: string, sourceUrl: string, avatar?: boolean): Promise<(StoredBlobMetadata & { presentation?: 'gif' }) | null>;
  /** Public CDN URL of a blob's bytes, when the store has one. */
  publicUrl?(cid: string, mimeType: string): Promise<string | null>;
}

/** 99 MB, the media pipeline's limit and mastodon.social's for video. */
export const AT_BLOB_MAX_BYTES = 99 * 1024 * 1024;

/** Transcoding a video may take the pipeline up to its own two-minute limit. */
const VIDEO_PREPARE_TIMEOUT_MS = 150_000;

/** The byte store refused the media; `code` says why. */
export class BlobRejectedError extends Error {
  constructor(message: string, readonly code: 'LocationMetadata' | 'UnsupportedMediaType' | 'TooLarge' | 'TakenDown') {
    super(message);
    this.name = 'BlobRejectedError';
  }
}

/** In-process blob store for tests. Blobs are lost on restart and not shared between instances. */
export class DefaultAtBlobStore implements AtBlobStore {
  private blobs = new Map<string, { bytes: Uint8Array; meta: StoredBlobMetadata }>();

  async putBlob(did: string, source: BlobSource, mimeType: string): Promise<StoredBlobMetadata> {
    const bytes = await blobSourceBytes(source);
    const cid = rawBlobCidFromSha256Hex(sha256Hex(bytes));

    const meta: StoredBlobMetadata = {
      did,
      cid,
      mimeType,
      size: bytes.length,
      createdAt: new Date().toISOString()
    };

    const key = `${did}:${cid}`;
    this.blobs.set(key, { bytes, meta });

    return meta;
  }

  async getBlob(did: string, cid: string): Promise<Uint8Array | null> {
    const key = `${did}:${cid}`;
    const entry = this.blobs.get(key);
    return entry ? entry.bytes : null;
  }

  async getBlobMetadata(did: string, cid: string): Promise<StoredBlobMetadata | null> {
    const key = `${did}:${cid}`;
    const entry = this.blobs.get(key);
    return entry ? entry.meta : null;
  }

  async forget(did: string, cid: string): Promise<void> {
    this.blobs.delete(`${did}:${cid}`);
  }
}

type RedisLike = {
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del?(...keys: string[]): Promise<unknown>;
};

type RedisBlobRecord = {
  did: string;
  cid: string;
  mimeType: string;
  size: number;
  createdAt: string;
  bytesBase64: string;
};

export class RedisAtBlobStore implements AtBlobStore {
  constructor(
    private readonly redis: RedisLike,
    private readonly keyPrefix = 'at:blob'
  ) {}

  async putBlob(did: string, source: BlobSource, mimeType: string): Promise<StoredBlobMetadata> {
    const bytes = await blobSourceBytes(source);
    const cid = this.generateCid(bytes);
    const createdAt = new Date().toISOString();
    const bytesBase64 = Buffer.from(bytes).toString('base64');

    const record: RedisBlobRecord = {
      did,
      cid,
      mimeType,
      size: bytes.length,
      createdAt,
      bytesBase64,
    };

    await this.redis.set(this.buildKey(did, cid), JSON.stringify(record));

    return {
      did,
      cid,
      mimeType,
      size: bytes.length,
      createdAt,
    };
  }

  async getBlob(did: string, cid: string): Promise<Uint8Array | null> {
    const record = await this.getRecord(did, cid);
    if (!record) {
      return null;
    }

    const bytes = Uint8Array.from(Buffer.from(record.bytesBase64, 'base64'));
    assertBytesMatchCid(bytes, cid);
    return bytes;
  }

  async getBlobMetadata(did: string, cid: string): Promise<StoredBlobMetadata | null> {
    const record = await this.getRecord(did, cid);
    if (!record) {
      return null;
    }

    return {
      did: record.did,
      cid: record.cid,
      mimeType: record.mimeType,
      size: record.size,
      createdAt: record.createdAt,
    };
  }

  async forget(did: string, cid: string): Promise<void> {
    await this.redis.del?.(this.buildKey(did, cid));
  }

  private buildKey(did: string, cid: string): string {
    return `${this.keyPrefix}:${did}:${cid}`;
  }

  private generateCid(bytes: Uint8Array): string {
    return rawBlobCidFromSha256Hex(sha256Hex(bytes));
  }

  private async getRecord(did: string, cid: string): Promise<RedisBlobRecord | null> {
    const raw = await this.redis.get(this.buildKey(did, cid));
    if (!raw) {
      return null;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<RedisBlobRecord>;
      if (
        typeof parsed.did !== 'string' ||
        typeof parsed.cid !== 'string' ||
        typeof parsed.mimeType !== 'string' ||
        typeof parsed.size !== 'number' ||
        typeof parsed.createdAt !== 'string' ||
        typeof parsed.bytesBase64 !== 'string'
      ) {
        return null;
      }

      return parsed as RedisBlobRecord;
    } catch {
      return null;
    }
  }
}

export class BlobIntegrityError extends Error {
  constructor(cid: string) {
    super(`Stored bytes do not match blob CID ${cid}`);
    this.name = 'BlobIntegrityError';
  }
}

function assertBytesMatchCid(bytes: Uint8Array, cid: string): void {
  const expected = sha256HexFromRawBlobCid(cid);
  if (!expected || sha256Hex(bytes) !== expected) {
    throw new BlobIntegrityError(cid);
  }
}

type RedisIndexLike = {
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del?(...keys: string[]): Promise<unknown>;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface MediaPipelineAtBlobStoreOptions {
  /** Base URL of the media pipeline sidecar, e.g. http://media-pipeline-sidecar:8090 */
  baseUrl: string;
  /** The sidecar's INTERNAL_BEARER_TOKEN. */
  bearerToken: string;
  /** Redis holding the per-DID blob references. */
  index: RedisIndexLike;
  keyPrefix?: string;
  timeoutMs?: number;
  maxBytes?: number;
  retries?: number;
  fetchImpl?: FetchLike;
}

/**
 * Blobs stored once, by SHA-256, in the media pipeline's bucket.
 *
 * - The bytes live at the same key the media pipeline uses for its own
 *   objects (<sha256>.<ext>), so a blob that is also an ActivityPub image is
 *   stored once for both protocols.
 * - Which account may serve which blob is a per-DID reference in Redis, as in
 *   the reference PDS, so getBlob for one account cannot be used to probe
 *   another account's blobs, and an account's references can be dropped on
 *   takedown without touching another account's identical upload.
 * - Bytes read back are hashed and checked against the CID.
 */
export class MediaPipelineAtBlobStore implements AtBlobStore {
  private readonly baseUrl: string;
  private readonly keyPrefix: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly retries: number;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly options: MediaPipelineAtBlobStoreOptions) {
    if (!options.baseUrl || !options.bearerToken) {
      throw new Error('MediaPipelineAtBlobStore needs the media pipeline base URL and bearer token');
    }
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.keyPrefix = options.keyPrefix ?? 'at:blob';
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxBytes = options.maxBytes ?? AT_BLOB_MAX_BYTES;
    this.retries = options.retries ?? 2;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async putBlob(did: string, source: BlobSource, mimeType: string, options: PutBlobOptions = {}): Promise<StoredBlobMetadata> {
    const size = isSpooledBlob(source) ? source.size : source.byteLength;
    if (size > this.maxBytes) {
      throw new BlobRejectedError(`Blob exceeds the ${this.maxBytes}-byte limit`, 'TooLarge');
    }
    const digest = isSpooledBlob(source) ? source.sha256 : sha256Hex(source);
    const cid = rawBlobCidFromSha256Hex(digest);

    const headers = {
      'content-type': mimeType,
      'x-content-sha256': digest,
      ...(options.rejectLocationMetadata ? { 'x-reject-location-metadata': '1' } : {}),
      ...(options.temporary ? { 'x-blob-state': 'temporary' } : {})
    };
    const response = await this.request(
      `/internal/blobs/${digest}`,
      isSpooledBlob(source)
        ? { method: 'PUT', headers, file: source }
        : { method: 'PUT', headers, body: Buffer.from(source.buffer, source.byteOffset, source.byteLength) as unknown as BodyInit }
    );
    await throwIfRejected(response, cid);
    const stored = (await response.json()) as { sha256?: string; size?: number; mimeType?: string };
    if (stored.sha256 !== digest || stored.size !== size) {
      throw new Error(`Media pipeline stored different bytes for blob ${cid}`);
    }
    return this.remember(did, cid, stored.mimeType || mimeType, size);
  }

  async prepare(
    did: string,
    source: { bytes: Uint8Array; mimeType: string } | { sha256: string; mimeType: string },
    profile: AtBlobRenditionProfile
  ): Promise<StoredBlobMetadata> {
    const timeoutMs = profile === 'post-video' ? Math.max(this.timeoutMs, VIDEO_PREPARE_TIMEOUT_MS) : this.timeoutMs;
    const response = 'bytes' in source
      ? await this.request(`/internal/blobs/prepare?profile=${encodeURIComponent(profile)}`, {
          method: 'POST',
          headers: { 'content-type': source.mimeType },
          body: Buffer.from(source.bytes)
        }, timeoutMs)
      : await this.request(
          `/internal/blobs/${source.sha256}/prepare?profile=${encodeURIComponent(profile)}&mimeType=${encodeURIComponent(source.mimeType)}`,
          { method: 'POST' },
          timeoutMs
        );
    await throwIfRejected(response, profile);
    return this.storedRendition(did, await response.json());
  }

  async preparePodFile(did: string, sourceUrl: string, avatar = false): Promise<(StoredBlobMetadata & { presentation?: 'gif' }) | null> {
    const response = await this.request('/internal/blobs/prepare-source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceUrl, ...(avatar ? { avatar: true } : {}) })
    }, Math.max(this.timeoutMs, VIDEO_PREPARE_TIMEOUT_MS));
    if (response.status === 404) {
      await response.arrayBuffer().catch(() => undefined);
      return null;
    }
    await throwIfRejected(response, 'post media');
    const answer = (await response.json()) as { presentation?: unknown };
    const meta = await this.storedRendition(did, answer);
    return answer.presentation === 'gif' ? { ...meta, presentation: 'gif' } : meta;
  }

  /** Remembers a rendition the pipeline stored for this DID, with its size where the answer has it. */
  private async storedRendition(did: string, answer: unknown): Promise<StoredBlobMetadata> {
    const stored = answer as { sha256?: string; size?: number; mimeType?: string; width?: number; height?: number };
    if (!stored.sha256 || !/^[0-9a-f]{64}$/.test(stored.sha256) || typeof stored.size !== 'number' || !stored.mimeType) {
      throw new Error('Media pipeline returned an invalid rendition');
    }
    const meta = await this.remember(did, rawBlobCidFromSha256Hex(stored.sha256), stored.mimeType, stored.size);
    return isPixels(stored.width) && isPixels(stored.height) ? { ...meta, width: stored.width, height: stored.height } : meta;
  }

  async publicUrl(cid: string, mimeType: string): Promise<string | null> {
    const digest = sha256HexFromRawBlobCid(cid);
    if (!digest) return null;
    const response = await this.request(`/internal/blobs/${digest}/meta?mimeType=${encodeURIComponent(mimeType)}`, { method: 'GET' });
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      return null;
    }
    const meta = (await response.json()) as { url?: string };
    return typeof meta.url === 'string' && /^https?:\/\//.test(meta.url) ? meta.url : null;
  }

  async forget(did: string, cid: string): Promise<void> {
    await this.options.index.del?.(this.refKey(did, cid));
  }

  /** BlobBytesJanitor: delete bytes no account and no canonical asset uses. */
  async deleteIfUnused(sha256: string, mimeType: string): Promise<void> {
    const response = await this.request(`/internal/blobs/${sha256}?mimeType=${encodeURIComponent(mimeType)}`, { method: 'DELETE' });
    await response.arrayBuffer().catch(() => undefined);
  }

  /** BlobBytesJanitor: a record now references the blob, so its bytes become public. */
  async publish(sha256: string, mimeType: string): Promise<void> {
    const response = await this.request(`/internal/blobs/${sha256}/publish?mimeType=${encodeURIComponent(mimeType)}`, { method: 'POST' });
    await response.arrayBuffer().catch(() => undefined);
    if (response.ok) return;
    // A media pipeline older than this sidecar has no publish route (404) and
    // stores every upload public already. If the bytes are public, carry on,
    // so the two can be deployed in either order.
    if (response.status === 404 && (await this.publicUrl(rawBlobCidFromSha256Hex(sha256), mimeType))) {
      logger.warn({ sha256, mimeType }, 'media pipeline has no blob publish route; the upload is already public (older pipeline)');
      return;
    }
    // A record must not point at bytes that could not be published.
    throw new Error(`media pipeline publish failed with status ${response.status}`);
  }

  /** BlobBytesJanitor: move the object out of the public bucket for a takedown. */
  async quarantine(sha256: string, mimeType: string, reason?: string): Promise<void> {
    await this.moderate(sha256, mimeType, 'quarantine', reason);
  }

  async unquarantine(sha256: string, mimeType: string, reason?: string): Promise<void> {
    await this.moderate(sha256, mimeType, 'unquarantine', reason);
  }

  private async moderate(sha256: string, mimeType: string, action: 'quarantine' | 'unquarantine', reason?: string): Promise<void> {
    const query = new URLSearchParams({ mimeType, ...(reason ? { reason } : {}) });
    const response = await this.request(`/internal/blobs/${sha256}/${action}?${query.toString()}`, { method: 'POST' });
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) {
      // A takedown that cannot be enforced on the bucket must not pass silently.
      throw new Error(`media pipeline ${action} failed with status ${response.status}`);
    }
  }

  private async remember(did: string, cid: string, mimeType: string, size: number): Promise<StoredBlobMetadata> {
    const meta: StoredBlobMetadata = { did, cid, mimeType, size, createdAt: new Date().toISOString() };
    await this.options.index.set(this.refKey(did, cid), JSON.stringify(meta));
    return meta;
  }

  async getBlobMetadata(did: string, cid: string): Promise<StoredBlobMetadata | null> {
    if (!sha256HexFromRawBlobCid(cid)) return null;
    const raw = await this.options.index.get(this.refKey(did, cid));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StoredBlobMetadata>;
      if (
        parsed.did !== did ||
        parsed.cid !== cid ||
        typeof parsed.mimeType !== 'string' ||
        typeof parsed.size !== 'number' ||
        typeof parsed.createdAt !== 'string'
      ) {
        return null;
      }
      return parsed as StoredBlobMetadata;
    } catch {
      return null;
    }
  }

  async getBlob(did: string, cid: string): Promise<Uint8Array | null> {
    const meta = await this.getBlobMetadata(did, cid);
    if (!meta) return null;
    const digest = sha256HexFromRawBlobCid(cid)!;
    const response = await this.request(
      `/internal/blobs/${digest}?mimeType=${encodeURIComponent(meta.mimeType)}`,
      { method: 'GET' }
    );
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Media pipeline could not return blob ${cid}: HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    assertBytesMatchCid(bytes, cid);
    return bytes;
  }

  private refKey(did: string, cid: string): string {
    return `${this.keyPrefix}:ref:${did}:${cid}`;
  }

  private async request(
    path: string,
    init: Omit<RequestInit, 'headers'> & { headers?: Record<string, string>; file?: SpooledBlob },
    timeoutMs = this.timeoutMs
  ): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        const url = `${this.baseUrl}${path}`;
        const headers = { ...init.headers, authorization: `Bearer ${this.options.bearerToken}` };
        const signal = AbortSignal.timeout(timeoutMs);
        const response = init.file
          ? await sendSpooledBlob(url, { method: init.method ?? 'PUT', headers, signal }, init.file)
          : await this.fetchImpl(url, { ...init, headers, signal });
        if (response.status >= 500 && attempt < this.retries) {
          await response.arrayBuffer().catch(() => undefined);
          await delay(attempt);
          continue;
        }
        return response;
      } catch (error) {
        lastError = error;
        if (attempt >= this.retries) break;
        await delay(attempt);
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Media pipeline request failed');
  }
}

async function throwIfRejected(response: Response, subject: string): Promise<void> {
  if (response.ok) return;
  let error = '';
  let message: string | undefined;
  try {
    ({ error = '', message } = (await response.json()) as { error?: string; message?: string });
  } catch {
    // not JSON
  }
  if (response.status === 422 && error === 'location-metadata') {
    throw new BlobRejectedError('Media carries location metadata; remove it and upload again', 'LocationMetadata');
  }
  if (response.status === 410) throw new BlobRejectedError(`Blob ${subject} has been taken down, cannot re-upload`, 'TakenDown');
  if (response.status === 415) throw new BlobRejectedError(`Unsupported media type for ${subject}`, 'UnsupportedMediaType');
  if (response.status === 413 || (response.status === 422 && error === 'rendition-too-large')) {
    throw new BlobRejectedError(`Media too large for ${subject}`, 'TooLarge');
  }
  if (response.status === 422 && error === 'video-over-limits') {
    throw new BlobRejectedError(message ?? 'Video is over the size or frame rate limit', 'TooLarge');
  }
  throw new Error(`Media pipeline rejected ${subject}: HTTP ${response.status}`);
}

function delay(attempt: number): Promise<void> {
  const capped = Math.min(2_000, 200 * 2 ** attempt);
  return new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * capped)));
}

export type AtBlobStoreKind = 'media-pipeline' | 'redis' | 'memory';

export interface AtBlobStoreSelection {
  kind: AtBlobStoreKind;
  store: AtBlobStore;
  warning?: string;
}

/**
 * AT_BLOB_STORE=media-pipeline|redis|memory. Without it, the media pipeline
 * store is used when MEDIA_PIPELINE_BLOB_BASE_URL and MEDIA_PIPELINE_BLOB_TOKEN
 * are set, and Redis otherwise. Memory must be asked for explicitly.
 */
export function createAtBlobStoreFromEnv(
  env: Record<string, string | undefined>,
  redis: RedisIndexLike
): AtBlobStoreSelection {
  const requested = (env['AT_BLOB_STORE'] || '').trim().toLowerCase();
  const baseUrl = (env['MEDIA_PIPELINE_BLOB_BASE_URL'] || '').trim();
  const token = env['MEDIA_PIPELINE_BLOB_TOKEN'] || '';
  const kind: AtBlobStoreKind = requested === 'media-pipeline' || requested === 'redis' || requested === 'memory'
    ? requested
    : baseUrl && token ? 'media-pipeline' : 'redis';

  if (kind === 'media-pipeline') {
    return {
      kind,
      store: new MediaPipelineAtBlobStore({
        baseUrl,
        bearerToken: token,
        index: redis,
        maxBytes: Number(env['AT_BLOB_MAX_BYTES']) || undefined
      })
    };
  }
  if (kind === 'memory') {
    return {
      kind,
      store: new DefaultAtBlobStore(),
      warning: 'AT blobs are kept in process memory: they are lost on restart and not shared between instances'
    };
  }
  return {
    kind,
    store: new RedisAtBlobStore(redis),
    warning: 'AT blob bytes are stored in Redis; set MEDIA_PIPELINE_BLOB_BASE_URL and MEDIA_PIPELINE_BLOB_TOKEN to store them once in the media bucket'
  };
}

const isPixels = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0;
