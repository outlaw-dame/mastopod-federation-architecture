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
 *   remembered for an hour. A pack on Fedidevs has no authorizations: each member is looked at on their own server
 *   instead (ListedMembers), for as long as LISTED_MS; who wasn't reached by then is there the next time.
 *
 *   ATProto (app.bsky.graph.starterpack): the starterpack record and its list are read from the creator's own PDS and
 *   proven against the repo's signed commit. The list's items are listed from the same PDS (listRecords; a bounded
 *   number of pages), since nothing else points at them. Members the public AppView leaves out of the list asked not
 *   to be shown in it (app.bsky.graph.referencelistoptout) or are gone, so they are left out here too.
 *
 * A pack may be asked for by its web page (bsky.app/starter-pack/…, the short link Bluesky's share button gives, a Mastodon, Pixelfed or Loops page): the answer
 * names the pack's own address, read again from there, so a page can't speak for a pack on another server.
 *
 * Someone's bridged copy (Bridgy Fed) is shown as the person's own account, on whichever network that is, once.
 *
 * A read is remembered for a few minutes (one key per pack), so opening a pack again costs one Redis read. A pack
 * that is gone is remembered for a minute. Refusals (blocked server, policy) are not remembered.
 *
 * What this does not do: viewer blocks and mutes. Those are the viewer's, applied by the app that shows the pack.
 */

import { createHash } from 'node:crypto';
import type { RemoteFetchRequest, RemoteFetchResult } from '../remote-fetch/RemoteFetchService.js';
import { didOfBridgedActor } from '../discovery/CrossNetwork.js';
import { asCollection, isFedidevsPack } from '../discovery/FedidevsPack.js';
import type { ProvenRecord } from '../at-adapter/ingress/ProductionAtCommitVerifier.js';

export const MAX_PACK_MEMBERS = 150;
export const MAX_PACK_FEEDS = 3;
const MAX_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 3_000;
const AUTH_CONCURRENCY = 6;
const MAX_COLLECTION_PAGES = 10;
const MAX_LISTITEM_PAGES = 20;
const FOUND_TTL_SECONDS = 300;
const ABSENT_TTL_SECONDS = 60;
const AUTH_TTL_SECONDS = 3_600;
const LISTED_MS = 8_000;
const CACHE_PREFIX = 'remote-pack:v3:';
const APPVIEW_LIST_PAGES = 5;
const LEFT_TTL_SECONDS = 24 * 60 * 60;

const STARTERPACK = 'app.bsky.graph.starterpack';
const LIST = 'app.bsky.graph.list';
const LISTITEM = 'app.bsky.graph.listitem';
const DID = '(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))';
const RKEY = '([A-Za-z0-9._~:-]{1,512})';
const STARTERPACK_URI = new RegExp(`^at://${DID}/${STARTERPACK.replace(/\./g, '\\.')}/${RKEY}$`);
const LIST_URI = new RegExp(`^at://${DID}/${LIST.replace(/\./g, '\\.')}/${RKEY}$`);
const FEED_URI = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253}))\/app\.bsky\.feed\.generator\/[A-Za-z0-9._~:-]{1,512}$/;
const BLUESKY_PAGE = /^\/(?:starter-pack|start)\/([^/]{1,300})\/([A-Za-z0-9._~:-]{1,512})\/?$/;
/** What a short link's code looks like: go.bsky.app/<code>, which bsky.app shows as /starter-pack-short/<code>. */
const SHORT_CODE = /^[A-Za-z0-9]{1,64}$/;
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
  /** https URLs. */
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
  /** Sets, for who left a list: each account is added and taken out on its own, so two at once both count. */
  sadd(key: string, member: string): Promise<unknown>;
  srem(key: string, member: string): Promise<unknown>;
  smembers(key: string): Promise<string[]>;
  expire(key: string, seconds: number): Promise<unknown>;
}

interface CachedRead {
  result: RemotePackResult;
  /** An ATProto pack's PDS host, checked against blocks on every answer. */
  pdsHost?: string;
}

type ListPage =
  | { status: 'found'; records: Array<{ uri: string; cid: string; value: Record<string, unknown> }>; cursor?: string; pdsEndpoint: string }
  | { status: 'failed'; reason: string; pdsHost?: string };

/** The moderation in force now: applied to every answer, a remembered one included. */
export interface RemotePackScreen {
  isDomainBlocked(host: string): Promise<boolean>;
  /** Subject rules (blocks and suspensions): true when the account or object is refused. */
  isSubjectRefused?(input: { url: string; actorUri: string; originHost: string }): Promise<boolean>;
}

export interface RemoteStarterPackReaderDeps {
  cache: RemoteStarterPackReaderCache;
  screen?: RemotePackScreen;
  /** ActivityPub reads (the remote fetch service). Without it, ActivityPub packs are refused. */
  apFetch?: (request: RemoteFetchRequest) => Promise<RemoteFetchResult>;
  /** ATProto: one record from its author's PDS, proven. Without these, ATProto packs are refused. */
  fetchProvenRecord?: (did: string, collection: string, rkey: string) => Promise<ProvenRecord | { status: 'failed'; reason: string }>;
  listOriginRecords?: (did: string, collection: string, options: { cursor?: string; limit?: number }) => Promise<ListPage>;
  /** The DID a handle belongs to, for packs named by their page on bsky.app. */
  resolveHandle?: (handle: string) => Promise<string | null>;
  /** Where a Bluesky short link leads (blueskyShortLink); null when there is no such link. Throws when it cannot be asked now. */
  shortLink?: (code: string) => Promise<string | null>;
  /** The public AppView, which leaves out members who asked not to be shown in the list. */
  appView?: (method: string, params: Record<string, string | string[]>) => Promise<unknown>;
  /** Which accounts are bridged copies, with the person's own account (OriginalAccounts). */
  originals?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** Whether someone a Fedidevs pack names may be shown in it. Without it, those packs are refused. */
  listedMember?: (uri: string) => Promise<'ok' | 'no' | 'unknown'>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

const leftKey = (listUri: string) => `${CACHE_PREFIX}left:${sha256(listUri)}`;

/**
 * An account here left a Bluesky list, or came back: the AppView takes a while to know, so it is kept for a day, and
 * the kept answers for the pack are dropped.
 */
export async function noteListLeft(cache: RemoteStarterPackReaderCache, pack: { uri: string; listUri: string }, did: string, left: boolean): Promise<void> {
  const key = leftKey(pack.listUri);
  if (left) {
    await cache.sadd(key, did);
    await cache.expire(key, LEFT_TTL_SECONDS);
  } else {
    await cache.srem(key, did);
  }
  await cache.set(`${CACHE_PREFIX}${sha256(pack.uri)}`, '', 'EX', 1);
}

async function readLeft(cache: RemoteStarterPackReaderCache, listUri: string): Promise<Set<string>> {
  return new Set(await cache.smembers(leftKey(listUri)).catch(() => []));
}

const REFUSED_FETCH = new Set(['invalid-url', 'invalid-request', 'unsafe-target', 'domain-blocked', 'policy', 'unsupported-type', 'too-large', 'insecure-redirect', 'too-many-redirects', 'too-many-authors']);

/** The code of a Bluesky short link, or null when the address is none. */
function shortCodeOf(url: URL): string | null {
  if (url.protocol !== 'https:') return null;
  const path = url.pathname.replace(/\/$/, '');
  const code = url.hostname === 'go.bsky.app' ? path.slice(1)
    : url.hostname === 'bsky.app' && path.startsWith('/starter-pack-short/') ? path.slice('/starter-pack-short/'.length)
      : '';
  return SHORT_CODE.test(code) ? code : null;
}

/** Asks Bluesky's link service where a short link leads, as its own app does. Only the code is sent. */
export function blueskyShortLink(userAgent: string, fetchImpl: typeof fetch = fetch): (code: string) => Promise<string | null> {
  return async (code) => {
    const response = await fetchImpl(`https://go.bsky.app/${code}`, {
      headers: { accept: 'application/json', 'user-agent': userAgent },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`go.bsky.app answered ${response.status}`);
    const body = await response.json() as { url?: unknown } | null;
    return typeof body?.url === 'string' && body.url.length <= 2_048 ? body.url : null;
  };
}

export class RemoteStarterPackReader {
  public constructor(private readonly deps: RemoteStarterPackReaderDeps) {}

  public async read(rawUri: string): Promise<RemotePackResult> {
    const asked = typeof rawUri === 'string' ? rawUri.trim() : '';
    const uri = await this.packOfPage(asked);
    if (!uri) return { state: 'absent' };
    const at = STARTERPACK_URI.exec(uri);
    const kind = at ? 'atproto' : isHttpsUrl(uri) ? 'activitypub' : null;
    if (!kind) return { state: 'refused', reason: 'not an at:// starter pack or an https collection address' };

    const key = `${CACHE_PREFIX}${sha256(uri)}`;
    const cached = await this.deps.cache.get(key).catch(() => null);
    if (cached) {
      try {
        const entry = JSON.parse(cached) as CachedRead;
        if (entry && entry.result) return await this.screened(entry.result, entry.pdsHost ?? null);
      } catch {
        // unreadable: read again
      }
    }

    const read = at ? await this.readAtproto(at[1]!, at[2]!) : await this.readActivityPub(uri);
    const result = await this.withOriginals('result' in read ? read.result : read);
    const pdsHost = 'result' in read ? read.pdsHost : null;
    if (result.state !== 'refused') {
      const ttl = result.state === 'found' ? FOUND_TTL_SECONDS : ABSENT_TTL_SECONDS;
      const entry: CachedRead = { result, ...(pdsHost ? { pdsHost } : {}) };
      await this.deps.cache.set(key, JSON.stringify(entry), 'EX', ttl).catch(() => undefined);
    }
    return this.screened(result, pdsHost);
  }

  /** The pack with each bridged copy replaced by the person's own account, and nobody in it twice. */
  private async withOriginals(result: RemotePackResult): Promise<RemotePackResult> {
    if (result.state !== 'found' || !this.deps.originals) return result;
    const { pack } = result;
    const originals = await this.deps.originals(pack.members.map((member) => member.id));
    if (!originals.size) return result;
    const seen = new Set<string>();
    const members = pack.members
      .map((member) => ({ ...member, id: originals.get(member.id) ?? member.id }))
      .filter((member) => !seen.has(member.id) && !!seen.add(member.id));
    return { state: 'found', pack: { ...pack, members, memberCount: pack.memberCount - (pack.members.length - members.length) } };
  }

  /**
   * The at:// address behind a starter pack's page or short link; any other address as it is. Null: nobody has that
   * handle, or the link leads to no pack.
   */
  private async packOfPage(address: string): Promise<string | null> {
    if (!URL.canParse(address)) return address;
    let url = new URL(address);
    const code = shortCodeOf(url);
    if (code) {
      if (!this.deps.shortLink) throw new RemotePackUnavailableError('short links cannot be looked up here');
      const target = await this.deps.shortLink(code).catch((error: unknown) => {
        throw new RemotePackUnavailableError(error instanceof Error ? error.message : String(error));
      });
      if (!target || !URL.canParse(target)) return null;
      url = new URL(target);
      if (url.hostname !== 'bsky.app' || !BLUESKY_PAGE.test(url.pathname)) return null;
    }
    const page = url.protocol === 'https:' && url.hostname === 'bsky.app' ? BLUESKY_PAGE.exec(url.pathname) : null;
    if (!page) return address;
    let actor: string;
    try {
      actor = decodeURIComponent(page[1]!);
    } catch {
      return null;
    }
    if (!actor.startsWith('did:')) {
      if (!this.deps.resolveHandle) throw new RemotePackUnavailableError('handles cannot be looked up here');
      const did = await this.deps.resolveHandle(actor.toLowerCase());
      if (!did) return null;
      actor = did;
    }
    return `at://${actor}/${STARTERPACK}/${page[2]!}`;
  }

  /**
   * The DIDs the AppView shows in a list, or null when it can't say (it is down, or doesn't have the list yet).
   */
  private async shownInList(listUri: string): Promise<Set<string> | null> {
    if (!this.deps.appView) return null;
    const shown = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < APPVIEW_LIST_PAGES; page += 1) {
        const body = await this.deps.appView('app.bsky.graph.getList', { list: listUri, limit: '100', ...(cursor ? { cursor } : {}) }) as {
          list?: { uri?: unknown }; items?: Array<{ subject?: { did?: unknown } }>; cursor?: unknown;
        } | null;
        if (body?.list?.uri !== listUri || !Array.isArray(body.items)) return null;
        for (const item of body.items) if (typeof item?.subject?.did === 'string') shown.add(item.subject.did);
        if (typeof body.cursor !== 'string' || !body.cursor) return shown;
        cursor = body.cursor;
      }
      return null;
    } catch (error) {
      this.deps.logger?.warn('A starter pack\'s list could not be read from the AppView', { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  /**
   * Blocks and subject rules as they stand now, so a block made after a pack was read takes effect at once: a pack
   * whose server or curator is refused is refused, and members who are refused are left out.
   */
  private async screened(result: RemotePackResult, pdsHost: string | null): Promise<RemotePackResult> {
    const screen = this.deps.screen;
    if (!screen || result.state !== 'found') return result;
    const pack = result.pack;
    if (pack.source === 'atproto') {
      if (pdsHost && (await screen.isDomainBlocked(pdsHost))) return { state: 'refused', reason: 'this server is blocked here' };
    } else if (await this.refusedActor(pack.uri, pack.curator)) return { state: 'refused', reason: 'policy' };
    const verdicts = await mapLimit(pack.members, AUTH_CONCURRENCY, async (member) => !MEMBER_DID.test(member.id) && this.refusedActor(member.id, member.id));
    const members = pack.members.filter((_, index) => !verdicts[index]);
    return members.length === pack.members.length ? result : { state: 'found', pack: { ...pack, members } };
  }

  private async refusedActor(url: string, actorUri: string): Promise<boolean> {
    const screen = this.deps.screen!;
    let originHost: string;
    try {
      originHost = new URL(url).hostname.toLowerCase();
    } catch {
      return true;
    }
    if (await screen.isDomainBlocked(originHost)) return true;
    const actorHost = new URL(actorUri).hostname.toLowerCase();
    if (actorHost !== originHost && (await screen.isDomainBlocked(actorHost))) return true;
    return screen.isSubjectRefused ? screen.isSubjectRefused({ url, actorUri, originHost }) : false;
  }

  // ---- ATProto --------------------------------------------------------------

  private async readAtproto(did: string, rkey: string): Promise<RemotePackResult | { result: RemotePackResult; pdsHost: string | null }> {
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

    let members: RemotePackMember[] = [];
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
        const createdAt = isoOrNull(record.value['createdAt']);
        members.push({ id: subject, ...(createdAt ? { featuredAt: createdAt } : {}) });
      }
      if (!result.cursor || result.records.length === 0) break;
      cursor = result.cursor;
    }

    const [shown, left] = await Promise.all([this.shownInList(listUri), readLeft(this.deps.cache, listUri)]);
    if (this.deps.appView && !shown) complete = false;
    // The curator always counts: they made the pack, and the AppView can lag behind a list just made.
    const stays = (id: string) => !left.has(id) && (!shown || id === did || shown.has(id));
    // Cut to size only now, so that people who left don't take the places of those after them.
    members = members.filter((member) => stays(member.id));
    const memberCount = members.length;
    if (memberCount > MAX_PACK_MEMBERS) {
      members = members.slice(0, MAX_PACK_MEMBERS);
      complete = false;
    }

    const feeds = (Array.isArray(packRecord['feeds']) ? packRecord['feeds'] : [])
      .map((feed) => (feed && typeof feed === 'object' ? (feed as Record<string, unknown>)['uri'] : null))
      .filter((feedUri): feedUri is string => typeof feedUri === 'string' && FEED_URI.test(feedUri));
    const avatar = pdsEndpoint ? blobUrl(pdsEndpoint, did, listRecord['avatar']) : null;
    const description = plainText(packRecord['description'], MAX_DESCRIPTION_CHARS);
    const createdAt = isoOrNull(packRecord['createdAt']);
    const updatedAt = isoOrNull(packRecord['updatedAt']);
    const name = plainText(packRecord['name'], MAX_NAME_CHARS) ?? plainText(listRecord['name'], MAX_NAME_CHARS);
    if (!name) return { state: 'absent' };

    const result: RemotePackResult = {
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
        memberCount,
        feeds: [...new Set(feeds)].slice(0, MAX_PACK_FEEDS),
        complete,
      },
    };
    return { result, pdsHost: pdsEndpoint ? new URL(pdsEndpoint).hostname.toLowerCase() : null };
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
    let fetched = await this.apGet(uri);
    if (fetched.state !== 'found') return fetched;
    const named = fetched.body['id'];
    if (isHttpsUrl(named) && named !== uri) {
      // Asked for by its page, or another address: only what its own address answers counts.
      fetched = await this.apGet(named);
      if (fetched.state !== 'found') return fetched;
      if (fetched.body['id'] !== named) return { state: 'absent' };
    }
    const collection = asCollection(fetched.body) as Record<string, unknown>;
    const id = typeof collection['id'] === 'string' ? collection['id'] : null;
    if (!id || !isHttpsUrl(id) || !hasType(collection, 'FeaturedCollection')) return { state: 'absent' };
    const curator = idOf(collection['attributedTo']);
    const listed = isFedidevsPack(id);
    if (listed && !this.deps.listedMember) return { state: 'refused', reason: 'Fedidevs packs are not read here' };
    // The collection is its curator's: both on one server.
    if (!curator || (!listed && !sameOrigin(curator, id))) return { state: 'absent' };

    let items = arrayOf(collection['orderedItems'] ?? collection['items']);
    let complete = true;
    if (items.length === 0 && collection['first'] !== undefined) {
      // A paged collection: its pages are followed (on the collection's own server) up to the member bound.
      let page: unknown = collection['first'];
      for (let pages = 0; page !== undefined && page !== null && items.length < MAX_PACK_MEMBERS; pages += 1) {
        if (pages >= MAX_COLLECTION_PAGES) {
          complete = false;
          break;
        }
        let body: Record<string, unknown> | null = null;
        // An embedded page carries its items; a page given only as a reference ({id, type}) is read from its address.
        const embedded = page && typeof page === 'object' && !Array.isArray(page)
          && ('orderedItems' in page || 'items' in page) ? page as Record<string, unknown> : null;
        const address = embedded ? null : idOf(page);
        if (embedded) {
          body = embedded;
        } else if (address && sameOrigin(address, id)) {
          const fetched = await this.apGet(address);
          if (fetched.state !== 'found') {
            complete = false;
            break;
          }
          body = fetched.body;
        } else {
          complete = false; // a page on another server is not followed
          break;
        }
        items.push(...arrayOf(body['orderedItems'] ?? body['items']));
        page = body['next'];
      }
      if (items.length >= MAX_PACK_MEMBERS && page !== undefined && page !== null) complete = false;
    }
    const totalItems = typeof collection['totalItems'] === 'number' && Number.isInteger(collection['totalItems']) && collection['totalItems'] >= 0
      ? collection['totalItems']
      : items.length;
    if (items.length > MAX_PACK_MEMBERS) {
      items = items.slice(0, MAX_PACK_MEMBERS);
      complete = false;
    }
    // The server says it holds more than could be read.
    if (totalItems > items.length) complete = false;

    // Without an authorization: an ATProto account, which has no way to give one (as in any Bluesky starter pack).
    const candidates: Array<{ member: string; named: string; authorization: string | null; featuredAt?: string }> = [];
    const seen = new Set<string>();
    // Items given by address only are read from the collection's own server.
    const readItems = await mapLimit(items, AUTH_CONCURRENCY, async (raw): Promise<Record<string, unknown> | null> => {
      if (listed) return isHttpsUrl(raw) ? { featuredObject: raw } : null;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
      if (!isHttpsUrl(raw) || !sameOrigin(raw, id)) return null;
      try {
        const read = await this.apGet(raw);
        return read.state === 'found' && hasType(read.body, 'FeaturedItem') && read.body['id'] === raw ? read.body : null;
      } catch (error) {
        if (error instanceof RemotePackUnavailableError) return null;
        throw error;
      }
    });
    for (const item of readItems) {
      if (!item) {
        complete = false;
        continue;
      }
      const named = idOf(item['featuredObject']);
      const bridged = named ? didOfBridgedActor(named) : null;
      const member = bridged ?? named;
      const authorization = idOf(item['featureAuthorization']);
      if (!named || !member || seen.has(member)) continue;
      const onAtproto = MEMBER_DID.test(member);
      // Consent is given by the member's own server, never by the collection's.
      if (!onAtproto && !listed && (!authorization || !isHttpsUrl(member) || !sameOrigin(member, authorization))) continue;
      seen.add(member);
      const featuredAt = isoOrNull(item['published']);
      candidates.push({ member, named, authorization: onAtproto ? null : authorization, ...(featuredAt ? { featuredAt } : {}) });
    }

    const until = Date.now() + LISTED_MS;
    const verdicts = await mapLimit(candidates, AUTH_CONCURRENCY, async (candidate) =>
      // As the pack names them: a bridged account is checked at the bridge, like when the pack was found.
      listed ? (Date.now() < until ? this.deps.listedMember!(candidate.named) : 'unknown')
        : candidate.authorization ? this.authorized(id, candidate.member, candidate.authorization) : 'ok');
    const members: RemotePackMember[] = [];
    // People whose own server doesn't confirm them aren't in the pack, whatever its server counts.
    let unconfirmed = readItems.filter((item) => item && idOf(item['featuredObject'])).length - candidates.length;
    candidates.forEach((candidate, index) => {
      const verdict = verdicts[index];
      if (verdict === 'ok') members.push({ id: candidate.member, ...(candidate.featuredAt ? { featuredAt: candidate.featuredAt } : {}) });
      else if (verdict === 'unknown') complete = false;
      else unconfirmed += 1;
    });

    // A collection's name is plain text; its summary may be HTML (Mastodon renders summaries as HTML).
    const name = plainText(collection['name'], MAX_NAME_CHARS);
    if (!name) return { state: 'absent' };
    const description = cleanText(collection['summary'] ?? firstMapValue(collection['summaryMap']), MAX_DESCRIPTION_CHARS);
    const topic = topicOf(collection['topic']);
    const avatar = imageUrl(collection['icon']);
    const banner = imageUrl(collection['image']);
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
        memberCount: Math.max(totalItems - unconfirmed, members.length),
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
      // Refused by a block or subject rule here: left out now, but not remembered as missing consent, so lifting the
      // block brings the member back with the next read of the pack.
      if (fetched.state === 'refused') return 'no';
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

/** Text that is already plain (ATProto fields, names): kept as written, trimmed and cut to a length. */
function plainText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.slice(0, max * 4).trim();
  return text ? [...text].slice(0, max).join('') : undefined;
}

/** HTML made plain: markup taken out, spaces collapsed, cut to a length. */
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

/** An image's URL, https only. Servers often keep their pictures on another host (Loops and Pixelfed do), as with avatars. */
function imageUrl(value: unknown): string | undefined {
  for (const entry of arrayOf(value)) {
    const url = typeof entry === 'string'
      ? entry
      : entry && typeof entry === 'object'
        ? (entry as Record<string, unknown>)['url'] ?? (entry as Record<string, unknown>)['href']
        : null;
    // url may be a string, a Link ({href}) or a list of either (FEP-7aa9 shows {type: Image, url: {type: Link, href}}).
    const href = linkHref(url);
    if (isHttpsUrl(href)) return href;
  }
  return undefined;
}

function linkHref(value: unknown): string | null {
  for (const entry of arrayOf(value)) {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const link = entry as Record<string, unknown>;
      const href = typeof link['href'] === 'string' ? link['href'] : typeof link['id'] === 'string' ? link['id'] : null;
      if (href) return href;
    }
  }
  return null;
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
