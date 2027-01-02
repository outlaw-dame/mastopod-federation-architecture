/**
 * The posts of an ATProto feed someone opens.
 *
 * The feed's own server decides what is in it and in what order; the AppView asks it and answers with the posts. Only
 * their addresses and counts (likes, reposts, replies) are used: each post is read from its author's own server and
 * passed on to search and the app, as an account's posts are (AuthorPosts), so the app shows its own copy with the
 * reader's blocks, filters and labels.
 *
 * Feeds are read without saying who asks. A feed that picks posts for each reader can't work that way: the answer is
 * then "sign-in", and only when the reader asks for it is the call signed as their account (`viewer`), which tells the
 * feed's operator who they are. Those answers are never kept.
 *
 * Such a reader can also tell a feed that takes it "more like this" or "less like this" about a post (feedback).
 *
 * A public list of accounts opens the same way: its posts are what the people on it wrote (getListFeed).
 *
 * Bounded: POSTS_PER_HOUR taken in for all feeds together. The first page is kept for a moment, so many readers of one
 * feed ask its server once.
 */
import { createHash } from "node:crypto";
import { asArray, type AppViewGet, record } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import { PERSONAL_FEEDS, statusOf } from "./FeedDirectory.js";
import type { PopularPost } from "./PopularPosts.js";
import { FEED_URI } from "./RelayFeedCounts.js";
import type { TagPostsRedis } from "./TagPosts.js";

export const MAX_FEED_PAGE = 30;
export const MAX_CURSOR = 2048;
const KEPT_SECONDS = 45;
const POSTS_PER_HOUR = 6000;
const CONCURRENCY = 6;
export const POST_URI = /^at:\/\/(did:(?:plc|web):[a-zA-Z0-9._:%-]{1,2000})\/app\.bsky\.feed\.post\/[a-zA-Z0-9._:~-]{1,512}$/u;
export const LIST_URI = /^at:\/\/(did:(?:plc|web):[a-zA-Z0-9._:%-]{1,2000})\/app\.bsky\.graph\.list\/[a-zA-Z0-9._:~-]{1,512}$/u;
const PIN = "app.bsky.feed.defs#reasonPin";

export interface PostCounts { likes: number; reposts: number; replies: number }

export interface FeedPostsAnswer {
  /** sign-in: it has nothing to show without knowing who reads, or doesn't take the reader's account. gone: there is no such feed. members: only members of its community can read it, in that community's own app. unavailable: its server didn't answer. */
  status: "ok" | "sign-in" | "gone" | "members" | "unavailable";
  /** Post addresses in the feed's order. They reach the app one by one over the next seconds. */
  uris: string[];
  /** How often each post was liked, reposted and answered on its whole network, by address: the app's own counts know only what reached it. */
  counts: Record<string, PostCounts>;
  cursor: string | null;
  /** Only for a named reader: what the feed wants back with feedback on a post, by address (feedback's `token`). */
  tokens?: Record<string, string>;
}

export type Feedback = "sent" | "refused" | "unavailable";

/** Sends feedback to a feed's own server, signed as an account hosted here; null when it has no ATProto identity here. */
export type SendFeedback = (webId: string, service: string, body: { feed: string; interactions: Record<string, unknown>[] }) => Promise<true | null>;

/** Reads the AppView as an account hosted here; null when it has no ATProto identity here. */
export type ViewerRead = (webId: string, method: string, params: Record<string, string>) => Promise<unknown | null>;

const nothing = (status: FeedPostsAnswer["status"]): FeedPostsAnswer => ({ status, uris: [], counts: {}, cursor: null });
const EVENTS = { more: "app.bsky.feed.defs#requestMore", less: "app.bsky.feed.defs#requestLess" } as const;
export const MAX_TOKEN = 9000;
const contextOf = (value: Record<string, unknown> | null) => {
  const { feedContext, reqId } = value ?? {};
  return {
    ...(typeof feedContext === "string" && feedContext && feedContext.length <= 2000 ? { feedContext } : {}),
    ...(typeof reqId === "string" && reqId && reqId.length <= 100 ? { reqId } : {}),
  };
};
const MOST_COUNTED = 1_000_000_000;
const countOf = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MOST_COUNTED ? value : 0);

export class FeedPosts {
  private readonly running = new Map<string, Promise<FeedPostsAnswer>>();

  constructor(private readonly deps: {
    redis: TagPostsRedis;
    appView: AppViewGet;
    readAsViewer?: ViewerRead | null;
    sendFeedback?: SendFeedback | null;
    screen?: ProfileScreen;
    /** Has a post read from its author's server and passed on. */
    bring: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  async open(uri: string, options: { limit?: number; cursor?: string | null; viewer?: string | null } = {}): Promise<FeedPostsAnswer> {
    const listMaker = LIST_URI.exec(uri)?.[1];
    const maker = listMaker ?? FEED_URI.exec(uri)?.[1];
    if (!maker || (await screenRefuses(this.deps.screen, maker, this.deps.logger))) return nothing("gone");
    const limit = Math.min(MAX_FEED_PAGE, Math.max(1, Math.floor(options.limit ?? 20)));
    const { cursor = null, viewer = null } = options;
    const params: Record<string, string> = { [listMaker ? "list" : "feed"]: uri, limit: String(limit), ...(cursor ? { cursor } : {}) };
    // A list is the same for everyone.
    if (viewer && !listMaker) return this.list(params, viewer);
    const key = `discovery:feed-posts:v2:${createHash("sha256").update(JSON.stringify([uri, limit, cursor])).digest("hex")}`;
    const known = this.running.get(key);
    if (known) return known;
    const run = this.shared(key, params).finally(() => this.running.delete(key));
    this.running.set(key, run);
    return run;
  }

  /**
   * Tells a feed that a reader wants more or less like one of its posts. It names the reader to the feed's operator,
   * so it is only for one who let the feed know them. refused: the feed takes none, or the reader has no identity to send it with.
   */
  async feedback(asked: { viewer: string; uri: string; post: string; event: keyof typeof EVENTS; token?: string | null }): Promise<Feedback> {
    const maker = FEED_URI.exec(asked.uri)?.[1];
    if (!maker || !this.deps.sendFeedback || (await screenRefuses(this.deps.screen, maker, this.deps.logger))) return "refused";
    let context: Record<string, unknown> | null = null;
    try {
      context = record(JSON.parse(asked.token ?? "null"));
    } catch {
      // Sent without it.
    }
    try {
      const view = record(record(await this.deps.appView("app.bsky.feed.getFeedGenerator", { feed: asked.uri }))?.["view"]);
      const service = view?.["did"];
      if (typeof service !== "string") throw new Error("the AppView did not answer with a feed");
      if (view!["acceptsInteractions"] !== true) return "refused";
      const sent = await this.deps.sendFeedback(asked.viewer, service, {
        feed: asked.uri,
        interactions: [{ item: asked.post, event: EVENTS[asked.event], ...contextOf(context) }],
      });
      return sent ? "sent" : "refused";
    } catch (error) {
      this.deps.logger?.warn("discovery: feedback to a feed was not taken", { feed: asked.uri, error: error instanceof Error ? error.message : String(error) });
      return "unavailable";
    }
  }

  /** An answer that is the same for everyone. */
  private async shared(key: string, params: Record<string, string>): Promise<FeedPostsAnswer> {
    const kept = await this.deps.redis.get(key).catch(() => null);
    if (kept) return JSON.parse(kept) as FeedPostsAnswer;
    const answer = await this.list(params, null);
    if (answer.status === "ok") await this.deps.redis.set(key, JSON.stringify(answer), "EX", KEPT_SECONDS).catch(() => undefined);
    return answer;
  }

  private async list(params: Record<string, string>, viewer: string | null): Promise<FeedPostsAnswer> {
    let body: Record<string, unknown> | null;
    try {
      if (viewer) {
        const read = await this.deps.readAsViewer?.(viewer, "app.bsky.feed.getFeed", params);
        // No ATProto identity here to name.
        if (!read) return nothing("sign-in");
        body = record(read);
      } else {
        body = record(await this.deps.appView(params["list"] ? "app.bsky.feed.getListFeed" : "app.bsky.feed.getFeed", params));
      }
      if (!Array.isArray(body?.["feed"])) throw new Error("the AppView did not answer with posts");
    } catch (error) {
      const status = statusOf(error);
      if (status === 401 || (!viewer && PERSONAL_FEEDS.has(params["feed"] ?? ""))) return nothing("sign-in");
      // A members-only community on Blacksky is a feed too, but what is in it is never handed to another app.
      if (status === 400 && error instanceof Error && error.message.endsWith(" (SpaceBackedFeed)")) return nothing("members");
      if (status === 400 && !params["cursor"]) return nothing("gone");
      this.deps.logger?.warn("discovery: a feed could not be read", { feed: params["feed"] ?? params["list"], error: error instanceof Error ? error.message : String(error) });
      return nothing("unavailable");
    }
    const entries = asArray(body["feed"]).map(record);
    // Only a pinned notice: the feed is telling someone it doesn't know to sign in.
    if (!viewer && !params["cursor"] && entries.length && entries.every((entry) => record(entry?.["reason"])?.["$type"] === PIN)) return nothing("sign-in");
    const uris = [...new Set(entries.map((entry) => record(entry?.["post"])?.["uri"]).filter((uri): uri is string => typeof uri === "string" && POST_URI.test(uri)))];
    const listed = new Set(uris);
    const counts = Object.fromEntries(entries.flatMap((entry) => {
      const post = record(entry?.["post"]);
      const uri = post?.["uri"];
      if (!post || typeof uri !== "string" || !listed.has(uri)) return [];
      return [[uri, { likes: countOf(post["likeCount"]), reposts: countOf(post["repostCount"]), replies: countOf(post["replyCount"]) }]];
    }));
    const tokens = viewer ? Object.fromEntries(entries.flatMap((entry) => {
      const uri = record(entry?.["post"])?.["uri"];
      const context = contextOf(entry);
      return typeof uri === "string" && listed.has(uri) && Object.keys(context).length ? [[uri, JSON.stringify(context)]] : [];
    })) : {};
    const cursor = body["cursor"];
    void this.take(uris);
    return { status: "ok", uris, counts, ...(Object.keys(tokens).length ? { tokens } : {}), cursor: typeof cursor === "string" && cursor && cursor.length <= MAX_CURSOR && cursor !== params["cursor"] ? cursor : null };
  }

  private async take(uris: string[]): Promise<void> {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uris.length) }, async () => {
      while (next < uris.length) {
        const uri = uris[next++]!;
        try {
          if (await screenRefuses(this.deps.screen, POST_URI.exec(uri)![1]!, this.deps.logger)) continue;
          if (!(await this.room())) return;
          if (await this.deps.bring({ protocol: "at", uri })) await this.count();
        } catch (error) {
          this.deps.logger?.warn("discovery: a feed's post could not be read", { error: error instanceof Error ? error.message : String(error) });
        }
      }
    }));
  }

  private async room(): Promise<boolean> {
    return Number((await this.deps.redis.get(this.hourKey())) ?? 0) < POSTS_PER_HOUR;
  }

  /** Counts a post taken in; one that was read lately already costs nothing, so opening a feed again doesn't use up the hour. */
  private async count(): Promise<void> {
    const key = this.hourKey();
    if ((await this.deps.redis.incr(key)) === 1) await this.deps.redis.expire(key, 2 * 3600);
  }

  private hourKey(): string {
    return `discovery:feed-posts:hour:v1:${Math.floor((this.deps.now ?? Date.now)() / 3_600_000)}`;
  }
}
