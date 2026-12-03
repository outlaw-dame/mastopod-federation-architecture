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
}

export interface AtBlobStore {
  putBlob(did: string, bytes: Uint8Array, mimeType: string): Promise<StoredBlobMetadata>;
  getBlob(did: string, cid: string): Promise<Uint8Array | null>;
  getBlobMetadata(did: string, cid: string): Promise<StoredBlobMetadata | null>;
}

/** In-process blob store for tests. Blobs are lost on restart and not shared between instances. */
export class DefaultAtBlobStore implements AtBlobStore {
  private blobs = new Map<string, { bytes: Uint8Array; meta: StoredBlobMetadata }>();

  async putBlob(did: string, bytes: Uint8Array, mimeType: string): Promise<StoredBlobMetadata> {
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
}

type RedisLike = {
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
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

  async putBlob(did: string, bytes: Uint8Array, mimeType: string): Promise<StoredBlobMetadata> {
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
    this.maxBytes = options.maxBytes ?? 100 * 1024 * 1024;
    this.retries = options.retries ?? 2;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async putBlob(did: string, bytes: Uint8Array, mimeType: string): Promise<StoredBlobMetadata> {
    if (bytes.byteLength > this.maxBytes) {
      throw new Error(`Blob exceeds the ${this.maxBytes}-byte limit`);
    }
    const digest = sha256Hex(bytes);
    const cid = rawBlobCidFromSha256Hex(digest);

    const response = await this.request(`/internal/blobs/${digest}`, {
      method: 'PUT',
      headers: {
        'content-type': mimeType,
        'x-content-sha256': digest
      },
      body: Buffer.from(bytes)
    });
    if (!response.ok) {
      throw new Error(`Media pipeline rejected blob ${cid}: HTTP ${response.status}`);
    }
    const stored = (await response.json()) as { sha256?: string; size?: number };
    if (stored.sha256 !== digest || stored.size !== bytes.byteLength) {
      throw new Error(`Media pipeline stored different bytes for blob ${cid}`);
    }

    const meta: StoredBlobMetadata = {
      did,
      cid,
      mimeType,
      size: bytes.byteLength,
      createdAt: new Date().toISOString()
    };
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

  private async request(path: string, init: RequestInit): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt += 1) {
      try {
        const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          ...init,
          headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${this.options.bearerToken}` },
          signal: AbortSignal.timeout(this.timeoutMs)
        });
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
