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
 *
 * featured() answers what the account shows first on its profile: its pinned
 * posts (the actor's featured collection, or a Bluesky profile's pinnedPost),
 * which are taken in the same way, and its featured hashtags (featuredTags;
 * Bluesky has none), with how often it used each when its server says so.
 *
 * community() answers what a community (an actor of type Group, as on Lemmy,
 * PieFed and Mbin) last passed on to its members: posts by others, which it
 * announces. They are taken in the same way, each from its author's server.
 */
import { createHash } from "node:crypto";
import { type ApReader, type AppViewGet, asArray, DID_PATTERN, httpsUrl, readCollectionItems, record, sameOrigin } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { PopularPost } from "./PopularPosts.js";
import type { TagPostsRedis } from "./TagPosts.js";
import { normalizeHashtag } from "../utils/hashtags.js";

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
/** Lemmy and PieFed list the newest 50. */
const MAX_COMMUNITY = 50;
/** Mastodon and our Pods allow 5 pinned posts; the profile shows 6 at most. */
const MAX_PINNED = 6;
/** Mastodon allows 10 featured hashtags. */
const MAX_FEATURED_TAGS = 10;
const AT_POST_PATTERN = /^at:\/\/did:(?:plc|web):[a-zA-Z0-9._:%-]{1,2000}\/app\.bsky\.feed\.post\/[a-zA-Z0-9._:~-]{1,512}$/u;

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

export interface FeaturedTag {
  /** As the account writes it, without the #. */
  name: string;
  /** How many of its posts have it; null when its server doesn't say. */
  posts: number | null;
}

export interface FeaturedAnswer {
  /** Addresses of its pinned posts, in its order. They reach the app shortly after. */
  pinned: string[];
  tags: FeaturedTag[];
  /** False when its server didn't answer. */
  read: boolean;
}

export interface CommunityAnswer {
  /**
   * Posts it announced, newest first; `at` is when. They reach the app shortly after. Comments are left out where the
   * announcement holds them; one named only by its address is not read here first, so the app leaves it out when it
   * arrives (it knows what a post answers).
   */
  posts: Array<{ uri: string; at: string }>;
  /** False when its server didn't say, or it is no community. */
  read: boolean;
  /** Its outbox has nothing in it at all, so whatever it passed on before is gone; not said when it only has other things than posts. */
  empty?: true;
}

type Page = { uris: string[]; through: string | null; next: string | null };
type Kept = Page & { at: number };

const UNREAD: AuthorPostsAnswer = { uris: [], through: null, more: false, read: false };
const time = (value: unknown): number => (typeof value === "string" ? Date.parse(value) : NaN);
const iso = (value: number): string | null => (Number.isFinite(value) ? new Date(value).toISOString() : null);

export class AuthorPosts {
  private readonly running = new Map<string, Promise<AuthorPostsAnswer>>();
  private readonly featuring = new Map<string, Promise<FeaturedAnswer>>();

  private readonly communities = new Map<string, Promise<CommunityAnswer>>();

  constructor(private readonly deps: {
    redis: TagPostsRedis;
    ap: ApReader;
    appView: AppViewGet;
    screen?: ProfileScreen;
    /** Has a post read from its author's server and passed on. */
    bring: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    /** A public JSON answer, for how often hashtags were used (Mastodon's API). Without it none are counted. */
    getJson?: (url: string) => Promise<unknown>;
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

  /** An account's pinned posts, which are taken in, and its featured hashtags. */
  featured(id: string): Promise<FeaturedAnswer> {
    const key = `featured ${id}`;
    const known = this.featuring.get(key);
    if (known) return known;
    const run = this.readFeatured(id).catch((error) => {
      this.deps.logger?.warn("discovery: an account's pinned posts could not be read", { error: error instanceof Error ? error.message : String(error) });
      return { pinned: [], tags: [], read: false };
    }).finally(() => this.featuring.delete(key));
    this.featuring.set(key, run);
    return run;
  }

  /** What a community last announced to its members, which is taken in. */
  community(actorUri: string): Promise<CommunityAnswer> {
    const known = this.communities.get(actorUri);
    if (known) return known;
    const run = this.readCommunity(actorUri).catch((error) => {
      this.deps.logger?.warn("discovery: a community's posts could not be listed", { error: error instanceof Error ? error.message : String(error) });
      return { posts: [], read: false };
    }).finally(() => this.communities.delete(actorUri));
    this.communities.set(actorUri, run);
    return run;
  }

  /** Has single posts taken in by their address: the ones other posts quote. How many are on their way. */
  bringPosts(uris: string[]): number {
    const posts = [...new Set(uris)].flatMap((uri): Array<Pick<PopularPost, "protocol" | "uri">> =>
      AT_POST_PATTERN.test(uri) ? [{ protocol: "at", uri }] : httpsUrl(uri) ? [{ protocol: "ap", uri }] : []);
    void this.bringAll(posts);
    return posts.length;
  }

  private async readFeatured(id: string): Promise<FeaturedAnswer> {
    if (await screenRefuses(this.deps.screen, id, this.deps.logger)) return { pinned: [], tags: [], read: false };
    const key = `discovery:featured:v1:${createHash("sha256").update(id).digest("hex")}`;
    let answer: FeaturedAnswer | null = null;
    try {
      answer = JSON.parse((await this.deps.redis.get(key)) ?? "null") as FeaturedAnswer | null;
    } catch {
      // A bad entry: read it again.
    }
    if (!answer) {
      answer = DID_PATTERN.test(id) ? await this.atFeatured(id) : await this.apFeatured(id);
      await this.deps.redis.set(key, JSON.stringify(answer), "EX", COOLDOWN_SECONDS);
    }
    // Also when kept: a post read lately costs nothing, and one that was missed gets another try.
    void this.take(id, answer.pinned);
    return answer;
  }

  private async readCommunity(actorUri: string): Promise<CommunityAnswer> {
    if (await screenRefuses(this.deps.screen, actorUri, this.deps.logger)) return { posts: [], read: false };
    const key = `discovery:community-posts:v1:${createHash("sha256").update(actorUri).digest("hex")}`;
    let answer: CommunityAnswer | null = null;
    try {
      answer = JSON.parse((await this.deps.redis.get(key)) ?? "null") as CommunityAnswer | null;
    } catch {
      // A bad entry: read it again.
    }
    if (answer) return answer;
    const actor = await this.document(actorUri);
    if (!asArray(actor["type"]).includes("Group")) throw new Error("not a community");
    const page = await this.outbox(actorUri, actor);
    const posts = new Map<string, string>();
    const items = page["orderedItems"] ?? page["items"];
    for (const item of asArray(items)) {
      const announce = record(item);
      if (announce?.["type"] !== "Announce" || httpsUrl(announce["actor"]) !== httpsUrl(actorUri)) continue;
      // Lemmy announces the author's Create, others the post itself or its address.
      const inner = record(announce["object"]);
      const type = inner?.["type"];
      const post = type === "Create" ? inner!["object"] : announce["object"];
      const known = record(post);
      if (known && (httpsUrl(known["inReplyTo"]) || !asArray(known["type"]).some((kind) => typeof kind === "string" && POST_TYPES.has(kind)))) continue;
      const uri = httpsUrl(known?.["id"] ?? post);
      // Lemmy dates only the post. A date still to come would keep a post first for good.
      const at = time(announce["published"] ?? inner?.["published"] ?? known?.["published"]);
      if (uri && Number.isFinite(at) && !posts.has(uri)) posts.set(uri, new Date(Math.min(at, this.now())).toISOString());
      if (posts.size === MAX_COMMUNITY) break;
    }
    answer = { posts: [...posts].map(([uri, at]) => ({ uri, at })), read: true };
    // One that says it has more than it shows is not empty.
    if (Array.isArray(items) && !items.length && !page["next"] && !(Number(page["totalItems"]) > 0)) answer.empty = true;
    await this.deps.redis.set(key, JSON.stringify(answer), "EX", COOLDOWN_SECONDS);
    void this.take(actorUri, answer.posts.map(({ uri }) => uri));
    return answer;
  }

  private async atFeatured(did: string): Promise<FeaturedAnswer> {
    const profile = record(await this.deps.appView("app.bsky.actor.getProfile", { actor: did }));
    if (profile?.["did"] !== did) throw new Error("the AppView did not answer with the account's profile");
    const pinned = record(profile["pinnedPost"])?.["uri"];
    // Someone else's post in one's profile record is not a pin.
    return { pinned: typeof pinned === "string" && pinned.startsWith(`at://${did}/app.bsky.feed.post/`) ? [pinned] : [], tags: [], read: true };
  }

  private async apFeatured(actorUri: string): Promise<FeaturedAnswer> {
    const actor = await this.document(actorUri);
    if (httpsUrl(actor["id"]) !== httpsUrl(actorUri)) throw new Error("not the actor asked for");
    // One that can't be read never hides the other.
    const [pinned, tags] = await Promise.allSettled([this.pinnedPosts(actorUri, actor["featured"]), this.featuredTags(actorUri, actor)]);
    if (pinned.status === "rejected" && tags.status === "rejected") throw pinned.reason;
    return {
      pinned: pinned.status === "fulfilled" ? pinned.value : [],
      tags: tags.status === "fulfilled" ? tags.value : [],
      read: true,
    };
  }

  /** The items of a collection of the actor's, given as its address or in full. */
  private async collection(actorUri: string, value: unknown): Promise<unknown[]> {
    if (value == null) return [];
    const collection = record(value) ?? await this.document(this.own(value, actorUri));
    const { items, complete } = await readCollectionItems(this.deps.ap, actorUri, collection);
    if (!complete) throw new Error("a collection's page could not be read");
    return items;
  }

  private async pinnedPosts(actorUri: string, featured: unknown): Promise<string[]> {
    const uris = new Set<string>();
    for (const item of await this.collection(actorUri, featured)) {
      const post = record(item);
      // Some servers keep other things here too, such as hashtags or what is left of a deleted post.
      if (post && (post["type"] === "Tombstone" || post["type"] === "Hashtag")) continue;
      if (post?.["attributedTo"] !== undefined && !asArray(post["attributedTo"]).some((author) => httpsUrl(author) === httpsUrl(actorUri))) continue;
      const uri = httpsUrl(post?.["id"] ?? item);
      if (uri && sameOrigin(uri, actorUri)) uris.add(uri);
    }
    return [...uris].slice(0, MAX_PINNED);
  }

  private async featuredTags(actorUri: string, actor: Record<string, unknown>): Promise<FeaturedTag[]> {
    const names = new Map<string, string>();
    for (const item of await this.collection(actorUri, actor["featuredTags"])) {
      const tag = record(item);
      const written = tag?.["type"] === "Hashtag" && typeof tag["name"] === "string" ? tag["name"].trim().replace(/^#/u, "") : "";
      const name = normalizeHashtag(written, { allowMissingHash: true });
      if (name && !names.has(name)) names.set(name, written);
    }
    const tags = [...names].slice(0, MAX_FEATURED_TAGS);
    const counts = tags.length ? await this.tagCounts(actorUri, actor["preferredUsername"]).catch(() => null) : null;
    return tags.map(([name, written]) => ({ name: written, posts: counts?.get(name) ?? null }));
  }

  /** How many posts the account has with each featured hashtag, from the Mastodon API of its server; a server without one just isn't counted. */
  private async tagCounts(actorUri: string, username: unknown): Promise<Map<string, number> | null> {
    if (!this.deps.getJson || typeof username !== "string" || !/^[\w.-]{1,100}$/u.test(username)) return null;
    const { origin } = new URL(actorUri);
    const account = record(await this.deps.getJson(`${origin}/api/v1/accounts/lookup?acct=${encodeURIComponent(username)}`));
    if (typeof account?.["id"] !== "string" || !/^\w{1,64}$/u.test(account["id"])) return null;
    // Mastodon 4.5 and later say the actor's address; an older one looked up its own user by name.
    if (typeof account["uri"] === "string" && httpsUrl(account["uri"]) !== httpsUrl(actorUri)) return null;
    const counts = new Map<string, number>();
    for (const item of asArray(await this.deps.getJson(`${origin}/api/v1/accounts/${account["id"]}/featured_tags`))) {
      const tag = record(item);
      const name = typeof tag?.["name"] === "string" ? normalizeHashtag(tag["name"], { allowMissingHash: true }) : null;
      const posts = Number(tag?.["statuses_count"] ?? NaN);
      if (name && Number.isSafeInteger(posts) && posts >= 0) counts.set(name, posts);
    }
    return counts;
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
      page = await this.outbox(actorUri, await this.document(actorUri));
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

  /** The newest page of an actor's outbox. */
  private async outbox(actorUri: string, actor: Record<string, unknown>): Promise<Record<string, unknown>> {
    const outbox = httpsUrl(actor["outbox"]);
    if (httpsUrl(actor["id"]) !== httpsUrl(actorUri) || !outbox || !sameOrigin(outbox, actorUri)) throw new Error("the actor has no outbox");
    const collection = await this.document(outbox);
    const first = collection["first"];
    if (!first) return collection;
    return { totalItems: collection["totalItems"], ...(record(first) ?? await this.document(this.own(first, actorUri))) };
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
    await this.bringAll(uris.map((uri) => ({ protocol, uri })));
  }

  private async bringAll(posts: Array<Pick<PopularPost, "protocol" | "uri">>): Promise<void> {
    const waiting = [...posts];
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      for (let post = waiting.shift(); post !== undefined; post = waiting.shift()) {
        try {
          if (!(await this.room())) return;
          if (await this.deps.bring(post)) await this.count();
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
