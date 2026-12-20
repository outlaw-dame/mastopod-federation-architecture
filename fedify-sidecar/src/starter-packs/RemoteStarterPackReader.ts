/**
 * Other people's starter packs, read from where they live and never copied into a Pod.
 *
 * Both kinds come out in one shape (RemotePack), so the app shows a Bluesky starter pack and a Mastodon collection
 * the same way:
 *
 *   ActivityPub (Mastodon 4.6 collections, FEP-7aa9): the FeaturedCollection is read from its own server through the
 *   remote fetch service (signed as the instance actor, egress policy, blocks, subject rules, rate limits). Each
 *   member counts only when their FeatureAuthorization, on the member's own server, names this collection and them:
 *   a collection cannot claim someone who never agreed. Authorizations are checked a few at a time and the answer is
 *   remembered for an hour.
 *
 *   ATProto (app.bsky.graph.starterpack): the starterpack record and its list are read from the creator's own PDS and
 *   proven against the repo's signed commit. The list's items are listed from the same PDS (listRecords; a bounded
 *   number of pages), since nothing else points at them.
 *
 * A read is remembered for a few minutes (one key per pack), so opening a pack again costs one Redis read. A pack
 * that is gone is remembered for a minute. Refusals (blocked server, policy) are not remembered.
 *
 * What this does not do: viewer blocks and mutes. Those are the viewer's, applied by the app that shows the pack.
 */

import { createHash } from 'node:crypto';
import type { RemoteFetchRequest, RemoteFetchResult } from '../remote-fetch/RemoteFetchService.js';
import type { ProvenRecord } from '../at-adapter/ingress/ProductionAtCommitVerifier.js';

export const MAX_PACK_MEMBERS = 150;
export const MAX_PACK_FEEDS = 3;
const MAX_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 3_000;
const AUTH_CONCURRENCY = 6;
const MAX_LISTITEM_PAGES = 20;
const FOUND_TTL_SECONDS = 300;
const ABSENT_TTL_SECONDS = 60;
const AUTH_TTL_SECONDS = 3_600;
const CACHE_PREFIX = 'remote-pack:v1:';

const STARTERPACK = 'app.bsky.graph.starterpack';
const LIST = 'app.bsky.graph.list';
const LISTITEM = 'app.bsky.graph.listitem';
const DID = '(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))';
const RKEY = '([A-Za-z0-9._~:-]{1,512})';
const STARTERPACK_URI = new RegExp(`^at://${DID}/${STARTERPACK.replace(/\./g, '\\.')}/${RKEY}$`);
const LIST_URI = new RegExp(`^at://${DID}/${LIST.replace(/\./g, '\\.')}/${RKEY}$`);
const FEED_URI = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))\/app\.bsky\.feed\.generator\/[A-Za-z0-9._~:-]{1,512}$/;
const MEMBER_DID = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})$/;
const CID = /^[a-z0-9]{8,128}$/;

export interface RemotePackMember {
  /** An ActivityPub actor URL or an ATProto DID. */
  id: string;
  /** When they were featured, where the origin says. */
  featuredAt?: string;
}

export interface RemotePack {
  source: 'activitypub' | 'atproto';
  /** The pack's own id: its ActivityPub id or its at:// URI. */
  uri: string;
  /** The curator: an actor URL or a DID. */
  curator: string;
  name: string;
  description?: string;
  /** A hashtag name, without #, lower case. */
  topic?: string;
  language?: string;
  sensitive?: boolean;
  /** https URLs, on the origin's own servers. */
  avatar?: string;
  banner?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Members whose place in the pack checked out, in the pack's order, at most 150. */
  members: RemotePackMember[];
  /** What the origin says the pack holds (it may say more than could be checked). */
  memberCount: number;
  /** at:// feed generator URIs, at most 3. */
  feeds: string[];
  /** False when some members could not be read or checked just now (the rest are shown). */
  complete: boolean;
}

export type RemotePackResult =
  | { state: 'found'; pack: RemotePack }
  | { state: 'absent' }
  /** The origin is blocked here, or the address is not one this reader takes: not retried. */
  | { state: 'refused'; reason: string };

/** The origin could not be read just now (network, rate limit, PDS down): try again later (503). */
export class RemotePackUnavailableError extends Error {
  public constructor(reason: string) {
    super(`the starter pack could not be read just now: ${reason}`);
    this.name = 'RemotePackUnavailableError';
  }
}

export interface RemoteStarterPackReaderCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
}

type ListPage =
  | { status: 'found'; records: Array<{ uri: string; cid: string; value: Record<string, unknown> }>; cursor?: string; pdsEndpoint: string }
  | { status: 'failed'; reason: string; pdsHost?: string };

export interface RemoteStarterPackReaderDeps {
  cache: RemoteStarterPackReaderCache;
  /** ActivityPub reads (the remote fetch service). Without it, ActivityPub packs are refused. */
  apFetch?: (request: RemoteFetchRequest) => Promise<RemoteFetchResult>;
  /** ATProto: one record from its author's PDS, proven. Without these, ATProto packs are refused. */
  fetchProvenRecord?: (did: string, collection: string, rkey: string) => Promise<ProvenRecord | { status: 'failed'; reason: string }>;
  listOriginRecords?: (did: string, collection: string, options: { cursor?: string; limit?: number }) => Promise<ListPage>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

const REFUSED_FETCH = new Set(['invalid-url', 'invalid-request', 'unsafe-target', 'domain-blocked', 'policy', 'unsupported-type', 'too-large', 'insecure-redirect', 'too-many-redirects', 'too-many-authors']);

export class RemoteStarterPackReader {
  public constructor(private readonly deps: RemoteStarterPackReaderDeps) {}

  public async read(rawUri: string): Promise<RemotePackResult> {
    const uri = typeof rawUri === 'string' ? rawUri.trim() : '';
    const at = STARTERPACK_URI.exec(uri);
    const kind = at ? 'atproto' : isHttpsUrl(uri) ? 'activitypub' : null;
    if (!kind) return { state: 'refused', reason: 'not an at:// starter pack or an https collection address' };

    const key = `${CACHE_PREFIX}${sha256(uri)}`;
    const cached = await this.deps.cache.get(key).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached) as RemotePackResult;
      } catch {
        // unreadable: read again
      }
    }

    const result = at ? await this.readAtproto(at[1]!, at[2]!) : await this.readActivityPub(uri);
    if (result.state !== 'refused') {
      const ttl = result.state === 'found' ? FOUND_TTL_SECONDS : ABSENT_TTL_SECONDS;
      await this.deps.cache.set(key, JSON.stringify(result), 'EX', ttl).catch(() => undefined);
    }
    return result;
  }

  // ---- ATProto --------------------------------------------------------------

  private async readAtproto(did: string, rkey: string): Promise<RemotePackResult> {
    const { fetchProvenRecord, listOriginRecords } = this.deps;
    if (!fetchProvenRecord || !listOriginRecords) return { state: 'refused', reason: 'ATProto reads are not available here' };

    const packRecord = await this.proven(did, STARTERPACK, rkey);
    if (packRecord === 'blocked') return { state: 'refused', reason: 'this server is blocked here' };
    if (!packRecord) return { state: 'absent' };
    const listMatch = LIST_URI.exec(typeof packRecord['list'] === 'string' ? packRecord['list'] : '');
    // A starter pack's list lives in its creator's own repo.
    if (!listMatch || listMatch[1] !== did) return { state: 'absent' };
    const listUri = `at://${did}/${LIST}/${listMatch[2]}`;
    const listRecord = await this.proven(did, LIST, listMatch[2]!);
    if (listRecord === 'blocked') return { state: 'refused', reason: 'this server is blocked here' };
    if (!listRecord) return { state: 'absent' };

    const members: RemotePackMember[] = [];
    const seen = new Set<string>();
    let complete = true;
    let cursor: string | undefined;
    let pdsEndpoint: string | null = null;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_LISTITEM_PAGES) {
        complete = false;
        break;
      }
      const result = await listOriginRecords(did, LISTITEM, { limit: 100, ...(cursor ? { cursor } : {}) });
      if (result.status === 'failed') {
        if (result.reason === 'PDS host blocked') return { state: 'refused', reason: 'this server is blocked here' };
        if (page === 0) throw new RemotePackUnavailableError(result.reason);
        complete = false;
        break;
      }
      pdsEndpoint = result.pdsEndpoint;
      for (const record of result.records) {
        if (record.value['list'] !== listUri) continue;
        const subject = record.value['subject'];
        if (typeof subject !== 'string' || !MEMBER_DID.test(subject) || seen.has(subject)) continue;
        seen.add(subject);
        if (members.length >= MAX_PACK_MEMBERS) {
          complete = false;
          continue;
        }
        const createdAt = isoOrNull(record.value['createdAt']);
        members.push({ id: subject, ...(createdAt ? { featuredAt: createdAt } : {}) });
      }
      if (!result.cursor || result.records.length === 0) break;
      cursor = result.cursor;
    }

    const feeds = (Array.isArray(packRecord['feeds']) ? packRecord['feeds'] : [])
      .map((feed) => (feed && typeof feed === 'object' ? (feed as Record<string, unknown>)['uri'] : null))
      .filter((feedUri): feedUri is string => typeof feedUri === 'string' && FEED_URI.test(feedUri));
    const avatar = pdsEndpoint ? blobUrl(pdsEndpoint, did, listRecord['avatar']) : null;
    const description = cleanText(packRecord['description'], MAX_DESCRIPTION_CHARS);
    const createdAt = isoOrNull(packRecord['createdAt']);
    const updatedAt = isoOrNull(packRecord['updatedAt']);
    const name = cleanText(packRecord['name'], MAX_NAME_CHARS) ?? cleanText(listRecord['name'], MAX_NAME_CHARS);
    if (!name) return { state: 'absent' };

    return {
      state: 'found',
      pack: {
        source: 'atproto',
        uri: `at://${did}/${STARTERPACK}/${rkey}`,
        curator: did,
        name,
        ...(description ? { description } : {}),
        ...(avatar ? { avatar } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        members,
        memberCount: seen.size,
        feeds: [...new Set(feeds)].slice(0, MAX_PACK_FEEDS),
        complete,
      },
    };
  }

  /**
   * A record's value from its author's PDS, proven; null when it is not there, 'blocked' when that PDS is blocked
   * here. Throws when it cannot be read now.
   */
  private async proven(did: string, collection: string, rkey: string): Promise<Record<string, unknown> | 'blocked' | null> {
    const result = await this.deps.fetchProvenRecord!(did, collection, rkey);
    if (result.status === 'found') return result.record;
    if (result.status === 'absent') return null;
    if (result.reason === 'PDS host blocked') return 'blocked';
    if (result.reason === 'invalid DID') return null;
    throw new RemotePackUnavailableError(result.reason);
  }

  // ---- ActivityPub ----------------------------------------------------------

  private async readActivityPub(uri: string): Promise<RemotePackResult> {
    if (!this.deps.apFetch) return { state: 'refused', reason: 'ActivityPub reads are not available here' };
    const fetched = await this.apGet(uri);
    if (fetched.state !== 'found') return fetched;
    const collection = fetched.body;
    const id = typeof collection['id'] === 'string' ? collection['id'] : null;
    if (!id || !isHttpsUrl(id) || !hasType(collection, 'FeaturedCollection')) return { state: 'absent' };
    const curator = idOf(collection['attributedTo']);
    // The collection is its curator's: both on one server.
    if (!curator || !sameOrigin(curator, id)) return { state: 'absent' };

    let items = arrayOf(collection['orderedItems'] ?? collection['items']);
    let complete = true;
    if (items.length === 0 && collection['first'] !== undefined) {
      const first = collection['first'];
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        items = arrayOf((first as Record<string, unknown>)['orderedItems'] ?? (first as Record<string, unknown>)['items']);
      } else if (typeof first === 'string' && sameOrigin(first, id)) {
        const page = await this.apGet(first);
        if (page.state === 'found') items = arrayOf(page.body['orderedItems'] ?? page.body['items']);
        else complete = false;
      }
    }
    const totalItems = typeof collection['totalItems'] === 'number' && Number.isInteger(collection['totalItems']) && collection['totalItems'] >= 0
      ? collection['totalItems']
      : items.length;
    if (items.length > MAX_PACK_MEMBERS) {
      items = items.slice(0, MAX_PACK_MEMBERS);
      complete = false;
    }

    const candidates: Array<{ member: string; authorization: string; featuredAt?: string }> = [];
    const seen = new Set<string>();
    for (const raw of items) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        complete = false; // an item given by address only: not followed (one fetch each)
        continue;
      }
      const item = raw as Record<string, unknown>;
      const member = idOf(item['featuredObject']);
      const authorization = idOf(item['featureAuthorization']);
      if (!member || !authorization || !isHttpsUrl(member) || seen.has(member)) continue;
      // Consent is given by the member's own server, never by the collection's.
      if (!sameOrigin(member, authorization)) continue;
      seen.add(member);
      const featuredAt = isoOrNull(item['published']);
      candidates.push({ member, authorization, ...(featuredAt ? { featuredAt } : {}) });
    }

    const verdicts = await mapLimit(candidates, AUTH_CONCURRENCY, (candidate) => this.authorized(id, candidate.member, candidate.authorization));
    const members: RemotePackMember[] = [];
    candidates.forEach((candidate, index) => {
      const verdict = verdicts[index];
      if (verdict === 'ok') members.push({ id: candidate.member, ...(candidate.featuredAt ? { featuredAt: candidate.featuredAt } : {}) });
      else if (verdict === 'unknown') complete = false;
    });

    const name = cleanText(collection['name'], MAX_NAME_CHARS);
    if (!name) return { state: 'absent' };
    const description = cleanText(collection['summary'] ?? firstMapValue(collection['summaryMap']), MAX_DESCRIPTION_CHARS);
    const topic = topicOf(collection['topic']);
    const avatar = imageUrl(collection['icon'], id);
    const banner = imageUrl(collection['image'], id);
    const language = typeof collection['language'] === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(collection['language'])
      ? collection['language']
      : firstMapKey(collection['summaryMap']);
    const createdAt = isoOrNull(collection['published']);
    const updatedAt = isoOrNull(collection['updated']);
    const feeds = arrayOf(collection['feeds']).map(idOf).filter((feed): feed is string => !!feed && FEED_URI.test(feed));

    return {
      state: 'found',
      pack: {
        source: 'activitypub',
        uri: id,
        curator,
        name,
        ...(description ? { description } : {}),
        ...(topic ? { topic } : {}),
        ...(language ? { language } : {}),
        ...(collection['sensitive'] === true ? { sensitive: true } : {}),
        ...(avatar ? { avatar } : {}),
        ...(banner ? { banner } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(updatedAt ? { updatedAt } : {}),
        members,
        memberCount: Math.max(totalItems, members.length),
        feeds: [...new Set(feeds)].slice(0, MAX_PACK_FEEDS),
        complete,
      },
    };
  }

  private async apGet(url: string): Promise<{ state: 'found'; body: Record<string, unknown> } | { state: 'absent' } | { state: 'refused'; reason: string }> {
    const result = await this.deps.apFetch!({ url, accept: 'application/activity+json' });
    if (!result.ok) {
      if (result.status === 404 || result.status === 410) return { state: 'absent' };
      if (REFUSED_FETCH.has(result.reason)) return { state: 'refused', reason: result.reason };
      if (result.reason === 'remote-status' && result.status >= 400 && result.status < 500 && result.status !== 429) return { state: 'absent' };
      throw new RemotePackUnavailableError(result.reason);
    }
    const body = result.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { state: 'absent' };
    return { state: 'found', body: body as Record<string, unknown> };
  }

  /** 'ok' when the member's own server holds their consent to this collection; 'no' when it does not; 'unknown'. */
  private async authorized(collectionId: string, member: string, authorizationUri: string): Promise<'ok' | 'no' | 'unknown'> {
    const key = `${CACHE_PREFIX}auth:${sha256(`${collectionId}\n${member}\n${authorizationUri}`)}`;
    const cached = await this.deps.cache.get(key).catch(() => null);
    if (cached === 'ok' || cached === 'no') return cached;
    let verdict: 'ok' | 'no';
    try {
      const fetched = await this.apGet(authorizationUri);
      if (fetched.state !== 'found') {
        verdict = 'no';
      } else {
        const body = fetched.body;
        const target = idOf(body['interactionTarget']) ?? idOf(body['attributedTo']);
        verdict = hasType(body, 'FeatureAuthorization')
          && idOf(body['id']) === authorizationUri
          && idOf(body['interactingObject']) === collectionId
          && target === member
          ? 'ok'
          : 'no';
      }
    } catch (error) {
      if (!(error instanceof RemotePackUnavailableError)) throw error;
      return 'unknown';
    }
    await this.deps.cache.set(key, verdict, 'EX', AUTH_TTL_SECONDS).catch(() => undefined);
    return verdict;
  }
}

// ---------------------------------------------------------------------------

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2_048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const id = (value as Record<string, unknown>)['id'];
    return typeof id === 'string' ? id : null;
  }
  return null;
}

function arrayOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function hasType(object: Record<string, unknown>, type: string): boolean {
  const types = arrayOf(object['type']);
  return types.some((entry) => entry === type || (typeof entry === 'string' && entry.endsWith(`#${type}`)));
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Plain text: markup taken out, spaces collapsed, cut to a length. */
function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value
    .slice(0, max * 4)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text ? [...text].slice(0, max).join('') : undefined;
}

function firstMapValue(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return Object.values(value as Record<string, unknown>)[0];
}

function firstMapKey(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const key = Object.keys(value as Record<string, unknown>)[0];
  return key && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(key) ? key : undefined;
}

function topicOf(value: unknown): string | undefined {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)['name'] : value;
  if (typeof raw !== 'string') return undefined;
  const tag = raw.replace(/^#/, '').trim().toLowerCase();
  return /^[\p{L}\p{N}_]{1,100}$/u.test(tag) ? tag : undefined;
}

/** An image's URL, only https and only on the collection's own server (no address elsewhere is passed on). */
function imageUrl(value: unknown, collectionId: string): string | undefined {
  for (const entry of arrayOf(value)) {
    const url = typeof entry === 'string'
      ? entry
      : entry && typeof entry === 'object'
        ? (entry as Record<string, unknown>)['url'] ?? (entry as Record<string, unknown>)['href']
        : null;
    const href = idOf(url) ?? (typeof url === 'string' ? url : null);
    if (isHttpsUrl(href) && sameOrigin(href, collectionId)) return href;
  }
  return undefined;
}

/** A list's avatar blob, served by the creator's own PDS. */
function blobUrl(pdsEndpoint: string, did: string, blob: unknown): string | null {
  if (!blob || typeof blob !== 'object') return null;
  const ref = (blob as Record<string, unknown>)['ref'];
  const link = ref && typeof ref === 'object' ? (ref as Record<string, unknown>)['$link'] : null;
  if (typeof link !== 'string' || !CID.test(link) || !isHttpsUrl(pdsEndpoint)) return null;
  const url = new URL('/xrpc/com.atproto.sync.getBlob', pdsEndpoint);
  url.searchParams.set('did', did);
  url.searchParams.set('cid', link);
  return url.toString();
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}
