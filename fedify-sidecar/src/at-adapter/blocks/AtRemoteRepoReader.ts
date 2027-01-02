/**
 * Reads public records from another account's own repo, without an AppView:
 * the DID document names the account's PDS (#atproto_pds), and the PDS serves
 * com.atproto.repo.listRecords / getRecord.
 *
 * Hardened like the other outbound fetches here:
 *   - https only, to the PDS endpoint of the DID document (no redirects);
 *   - requests go through the shared egress policy (DNS resolved and pinned,
 *     private, loopback and other non-public addresses refused);
 *   - timeouts on headers and body, a byte cap per response, a page size cap;
 *   - a token bucket per PDS host and a cap on requests in flight.
 *
 * Failures throw AtRemoteRepoError; callers treat them as "unknown", never as
 * "no records".
 */

import { secureActivityPubRequest } from '../../security/activitypub-egress-policy.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { HostRateLimiter } from './AtBoundedCache.js';
import { isValidRkey } from './AtBlockListUris.js';

export type AtRemoteRepoErrorCode = 'unresolvable' | 'rate_limited' | 'unavailable' | 'invalid_response';

export class AtRemoteRepoError extends Error {
  /**
   * True when this reader refused the request itself (its in-flight cap or a host's request
   * budget) and nothing was sent: the remote repo was not asked, so it has not failed.
   */
  public readonly local: boolean;

  public constructor(
    public readonly code: AtRemoteRepoErrorCode,
    message: string,
    options: { local?: boolean } = {},
  ) {
    super(message);
    this.name = 'AtRemoteRepoError';
    this.local = options.local === true;
  }
}

/** Whether an error is this reader's own capacity refusal (nothing was sent to the remote repo). */
export function isLocalAtRemoteRepoRejection(error: unknown): boolean {
  return error instanceof AtRemoteRepoError && error.local;
}

export interface AtRemoteRecord {
  uri: string;
  rkey: string;
  cid: string | null;
  value: Record<string, unknown>;
}

export interface AtRemoteRecordPage {
  records: AtRemoteRecord[];
  cursor: string | null;
}

export interface AtRemoteRepoReader {
  /** A page of records, by record key: from the last one down, or with `reverse` from the first one up. */
  listRecords(
    did: string,
    collection: string,
    options?: { cursor?: string | null; limit?: number; reverse?: boolean },
  ): Promise<AtRemoteRecordPage>;
  /** The record, or null when the repo has no such record. */
  getRecord(did: string, collection: string, rkey: string): Promise<AtRemoteRecord | null>;
}

export interface AtRemoteJsonResponse {
  status: number;
  body: unknown;
}

export type AtRemoteJsonFetcher = (
  url: URL,
  options: { timeoutMs: number; maxBytes: number },
) => Promise<AtRemoteJsonResponse>;

export interface HttpAtRemoteRepoReaderOptions {
  /** The PDS endpoint (origin) named by a DID document, or null. */
  resolvePdsEndpoint: (did: string) => Promise<string | null>;
  fetchJson?: AtRemoteJsonFetcher;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxInFlight?: number;
  rateLimiter?: HostRateLimiter;
}

const NSID_RE = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z][a-zA-Z0-9-]*){2,}$/u;
const MAX_CURSOR_LENGTH = 512;

type BoundedBody = AsyncIterable<Uint8Array> & { destroy?: () => void };

/** GET through the shared egress policy, no redirects, with a byte cap. */
export const defaultAtRemoteJsonFetcher: AtRemoteJsonFetcher = async (url, { timeoutMs, maxBytes }) => {
  const response = await secureActivityPubRequest(url, {
    method: 'GET',
    headers: { accept: 'application/json', 'user-agent': 'activitypods-fedify-sidecar (atproto block checks)' },
    headersTimeout: timeoutMs,
    bodyTimeout: timeoutMs,
  });
  const body = response.body as unknown as BoundedBody;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const buffer = Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        body.destroy?.();
        throw new AtRemoteRepoError('invalid_response', `Response exceeded ${maxBytes} bytes`);
      }
      chunks.push(buffer);
    }
  } catch (error) {
    body.destroy?.();
    throw error;
  }
  let parsed: unknown = null;
  try {
    parsed = total > 0 ? JSON.parse(Buffer.concat(chunks, total).toString('utf8')) : null;
  } catch {
    parsed = null;
  }
  return { status: response.statusCode, body: parsed };
};

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class HttpAtRemoteRepoReader implements AtRemoteRepoReader {
  private readonly fetchJson: AtRemoteJsonFetcher;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxInFlight: number;
  private readonly rateLimiter: HostRateLimiter;
  private inFlight = 0;

  public constructor(private readonly options: HttpAtRemoteRepoReaderOptions) {
    this.fetchJson = options.fetchJson ?? defaultAtRemoteJsonFetcher;
    this.timeoutMs = Math.min(Math.max(options.timeoutMs ?? 5_000, 500), 30_000);
    this.maxResponseBytes = Math.min(Math.max(options.maxResponseBytes ?? 512 * 1024, 16 * 1024), 4 * 1024 * 1024);
    this.maxInFlight = Math.max(1, options.maxInFlight ?? 16);
    this.rateLimiter = options.rateLimiter ?? new HostRateLimiter({ capacity: 40, refillPerSecond: 8 });
  }

  /** How many requests this reader sends at once; more are refused locally. */
  get maxRequestsInFlight(): number {
    return this.maxInFlight;
  }

  async listRecords(
    did: string,
    collection: string,
    options: { cursor?: string | null; limit?: number; reverse?: boolean } = {},
  ): Promise<AtRemoteRecordPage> {
    const endpoint = await this.endpointFor(did, collection);
    const url = new URL('/xrpc/com.atproto.repo.listRecords', endpoint);
    url.searchParams.set('repo', did);
    url.searchParams.set('collection', collection);
    url.searchParams.set('limit', String(Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 100)));
    if (options.cursor) url.searchParams.set('cursor', options.cursor);
    if (options.reverse) url.searchParams.set('reverse', 'true');

    const response = await this.request(url);
    if (response.status < 200 || response.status >= 300) {
      throw new AtRemoteRepoError('unavailable', `listRecords answered ${response.status} for ${did}/${collection}`);
    }
    const body = asObject(response.body);
    if (!body || !Array.isArray(body['records'])) {
      throw new AtRemoteRepoError('invalid_response', `listRecords returned no records array for ${did}/${collection}`);
    }
    const records: AtRemoteRecord[] = [];
    for (const entry of body['records'] as unknown[]) {
      const record = this.toRecord(entry, did, collection);
      if (record) records.push(record);
    }
    const rawCursor = body['cursor'];
    const cursor = typeof rawCursor === 'string' && rawCursor.length > 0 && rawCursor.length <= MAX_CURSOR_LENGTH
      ? rawCursor
      : null;
    // A cursor that does not move would page forever.
    return { records, cursor: cursor && cursor !== options.cursor ? cursor : null };
  }

  async getRecord(did: string, collection: string, rkey: string): Promise<AtRemoteRecord | null> {
    if (!isValidRkey(rkey)) throw new AtRemoteRepoError('invalid_response', `Invalid record key ${rkey}`);
    const endpoint = await this.endpointFor(did, collection);
    const url = new URL('/xrpc/com.atproto.repo.getRecord', endpoint);
    url.searchParams.set('repo', did);
    url.searchParams.set('collection', collection);
    url.searchParams.set('rkey', rkey);

    const response = await this.request(url);
    const body = asObject(response.body);
    if (response.status === 404 || (response.status === 400 && body?.['error'] === 'RecordNotFound')) return null;
    if (response.status < 200 || response.status >= 300) {
      throw new AtRemoteRepoError('unavailable', `getRecord answered ${response.status} for ${did}/${collection}/${rkey}`);
    }
    const record = this.toRecord(body, did, collection);
    if (!record || record.rkey !== rkey) {
      throw new AtRemoteRepoError('invalid_response', `getRecord returned another record for ${did}/${collection}/${rkey}`);
    }
    return record;
  }

  /** Only records of this repo and collection are kept; anything else in the answer is ignored. */
  private toRecord(entry: unknown, did: string, collection: string): AtRemoteRecord | null {
    const object = asObject(entry);
    const value = asObject(object?.['value']);
    const uri = typeof object?.['uri'] === 'string' ? (object['uri'] as string) : '';
    const prefix = `at://${did}/${collection}/`;
    if (!value || !uri.startsWith(prefix)) return null;
    const rkey = uri.slice(prefix.length);
    if (!isValidRkey(rkey)) return null;
    const cid = typeof object?.['cid'] === 'string' ? (object['cid'] as string) : null;
    return { uri, rkey, cid, value };
  }

  private async endpointFor(did: string, collection: string): Promise<string> {
    if (!isValidDid(did)) throw new AtRemoteRepoError('unresolvable', `Invalid DID ${did}`);
    if (!NSID_RE.test(collection)) throw new AtRemoteRepoError('invalid_response', `Invalid collection ${collection}`);
    let endpoint: string | null;
    try {
      endpoint = await this.options.resolvePdsEndpoint(did);
    } catch (error) {
      throw new AtRemoteRepoError('unresolvable', `Could not resolve the PDS of ${did}: ${errorMessage(error)}`);
    }
    if (!endpoint) throw new AtRemoteRepoError('unresolvable', `The DID document of ${did} names no PDS`);
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new AtRemoteRepoError('unresolvable', `The PDS endpoint of ${did} is not a URL`);
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new AtRemoteRepoError('unresolvable', `The PDS endpoint of ${did} is not an https origin`);
    }
    return url.origin;
  }

  private async request(url: URL): Promise<AtRemoteJsonResponse> {
    if (this.inFlight >= this.maxInFlight) {
      throw new AtRemoteRepoError('rate_limited', 'Too many remote repo requests in flight', { local: true });
    }
    if (!this.rateLimiter.tryAcquire(url.host)) {
      throw new AtRemoteRepoError('rate_limited', `Request budget for ${url.host} is spent for now`, { local: true });
    }
    this.inFlight += 1;
    try {
      return await this.fetchJson(url, { timeoutMs: this.timeoutMs, maxBytes: this.maxResponseBytes });
    } catch (error) {
      if (error instanceof AtRemoteRepoError) throw error;
      throw new AtRemoteRepoError('unavailable', `Request to ${url.host} failed: ${errorMessage(error)}`);
    } finally {
      this.inFlight -= 1;
    }
  }
}
