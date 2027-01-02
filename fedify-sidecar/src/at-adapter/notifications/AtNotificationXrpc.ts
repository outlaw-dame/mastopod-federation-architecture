/**
 * The Bluesky app's notifications from the account's own Pod, so it shows the same list as Paper and every other
 * app, with the same mutes, blocks and read marker:
 *
 *   GET  /xrpc/app.bsky.notification.getGroupedNotifications?feed=&limit=&cursor=   (the app's Notifications screen)
 *   GET  /xrpc/app.bsky.notification.listNotifications?limit=&cursor=&reasons=       (its unread badge, older apps)
 *   GET  /xrpc/app.bsky.notification.getUnreadCount
 *   POST /xrpc/app.bsky.notification.updateSeen   { seenAt }
 *
 * The Pod gives the rows a Bluesky app can show (someone with a Bluesky identity, and the at:// record behind the
 * notification). This server fills in what the lexicon asks for:
 *   - the author's profile, from the AppView as the account (app.bsky.actor.getProfiles, so "Follow back" is right);
 *   - for a mention, reply, quote or subscribed post: the post itself, from the AppView (app.bsky.feed.getPosts);
 *   - for a like, repost or follow: the record from its author's own PDS (com.atproto.repo.getRecord), kept a while.
 * A row whose author or record can't be found is left out of the page; the cursor still moves past it.
 *
 * Push stays Bluesky's: only Bluesky can push to its own app, so app.bsky.notification.registerPush goes on to the
 * AppView. When the Pod has no list (its notifications are off, or it isn't reachable as configured), these
 * go on to the AppView too, so the app keeps a list.
 */

import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { AtChatProxy, AtChatProxyResponse } from '../xrpc/AtChatProxy.js';
import { serviceCallOfRoute, sessionMayUseAppView } from '../xrpc/AtChatProxy.js';
import { groupedBody, isDrawable, KINDS_OF_FEED, parentsNamed, postsNamed } from './groupedNotifications.js';

export const AT_NOTIFICATION_GET_ROUTES = [
  '/xrpc/app.bsky.notification.getGroupedNotifications',
  '/xrpc/app.bsky.notification.listNotifications',
  '/xrpc/app.bsky.notification.getUnreadCount',
] as const;
export const AT_NOTIFICATION_POST_ROUTES = ['/xrpc/app.bsky.notification.updateSeen'] as const;

/** The Pod's kinds, as the Bluesky app names them. */
export const REASON_OF_KIND: Readonly<Record<string, string>> = {
  favourite: 'like',
  reblog: 'repost',
  follow: 'follow',
  mention: 'mention',
  reply: 'reply',
  quote: 'quote',
  status: 'subscribed-post',
};
const KIND_OF_REASON: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(REASON_OF_KIND).map(([kind, reason]) => [reason, kind]),
);
/** The record a like, repost or follow notification stands on. */
const RECORD_COLLECTION: Readonly<Record<string, string>> = {
  like: 'app.bsky.feed.like',
  repost: 'app.bsky.feed.repost',
  follow: 'app.bsky.graph.follow',
};
const POST_REASONS = new Set(['mention', 'reply', 'quote', 'subscribed-post']);

const AT_URI_RE = /^at:\/\/(did:[a-z]+:[a-zA-Z0-9._:%-]{1,255})\/([a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9-]+)+)\/([A-Za-z0-9._:~-]{1,512})$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const GROUPED_DEFAULT_LIMIT = 30;
const GROUPED_MAX_LIMIT = 50;
/** Pages of the Pod's list read for one answer, when little on them belongs in the tab asked for. */
const GROUPED_MAX_PAGES = 4;
const BATCH = 25;
const RECORD_FETCH_CONCURRENCY = 6;
const RECORD_CACHE_MAX = 5000;
const RECORD_CACHE_TTL_MS = 60 * 60 * 1000;

/** One row of the Pod's list for Bluesky apps. */
export interface PodAtprotoNotification {
  id: string;
  kind: string;
  actorDid: string;
  uri: string;
  reasonSubject: string | null;
  createdAt: string;
  isRead: boolean;
}

/** The Pod's list for Bluesky apps; `null` when the Pod has none (off, or not offered). */
export interface AtPodNotificationClient {
  list(
    canonicalAccountId: string,
    options: { limit: number; cursor?: string; types?: string[] },
  ): Promise<{ notifications: PodAtprotoNotification[]; seenAt: string | null } | null>;
  unreadCount(canonicalAccountId: string): Promise<number | null>;
  seen(canonicalAccountId: string, seenAt: string): Promise<boolean>;
}

export interface AtNotificationRecordReader {
  getRecord(did: string, collection: string, rkey: string): Promise<{ cid: string | null; value: Record<string, unknown> } | null>;
}

export interface AtNotificationXrpcDeps {
  pod: AtPodNotificationClient;
  appView: AtChatProxy;
  records: AtNotificationRecordReader;
  logger?: { warn(meta: Record<string, unknown>, message: string): void };
  now?: () => number;
}

export interface AtNotificationResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export class AtNotificationError extends Error {
  public constructor(
    public readonly status: number,
    public readonly error: string,
    message: string,
  ) {
    super(message);
    this.name = 'AtNotificationError';
  }
}

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

/** Request headers worth passing to the AppView when filling in profiles and posts. */
function hydrationHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['accept-language', 'atproto-accept-labelers']) {
    const value = headers[name];
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === 'string' && first.length <= 2048) out[name] = first;
  }
  return out;
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return value.split(',');
  return [];
}

/** limit and cursor as the lexicons bound them. */
function pageOf(input: Record<string, unknown>, fallback: number, max: number): { limit: number; cursor?: string } {
  const limit = input['limit'] === undefined ? fallback : Number(input['limit']);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new AtNotificationError(400, 'InvalidRequest', `limit must be 1 to ${max}`);
  }
  const cursor = input['cursor'];
  if (cursor === undefined) return { limit };
  if (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor)) {
    throw new AtNotificationError(400, 'InvalidRequest', 'Invalid cursor');
  }
  return { limit, cursor };
}

function proxied(answer: AtChatProxyResponse): AtNotificationResult {
  return { status: answer.status, headers: answer.headers, body: answer.body };
}

export class AtNotificationXrpc {
  private readonly records = new Map<string, { at: number; value: { cid: string; value: Record<string, unknown> } }>();
  private readonly now: () => number;

  public constructor(private readonly deps: AtNotificationXrpcDeps) {
    this.now = deps.now ?? Date.now;
  }

  async handle(
    route: string,
    input: Record<string, unknown>,
    session: AtSessionContext,
    headers: Record<string, string | string[] | undefined>,
    rawQuery = '',
  ): Promise<AtNotificationResult> {
    // Answered here whatever service the atproto-proxy header names, so the header can't choose the grant checked.
    const call = serviceCallOfRoute(route, undefined);
    if (!sessionMayUseAppView(session, call ?? undefined)) {
      return this.error(403, 'InvalidToken', 'Notifications need the atproto access with transition:generic or an rpc: grant for this method');
    }
    try {
      if (route === '/xrpc/app.bsky.notification.listNotifications') {
        return await this.list(input, session, headers, rawQuery);
      }
      if (route === '/xrpc/app.bsky.notification.getGroupedNotifications') {
        return await this.grouped(input, session, headers, rawQuery);
      }
      if (route === '/xrpc/app.bsky.notification.getUnreadCount') {
        const count = await this.deps.pod.unreadCount(session.canonicalAccountId);
        if (count === null) return this.passOn('GET', 'app.bsky.notification.getUnreadCount', rawQuery, undefined, session, headers);
        return { status: 200, headers: JSON_HEADERS, body: { count } };
      }
      if (route === '/xrpc/app.bsky.notification.updateSeen') {
        const seenAt = input['seenAt'];
        if (typeof seenAt !== 'string' || Number.isNaN(Date.parse(seenAt)) || seenAt.length > 64) {
          return this.error(400, 'InvalidRequest', 'seenAt must be a datetime');
        }
        const done = await this.deps.pod.seen(session.canonicalAccountId, seenAt);
        if (!done) return this.passOn('POST', 'app.bsky.notification.updateSeen', '', input, session, headers);
        return { status: 200, headers: JSON_HEADERS, body: {} };
      }
      return this.error(404, 'MethodNotImplemented', 'Not served here');
    } catch (error) {
      if (error instanceof AtNotificationError) return this.error(error.status, error.error, error.message);
      this.deps.logger?.warn({ error: error instanceof Error ? error.message : String(error) }, 'Notifications for a Bluesky app failed');
      return this.error(502, 'UpstreamFailure', 'Notifications could not be read');
    }
  }

  private async list(
    input: Record<string, unknown>,
    session: AtSessionContext,
    headers: Record<string, string | string[] | undefined>,
    rawQuery: string,
  ): Promise<AtNotificationResult> {
    const { limit, cursor } = pageOf(input, DEFAULT_LIMIT, MAX_LIMIT);
    const reasons = asList(input['reasons']).map((r) => r.trim()).filter(Boolean);
    const types = reasons.length > 0 ? [...new Set(reasons.map((r) => KIND_OF_REASON[r]).filter((k): k is string => !!k))] : undefined;
    if (reasons.length > 0 && types!.length === 0) {
      return { status: 200, headers: JSON_HEADERS, body: { notifications: [], priority: false } };
    }

    const page = await this.deps.pod.list(session.canonicalAccountId, {
      limit,
      ...(cursor ? { cursor } : {}),
      ...(types ? { types } : {}),
    });
    if (page === null) return this.passOn('GET', 'app.bsky.notification.listNotifications', rawQuery, undefined, session, headers);

    const rows = page.notifications.filter(
      (row) => REASON_OF_KIND[row.kind] && AT_URI_RE.test(row.uri) && row.actorDid.startsWith('did:'),
    );
    const forward = hydrationHeaders(headers);
    const [profiles, posts, records] = await Promise.all([
      this.profiles([...new Set(rows.map((row) => row.actorDid))], session, forward),
      this.posts(
        [...new Set(rows.filter((row) => POST_REASONS.has(REASON_OF_KIND[row.kind]!)).map((row) => row.uri))],
        session,
        forward,
      ),
      this.recordsOf(rows.filter((row) => !POST_REASONS.has(REASON_OF_KIND[row.kind]!))),
    ]);

    const notifications: Record<string, unknown>[] = [];
    for (const row of rows) {
      const reason = REASON_OF_KIND[row.kind]!;
      const author = profiles.get(row.actorDid);
      const found = POST_REASONS.has(reason) ? posts.get(row.uri) : records.get(row.uri);
      if (!author || !found) continue;
      notifications.push({
        uri: row.uri,
        cid: found.cid,
        author,
        reason,
        ...(row.reasonSubject && reason !== 'follow' ? { reasonSubject: row.reasonSubject } : {}),
        record: found.value,
        isRead: row.isRead,
        indexedAt: row.createdAt,
        labels: [],
      });
    }
    const last = page.notifications.at(-1);
    return {
      status: 200,
      headers: JSON_HEADERS,
      body: {
        notifications,
        ...(page.notifications.length >= limit && last ? { cursor: last.id } : {}),
        priority: false,
        ...(page.seenAt ? { seenAt: page.seenAt } : {}),
      },
    };
  }

  /** The same list in the groups the app draws, for one of its tabs. */
  private async grouped(
    input: Record<string, unknown>,
    session: AtSessionContext,
    headers: Record<string, string | string[] | undefined>,
    rawQuery: string,
  ): Promise<AtNotificationResult> {
    const { limit, cursor: from } = pageOf(input, GROUPED_DEFAULT_LIMIT, GROUPED_MAX_LIMIT);
    const feed = input['feed'] === undefined ? 'all' : input['feed'];
    if (typeof feed !== 'string' || feed.length > 32) return this.error(400, 'InvalidRequest', 'Invalid feed');
    const kinds = Object.hasOwn(KINDS_OF_FEED, feed) ? KINDS_OF_FEED[feed] : undefined;
    // A tab newer than this server: an empty one.
    if (kinds === undefined) return { status: 200, headers: JSON_HEADERS, body: { groups: [], relatedViews: [] } };

    const forward = hydrationHeaders(headers);
    let cursor = from;
    let answer: ReturnType<typeof groupedBody> = { groups: [], relatedViews: [] };
    let seenAt: string | null = null;
    // A page can hold nothing to show (gone authors, people not followed): read on, within reason.
    for (let page = 0; page < GROUPED_MAX_PAGES && answer.groups.length === 0; page++) {
      const read = await this.deps.pod.list(session.canonicalAccountId, {
        limit,
        ...(cursor ? { cursor } : {}),
        ...(kinds ? { types: [...kinds] } : {}),
      });
      if (read === null) {
        return this.passOn('GET', 'app.bsky.notification.getGroupedNotifications', rawQuery, undefined, session, headers);
      }
      seenAt = read.seenAt;
      cursor = read.notifications.length >= limit ? read.notifications.at(-1)!.id : undefined;
      let rows = read.notifications.filter(
        (row) => REASON_OF_KIND[row.kind] && AT_URI_RE.test(row.uri) && row.actorDid.startsWith('did:') && isDrawable(row),
      );
      const profiles = await this.profiles([...new Set(rows.map((row) => row.actorDid))], session, forward);
      if (feed === 'people-i-follow') {
        rows = rows.filter((row) => (profiles.get(row.actorDid)?.['viewer'] as Record<string, unknown> | undefined)?.['following']);
      }
      const posts = await this.postViews(postsNamed(rows), session, forward);
      for (const [uri, view] of await this.postViews(parentsNamed(rows, posts), session, forward)) posts.set(uri, view);
      answer = groupedBody(rows, feed, { profiles, posts });
      if (!cursor) break;
    }
    return {
      status: 200,
      headers: JSON_HEADERS,
      body: { ...answer, ...(cursor ? { cursor } : {}), ...(seenAt ? { seenAt } : {}) },
    };
  }

  /** Profiles by DID, from the AppView as the account (viewer state included), 25 at a time. */
  private async profiles(
    dids: string[],
    session: AtSessionContext,
    headers: Record<string, string>,
  ): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < dids.length; i += BATCH) {
      const chunk = dids.slice(i, i + BATCH);
      const body = await this.appViewJson('app.bsky.actor.getProfiles', chunk.map((did) => `actors=${encodeURIComponent(did)}`).join('&'), session, headers);
      for (const profile of Array.isArray(body?.['profiles']) ? (body!['profiles'] as unknown[]) : []) {
        const p = profile as Record<string, unknown>;
        if (typeof p?.['did'] === 'string' && typeof p['handle'] === 'string' && chunk.includes(p['did'])) out.set(p['did'], p);
      }
    }
    return out;
  }

  /** Posts by URI: their CID and record. */
  private async posts(
    uris: string[],
    session: AtSessionContext,
    headers: Record<string, string>,
  ): Promise<Map<string, { cid: string; value: Record<string, unknown> }>> {
    const views = await this.postViews(uris, session, headers);
    return new Map([...views].map(([uri, view]) => [uri, { cid: view['cid'] as string, value: view['record'] as Record<string, unknown> }]));
  }

  /** Post views by URI, from the AppView as the account, 25 at a time. */
  private async postViews(
    uris: string[],
    session: AtSessionContext,
    headers: Record<string, string>,
  ): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < uris.length; i += BATCH) {
      const chunk = uris.slice(i, i + BATCH);
      const body = await this.appViewJson('app.bsky.feed.getPosts', chunk.map((uri) => `uris=${encodeURIComponent(uri)}`).join('&'), session, headers);
      for (const post of Array.isArray(body?.['posts']) ? (body!['posts'] as unknown[]) : []) {
        const p = post as Record<string, unknown>;
        const record = p?.['record'];
        if (typeof p?.['uri'] === 'string' && chunk.includes(p['uri']) && typeof p['cid'] === 'string' && record && typeof record === 'object') {
          out.set(p['uri'], p);
        }
      }
    }
    return out;
  }

  /** Like, repost and follow records from their authors' own PDSes, a few at a time, kept a while. */
  private async recordsOf(rows: PodAtprotoNotification[]): Promise<Map<string, { cid: string; value: Record<string, unknown> }>> {
    const out = new Map<string, { cid: string; value: Record<string, unknown> }>();
    const wanted = [...new Set(rows.map((row) => row.uri))];
    const reasonOf = new Map(rows.map((row) => [row.uri, REASON_OF_KIND[row.kind]!]));
    let next = 0;
    const worker = async () => {
      while (next < wanted.length) {
        const uri = wanted[next++]!;
        const match = AT_URI_RE.exec(uri);
        const expected = RECORD_COLLECTION[reasonOf.get(uri) ?? ''];
        if (!match || !expected || match[2] !== expected) continue;
        const cached = this.records.get(uri);
        if (cached && this.now() - cached.at < RECORD_CACHE_TTL_MS) {
          out.set(uri, cached.value);
          continue;
        }
        try {
          const record = await this.deps.records.getRecord(match[1]!, match[2]!, match[3]!);
          if (!record || !record.cid) continue;
          const value = { cid: record.cid, value: record.value };
          if (this.records.size >= RECORD_CACHE_MAX) this.records.delete(this.records.keys().next().value as string);
          this.records.set(uri, { at: this.now(), value });
          out.set(uri, value);
        } catch {
          // Unreachable or gone: this notification waits for a later read.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(RECORD_FETCH_CONCURRENCY, wanted.length) }, worker));
    return out;
  }

  private async appViewJson(
    nsid: string,
    rawQuery: string,
    session: AtSessionContext,
    headers: Record<string, string>,
  ): Promise<Record<string, unknown> | null> {
    // This server's own read, to fill in a list the session was already allowed: an app granted only the
    // notifications method needs no grant of its own for the profiles and posts in it.
    const { oauthScopes: _granted, ...own } = session;
    const answer = await this.deps.appView.handle({ method: 'GET', nsid, rawQuery, headers, session: own });
    if (answer.status !== 200 || !Buffer.isBuffer(answer.body)) return null;
    try {
      const parsed = JSON.parse(answer.body.toString('utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /** When the Pod has no list, Bluesky's own, as before. */
  private async passOn(
    method: 'GET' | 'POST',
    nsid: string,
    rawQuery: string,
    body: unknown,
    session: AtSessionContext,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<AtNotificationResult> {
    return proxied(await this.deps.appView.handle({ method, nsid, rawQuery, body, headers, session }));
  }

  private error(status: number, error: string, message: string): AtNotificationResult {
    return { status, headers: JSON_HEADERS, body: { error, message } };
  }
}

// ---------------------------------------------------------------------------
// The Pod's internal notifications endpoint
// ---------------------------------------------------------------------------

export interface HttpAtPodNotificationClientConfig {
  activityPodsBaseUrl: string;
  bearerToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const POD_PATH = '/api/internal/notifications/atproto';

export class HttpAtPodNotificationClient implements AtPodNotificationClient {
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly config: HttpAtPodNotificationClientConfig) {
    if (!config.bearerToken.trim()) throw new Error('HttpAtPodNotificationClient requires a non-empty bearer token');
    this.base = new URL(config.activityPodsBaseUrl);
    if (this.base.protocol !== 'https:' && this.base.protocol !== 'http:') {
      throw new Error('HttpAtPodNotificationClient requires an http(s) ActivityPods URL');
    }
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async list(canonicalAccountId: string, options: { limit: number; cursor?: string; types?: string[] }) {
    const body = await this.post('list', { canonicalAccountId, ...options });
    if (body === null) return null;
    const rows = Array.isArray(body['notifications']) ? (body['notifications'] as unknown[]) : [];
    const notifications: PodAtprotoNotification[] = [];
    for (const entry of rows) {
      const r = entry as Record<string, unknown>;
      if (
        typeof r?.['id'] === 'string' &&
        typeof r['kind'] === 'string' &&
        typeof r['actorDid'] === 'string' &&
        typeof r['uri'] === 'string' &&
        typeof r['createdAt'] === 'string'
      ) {
        notifications.push({
          id: r['id'],
          kind: r['kind'],
          actorDid: r['actorDid'],
          uri: r['uri'],
          reasonSubject: typeof r['reasonSubject'] === 'string' ? r['reasonSubject'] : null,
          createdAt: r['createdAt'],
          isRead: r['isRead'] === true,
        });
      }
    }
    return { notifications, seenAt: typeof body['seenAt'] === 'string' ? body['seenAt'] : null };
  }

  async unreadCount(canonicalAccountId: string) {
    const body = await this.post('unread-count', { canonicalAccountId });
    if (body === null) return null;
    const count = Number(body['count']);
    return Number.isInteger(count) && count >= 0 ? count : 0;
  }

  async seen(canonicalAccountId: string, seenAt: string) {
    return (await this.post('seen', { canonicalAccountId, seenAt })) !== null;
  }

  /** The answer, or null when the Pod has no list for Bluesky apps (404, or 503 with notifications off). */
  private async post(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const response = await this.fetchImpl(new URL(`${POD_PATH}/${action}`, this.base).toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${this.config.bearerToken}`,
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (response.status === 404 || response.status === 503) return null;
    if (response.status === 400) throw new AtNotificationError(400, 'InvalidRequest', 'The notification request was refused');
    if (!response.ok) throw new AtNotificationError(502, 'UpstreamFailure', `ActivityPods answered ${response.status}`);
    try {
      const parsed = text ? JSON.parse(text) : {};
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      throw new AtNotificationError(502, 'UpstreamFailure', 'ActivityPods answered something unreadable');
    }
  }
}
