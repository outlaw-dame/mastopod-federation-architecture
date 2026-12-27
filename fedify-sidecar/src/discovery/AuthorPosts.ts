/**
 * An account's posts, for its profile page.
 *
 * Only posts somebody here has a use for are stored, so most profiles would
 * open empty. When one is opened, this lists the account's newest posts where
 * the account lives, and has them read from its server and passed on like a
 * popular post:
 *  - ATProto: the AppView's app.bsky.feed.getAuthorFeed (addresses only; each
 *    post is then read from the author's own PDS).
 *  - The fediverse: the actor's outbox, on the actor's own server.
 * Posts and the author's own threads; not replies to others or reposts.
 *
 * What was listed is one unbroken stretch from the newest post back to
 * `through`. A reader who scrolls past it gets the next pages (`before`). The
 * app shows nothing older than `through` while there is `more`, so a post that
 * happened to be stored already never hides a gap above it.
 *
 * Bounded: the newest are listed again after COOLDOWN_SECONDS, at most
 * MAX_PAGES are listed per question and POSTS_PER_HOUR taken in for all
 * profiles together. Servers are told whose posts are read, never by whom.
 */
import { createHash } from "node:crypto";
import { type ApReader, type AppViewGet, asArray, DID_PATTERN, httpsUrl, record, sameOrigin } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { PopularPost } from "./PopularPosts.js";
import type { TagPostsRedis } from "./TagPosts.js";

const PAGE = 30;
/** What Mastodon takes for a post, too. */
const POST_TYPES = new Set(["Note", "Question", "Article", "Page", "Image", "Audio", "Video", "Event"]);
const COOLDOWN_SECONDS = 5 * 60;
/** Asked again this soon, the posts listed before may still be on their way. */
const ARRIVING_MS = 10_000;
const KEPT_SECONDS = 24 * 60 * 60;
const MAX_PAGES = 5;
const POSTS_PER_HOUR = 2000;
const CONCURRENCY = 6;

export interface AuthorPostsAnswer {
  /** Addresses listed just now, newest first. They reach the app one by one over the next seconds. Empty when nothing had to be listed. */
  uris: string[];
  /** The time the listed stretch reaches back to; null when nothing is known of it. */
  through: string | null;
  /** The account has older posts than that. */
  more: boolean;
  /** False when its server didn't say what it posted. */
  read: boolean;
}

type Page = { uris: string[]; through: string | null; next: string | null };
type Kept = Page & { at: number };

const UNREAD: AuthorPostsAnswer = { uris: [], through: null, more: false, read: false };
const time = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);
const iso = (value: number): string | null => (Number.isFinite(value) ? new Date(value).toISOString() : null);

export class AuthorPosts {
  private readonly running = new Map<string, Promise<AuthorPostsAnswer>>();

  constructor(private readonly deps: {
    redis: TagPostsRedis;
    ap: ApReader;
    appView: AppViewGet;
    screen?: ProfileScreen;
    /** Has a post read from its author's server and passed on. */
    bring: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Lists an account's newest posts, or with `before` enough older ones to reach past it, and has them taken in. */
  open(id: string, before: string | null = null): Promise<AuthorPostsAnswer> {
    const key = `${id} ${before ?? ""}`;
    const known = this.running.get(key);
    if (known) return known;
    const run = this.list(id, before).catch((error) => {
      this.deps.logger?.warn("discovery: an account's posts could not be listed", { error: error instanceof Error ? error.message : String(error) });
      return UNREAD;
    }).finally(() => this.running.delete(key));
    this.running.set(key, run);
    return run;
  }

  private async list(id: string, before: string | null): Promise<AuthorPostsAnswer> {
    if (await screenRefuses(this.deps.screen, id, this.deps.logger)) return UNREAD;
    const key = `discovery:author-posts:v1:${createHash("sha256").update(id).digest("hex")}`;
    let kept = await this.kept(key);
    const uris: string[] = [];
    let pages = 0;
    if (!kept || (!before && this.now() - kept.at > COOLDOWN_SECONDS * 1000)) {
      kept = { ...(await this.page(id, null)), at: this.now() };
      uris.push(...kept.uris);
      pages = 1;
    } else if (!before && this.now() - kept.at < ARRIVING_MS) {
      uris.push(...kept.uris);
    }
    const wanted = before ? Date.parse(before) : NaN;
    // Older pages until the stretch reaches past `before`; for the newest, past pages with only reposts and replies.
    while (kept.next && pages < MAX_PAGES && (before ? !(time(kept.through) < wanted) : pages > 0 && !uris.length)) {
      const page: Page = await this.page(id, kept.next);
      kept = { ...page, at: kept.at, uris: before ? kept.uris : page.uris };
      uris.push(...page.uris);
      pages += 1;
    }
    if (pages) {
      await this.deps.redis.set(key, JSON.stringify(kept), "EX", KEPT_SECONDS);
      void this.take(id, uris);
    }
    return { uris, through: kept.through, more: kept.next !== null, read: true };
  }

  private async page(id: string, next: string | null): Promise<Page> {
    return DID_PATTERN.test(id) ? this.atPage(id, next) : this.apPage(id, next);
  }

  private async atPage(did: string, cursor: string | null): Promise<Page> {
    const body = record(await this.deps.appView("app.bsky.feed.getAuthorFeed", {
      actor: did, limit: String(PAGE), filter: "posts_and_author_threads", ...(cursor ? { cursor } : {}),
    }));
    if (!Array.isArray(body?.["feed"])) throw new Error("the AppView did not answer with the account's posts");
    const uris: string[] = [];
    let last = NaN;
    for (const entry of body["feed"]) {
      const post = record(record(entry)?.["post"]);
      const reason = record(record(entry)?.["reason"]);
      const uri = post?.["uri"];
      const at = time(reason ? reason["indexedAt"] : record(post?.["record"])?.["createdAt"]);
      if (Number.isFinite(at)) last = at;
      if (!reason && typeof uri === "string" && uri.startsWith(`at://${did}/app.bsky.feed.post/`)) uris.push(uri);
    }
    const older = body["cursor"];
    return { uris, through: iso(last), next: typeof older === "string" && older && older !== cursor && body["feed"].length ? older : null };
  }

  private async apPage(actorUri: string, next: string | null): Promise<Page> {
    let page: Record<string, unknown> | null = null;
    if (next) {
      page = await this.document(next);
    } else {
      const actor = await this.document(actorUri);
      const outbox = httpsUrl(actor["outbox"]);
      if (httpsUrl(actor["id"]) !== httpsUrl(actorUri) || !outbox || !sameOrigin(outbox, actorUri)) throw new Error("the actor has no outbox");
      const collection = await this.document(outbox);
      const first = collection["first"];
      page = !first ? collection : record(first) ?? await this.document(this.own(first, actorUri));
    }
    const uris: string[] = [];
    let last = NaN;
    for (const item of asArray(page["orderedItems"] ?? page["items"])) {
      const activity = record(item);
      if (!activity) continue;
      const at = time(activity["published"] ?? record(activity["object"])?.["published"]);
      if (Number.isFinite(at)) last = at;
      // Some servers list the posts themselves instead of the Create activities.
      const post = activity["type"] === "Create" ? activity["object"] : activity["type"] === "Announce" ? null : activity;
      // An outbox can hold more than posts: what is left of a deleted one, or the keys and messages of encrypted chats.
      if (record(post) && !asArray(record(post)?.["type"]).some((type) => typeof type === "string" && POST_TYPES.has(type))) continue;
      const uri = httpsUrl(record(post)?.["id"] ?? post);
      if (!uri || !sameOrigin(uri, actorUri) || (post === activity && activity["attributedTo"] !== actorUri)) continue;
      const answers = httpsUrl(record(post)?.["inReplyTo"]);
      // A reply to someone else; one in the author's own thread is under the author's address on most servers.
      if (answers && !answers.startsWith(`${actorUri.replace(/\/$/u, "")}/`)) continue;
      uris.push(uri);
    }
    const older = httpsUrl(page["next"]);
    return { uris, through: iso(last), next: older && older !== next && sameOrigin(older, actorUri) && Number.isFinite(last) ? older : null };
  }

  private own(value: unknown, actorUri: string): string {
    const url = httpsUrl(value);
    if (!url || !sameOrigin(url, actorUri)) throw new Error("the outbox points to another server");
    return url;
  }

  private async document(url: string): Promise<Record<string, unknown>> {
    const answer = await this.deps.ap.fetch({ url });
    const body = answer.ok ? record(answer.body) : null;
    if (!answer.ok || !body || !sameOrigin(answer.finalUrl, url)) throw new Error(answer.ok ? "not a document of that server" : `not readable (${answer.reason})`);
    return body;
  }

  private async take(id: string, uris: string[]): Promise<void> {
    const protocol = DID_PATTERN.test(id) ? "at" as const : "ap" as const;
    const waiting = [...uris];
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      for (let uri = waiting.shift(); uri !== undefined; uri = waiting.shift()) {
        try {
          if (!(await this.room())) return;
          if (await this.deps.bring({ protocol, uri })) await this.count();
        } catch {
          // One post that can't be read never stops the others.
        }
      }
    }));
  }

  private async room(): Promise<boolean> {
    return Number((await this.deps.redis.get(this.hourKey())) ?? 0) < POSTS_PER_HOUR;
  }

  /** Counts a post taken in; one that was read lately already costs nothing. */
  private async count(): Promise<void> {
    if ((await this.deps.redis.incr(this.hourKey())) === 1) await this.deps.redis.expire(this.hourKey(), 2 * 3600);
  }

  private hourKey(): string {
    return `discovery:author-posts:hour:v1:${Math.floor(this.now() / 3_600_000)}`;
  }

  private async kept(key: string): Promise<Kept | null> {
    try {
      return JSON.parse((await this.deps.redis.get(key)) ?? "null") as Kept | null;
    } catch {
      return null;
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
