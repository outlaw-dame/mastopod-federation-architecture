/**
 * app.bsky.bookmark.createBookmark / deleteBookmark / getBookmarks for accounts
 * hosted here, backed by the owner's private bookmarks list in their Pod.
 *
 * On Bluesky bookmarks are private AppView state, never repo records, and only
 * posts can be bookmarked. This PDS does not proxy app.bsky.* to an AppView, so
 * the bookmarks an ATProto app makes here are the same bookmarks the owner sees
 * in our own app: the sidecar asks the Pod (internal token) to add, remove and
 * list them. Nothing is written to a repo and nothing is delivered anywhere.
 *
 * getBookmarks fills each item with the post's current view, read from the
 * AppView by URI alone (no account is named in that request). A post the
 * AppView no longer has comes back as #notFoundPost.
 *
 * Internal Pod routes used (ACTIVITYPODS_URL, bearer ACTIVITYPODS_TOKEN):
 *   POST /api/internal/atproto-bookmarks/list    { canonicalAccountId, limit, cursor? } -> { bookmarks, cursor }
 *   POST /api/internal/atproto-bookmarks/add     { canonicalAccountId, uri, cid }       -> { uri, cid }
 *   POST /api/internal/atproto-bookmarks/remove  { canonicalAccountId, uri }            -> { uri }
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { isSecureOrTrustedInternalUrl } from '../../utils/internalAuthority.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { parseAtUri } from '../ingress/AtThreadBackfill.js';
import { isLocallyHostedBinding } from './AtBlockRelationService.js';

export const AT_POD_BOOKMARKS_PATH = '/api/internal/atproto-bookmarks';
const POST_COLLECTION = 'app.bsky.feed.post';
const CID = /^b[a-z2-7]{20,200}$/u;
/** app.bsky.feed.getPosts takes at most 25 URIs a call. */
const GET_POSTS_BATCH = 25;

export class AtBookmarkError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AtBookmarkError';
  }
}

export interface AtPodBookmark {
  uri: string;
  cid?: string;
  createdAt?: string;
}

export interface AtPodBookmarkClient {
  list(canonicalAccountId: string, limit: number, cursor?: string): Promise<{ bookmarks: AtPodBookmark[]; cursor?: string }>;
  add(canonicalAccountId: string, uri: string, cid: string): Promise<void>;
  remove(canonicalAccountId: string, uri: string): Promise<void>;
}

export interface HttpAtPodBookmarkClientConfig {
  activityPodsBaseUrl: string;
  bearerToken: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpAtPodBookmarkClient implements AtPodBookmarkClient {
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly config: HttpAtPodBookmarkClientConfig) {
    if (!config.bearerToken.trim()) throw new Error('HttpAtPodBookmarkClient requires a non-empty bearer token');
    this.base = new URL(config.activityPodsBaseUrl);
    if (!isSecureOrTrustedInternalUrl(this.base)) {
      throw new Error('HttpAtPodBookmarkClient requires https unless ActivityPods is a trusted internal host');
    }
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async list(canonicalAccountId: string, limit: number, cursor?: string): Promise<{ bookmarks: AtPodBookmark[]; cursor?: string }> {
    const body = await this.post(`${AT_POD_BOOKMARKS_PATH}/list`, {
      canonicalAccountId,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    const raw = Array.isArray(body['bookmarks']) ? (body['bookmarks'] as unknown[]) : [];
    const bookmarks: AtPodBookmark[] = [];
    for (const entry of raw.slice(0, 100)) {
      if (!entry || typeof entry !== 'object') continue;
      const { uri, cid, createdAt } = entry as Record<string, unknown>;
      if (typeof uri !== 'string') continue;
      bookmarks.push({
        uri,
        ...(typeof cid === 'string' ? { cid } : {}),
        ...(typeof createdAt === 'string' ? { createdAt } : {}),
      });
    }
    const next = typeof body['cursor'] === 'string' && body['cursor'] ? (body['cursor'] as string) : undefined;
    return next ? { bookmarks, cursor: next } : { bookmarks };
  }

  async add(canonicalAccountId: string, uri: string, cid: string): Promise<void> {
    await this.post(`${AT_POD_BOOKMARKS_PATH}/add`, { canonicalAccountId, uri, cid });
  }

  async remove(canonicalAccountId: string, uri: string): Promise<void> {
    await this.post(`${AT_POD_BOOKMARKS_PATH}/remove`, { canonicalAccountId, uri });
  }

  private async post(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.fetchImpl(new URL(path, this.base).toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${this.config.bearerToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text().catch(() => '');
    let body: Record<string, unknown> = {};
    try {
      const parsed = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (response.status === 400) {
      // The Pod refused the request itself (a bad URI or cursor): the caller's mistake, not an outage.
      throw new AtBookmarkError(400, 'InvalidRequest', 'The bookmark request was refused');
    }
    if (!response.ok) {
      throw new AtBookmarkError(502, 'UpstreamFailure', `ActivityPods refused the bookmarks request (${response.status})`);
    }
    return body;
  }
}

/** Reads current post views by at:// URI, as app.bsky.feed.getPosts returns them. */
export interface AtPostViewReader {
  getPosts(uris: string[]): Promise<Map<string, Record<string, unknown>>>;
}

export interface AppViewPostViewReaderConfig {
  appViewUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class AppViewPostViewReader implements AtPostViewReader {
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(config: AppViewPostViewReaderConfig) {
    this.base = new URL(config.appViewUrl);
    if (!isSecureOrTrustedInternalUrl(this.base)) {
      throw new Error('AppViewPostViewReader requires https unless the AppView is a trusted internal host');
    }
    this.timeoutMs = config.timeoutMs ?? 5_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async getPosts(uris: string[]): Promise<Map<string, Record<string, unknown>>> {
    const views = new Map<string, Record<string, unknown>>();
    for (let start = 0; start < uris.length; start += GET_POSTS_BATCH) {
      const url = new URL('/xrpc/app.bsky.feed.getPosts', this.base);
      for (const uri of uris.slice(start, start + GET_POSTS_BATCH)) url.searchParams.append('uris', uri);
      const response = await this.fetchImpl(url.toString(), {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) throw new Error(`AppView getPosts failed (${response.status})`);
      const body = (await response.json()) as { posts?: unknown };
      for (const post of Array.isArray(body.posts) ? body.posts : []) {
        if (post && typeof post === 'object' && typeof (post as Record<string, unknown>)['uri'] === 'string') {
          views.set((post as Record<string, unknown>)['uri'] as string, post as Record<string, unknown>);
        }
      }
    }
    return views;
  }
}

export interface AtBookmarkCaller {
  canonicalAccountId: string;
  did: string;
}

export interface AtBookmarkView {
  subject: { uri: string; cid: string };
  createdAt?: string;
  item: Record<string, unknown>;
}

export interface AtBookmarkServiceDeps {
  pod: AtPodBookmarkClient;
  identityRepo: { getByAtprotoDid(did: string): Promise<IdentityBinding | null> };
  posts?: AtPostViewReader;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export class AtBookmarkService {
  public constructor(private readonly deps: AtBookmarkServiceDeps) {}

  async createBookmark(caller: AtBookmarkCaller, input: { uri?: unknown; cid?: unknown }): Promise<void> {
    const binding = await this.requireCaller(caller);
    const uri = this.postUri(input.uri);
    if (typeof input.cid !== 'string' || !CID.test(input.cid)) {
      throw new AtBookmarkError(400, 'InvalidRequest', 'cid must be the CID of the post');
    }
    await this.deps.pod.add(binding.canonicalAccountId, uri, input.cid);
  }

  async deleteBookmark(caller: AtBookmarkCaller, input: { uri?: unknown }): Promise<void> {
    const binding = await this.requireCaller(caller);
    await this.deps.pod.remove(binding.canonicalAccountId, this.postUri(input.uri));
  }

  /** app.bsky.bookmark.getBookmarks: the caller's bookmarked posts, newest first. */
  async getBookmarks(
    caller: AtBookmarkCaller,
    query: { limit?: unknown; cursor?: unknown },
  ): Promise<{ bookmarks: AtBookmarkView[]; cursor?: string }> {
    const binding = await this.requireCaller(caller);
    const cursor = query.cursor === undefined || query.cursor === '' ? undefined : query.cursor;
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 512)) {
      throw new AtBookmarkError(400, 'InvalidRequest', 'Invalid cursor');
    }
    const page = await this.deps.pod.list(binding.canonicalAccountId, this.limit(query.limit), cursor);
    // Our own app can bookmark ActivityPub posts too; an ATProto app sees the Bluesky posts only.
    const entries = page.bookmarks.filter(
      (entry): entry is AtPodBookmark & { cid: string } =>
        parseAtUri(entry.uri)?.collection === POST_COLLECTION && typeof entry.cid === 'string',
    );
    const views = await this.readViews(entries.map((entry) => entry.uri));
    const bookmarks = entries.map((entry): AtBookmarkView => {
      const view = views.get(entry.uri);
      return {
        subject: { uri: entry.uri, cid: entry.cid },
        ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
        item: view
          ? { $type: 'app.bsky.feed.defs#postView', ...view, viewer: { ...asRecord(view['viewer']), bookmarked: true } }
          : { $type: 'app.bsky.feed.defs#notFoundPost', uri: entry.uri, notFound: true },
      };
    });
    return page.cursor ? { bookmarks, cursor: page.cursor } : { bookmarks };
  }

  private async readViews(uris: string[]): Promise<Map<string, Record<string, unknown>>> {
    if (!this.deps.posts || uris.length === 0) return new Map();
    try {
      return await this.deps.posts.getPosts(uris);
    } catch (error) {
      // The list itself is still right; the posts show as not found until the AppView answers again.
      this.deps.logger?.warn('[at-bookmarks] post views unavailable', {
        error: error instanceof Error ? error.message : String(error),
      });
      return new Map();
    }
  }

  private postUri(value: unknown): string {
    const parsed = parseAtUri(value);
    if (!parsed || parsed.collection !== POST_COLLECTION) {
      throw new AtBookmarkError(400, 'UnsupportedCollection', 'Only posts (app.bsky.feed.post) can be bookmarked');
    }
    return value as string;
  }

  private async requireCaller(caller: AtBookmarkCaller): Promise<IdentityBinding & { atprotoDid: string }> {
    const binding = isValidDid(caller.did) ? await this.deps.identityRepo.getByAtprotoDid(caller.did) : null;
    if (!binding?.atprotoDid || binding.atprotoDid !== caller.did) {
      throw new AtBookmarkError(404, 'AccountNotFound', 'No ATProto account is bound to this session');
    }
    if (!isLocallyHostedBinding(binding)) {
      throw new AtBookmarkError(400, 'InvalidRequest', 'Linked accounts are no longer supported; migrate the account into this server');
    }
    return binding as IdentityBinding & { atprotoDid: string };
  }

  private limit(value: unknown): number {
    const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : typeof value === 'number' ? value : 50;
    if (!Number.isInteger(parsed) || parsed < 1) return 50;
    return Math.min(parsed, 100);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
