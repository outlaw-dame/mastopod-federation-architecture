/**
 * Web pages people on our Pods share, from any app, for trending links and for who is talking about a page.
 *
 * The large servers whose trends are read see few of our posts, and the ATProto relays none that are only on the
 * fediverse. So each public post committed here is looked at once for its links. Kept in Valkey: how many different
 * people shared a page in the last day (HyperLogLogs: numbers only), and the addresses of the newest posts with it.
 * Whether an author wants to be found is checked when a post is shown, as for every other.
 */
import { createHash } from "node:crypto";
import { asArray, httpsUrl, record } from "./AccountConsent.js";
import { pageKey } from "./LinkPosts.js";
import type { PeopleCountsRedis } from "./PeopleCounts.js";
import { mayBeArticle, pageOf } from "./SharedLinks.js";
import { AS_PUBLIC, audienceIncludesPublic, getSearchableBy, hasPublicSearchOptOut } from "../utils/searchConsent.js";

const WINDOW_MS = 2 * 60 * 60 * 1000;
const WINDOWS = 12;
const TTL_SECONDS = 26 * 60 * 60;
const MAX_PAGES = 1000;
const POSTS_SECONDS = 7 * 24 * 60 * 60;
const POSTS_PER_PAGE = 30;
const MAX_LINKS_PER_POST = 4;

export interface OwnLinksRedis extends PeopleCountsRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: "EX", seconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  zrem(key: string, member: string): Promise<unknown>;
  zremrangebyrank(key: string, start: number, stop: number): Promise<unknown>;
}

export interface OwnLinkPost { uri: string; author: string }

const attribute = (tag: string, name: string): string =>
  (new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(tag) ?? []).slice(1).find((value) => value !== undefined) ?? "";

/** The pages a post's HTML links to, without its mentions and hashtags. Exported for tests. */
export function pagesInHtml(html: string): string[] {
  const found = new Set<string>();
  const add = (address: string) => {
    const page = pageOf(address.replace(/&amp;|&#0?38;/gu, "&"));
    if (page && mayBeArticle(page) && found.size < MAX_LINKS_PER_POST) found.add(page);
  };
  const text = html.slice(0, 50_000);
  for (const [tag] of text.matchAll(/<a\s[^<>]*>/giu)) {
    if (/\b(?:mention|hashtag)\b/iu.test(attribute(tag, "class")) || /\btag\b/iu.test(attribute(tag, "rel"))) continue;
    add(attribute(tag, "href"));
  }
  // An app may send an address as plain text.
  if (!/<a\s/iu.test(text)) for (const [address] of text.matchAll(/https?:\/\/[^\s<>"')\]]+/giu)) add(address.replace(/[.,;:!?]+$/u, ""));
  return [...found];
}

const entryOf = (uri: string, author: string): string => JSON.stringify([uri, author]);

/** The pages a post counts for. An unlisted post, one behind a warning, or one that asks to stay out of search is not for lists. */
function pagesOf(post: Record<string, unknown>): string[] {
  if (!audienceIncludesPublic(post["to"]) || post["sensitive"] === true || post["summary"]) return [];
  const searchableBy = getSearchableBy(post);
  if (hasPublicSearchOptOut(post) || (searchableBy.length > 0 && !searchableBy.includes(AS_PUBLIC))) return [];
  return pagesInHtml(typeof post["content"] === "string" ? post["content"] : "");
}

export class OwnLinks {
  constructor(private readonly redis: OwnLinksRedis, private readonly options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {}

  /** Counts the pages a new or edited public post of ours links to, and forgets the post for those it no longer does. Never throws, and nothing need wait for it. */
  async observe(raw: unknown, author: string): Promise<void> {
    try {
      const activity = record(raw);
      const type = String(asArray(activity?.["type"])[0]);
      if (!["Create", "Update", "Delete"].includes(type)) return;
      const object = asArray(activity!["object"])[0];
      const post = record(object);
      const uri = httpsUrl(typeof object === "string" ? object : post?.["id"]);
      // A Pod's posts are under its owner's address: nobody can count or list another's.
      if (!uri?.startsWith(`${author}/`) || (type !== "Delete" && !post)) return;
      const now = type === "Delete" ? [] : pagesOf(post!);
      const before = type === "Create" ? [] : JSON.parse((await this.redis.get(this.pagesOfPostKey(uri))) ?? "[]") as string[];
      const entry = entryOf(uri, author);
      await Promise.all(before.filter((page) => !now.includes(page)).map((page) => this.redis.zrem(this.postsKey(page), entry)));
      if (now.length) await this.redis.set(this.pagesOfPostKey(uri), JSON.stringify(now), "EX", POSTS_SECONDS);
      else if (before.length) await this.redis.del(this.pagesOfPostKey(uri));
      await Promise.all(now.filter((page) => !before.includes(page)).map((page) => this.add(page, entry, author)));
    } catch (error) {
      this.options.logger?.warn("own links: write failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Few people post here compared with a whole network, so each share is written at once. */
  private async add(page: string, entry: string, author: string): Promise<void> {
    const [people, pages, posts] = [this.peopleKey(this.window(), page), this.pagesKey(this.window()), this.postsKey(page)];
    await this.redis.pfadd(people, author);
    await this.redis.zadd(pages, await this.redis.pfcount(people), page);
    // One post an author: someone who shares a page over and over takes nobody else's place.
    const earlier = (await this.posts(page, POSTS_PER_PAGE)).filter((post) => post.author === author);
    await Promise.all(earlier.map((post) => this.redis.zrem(posts, entryOf(post.uri, author))));
    await this.redis.zadd(posts, this.now(), entry);
    await Promise.all([
      this.redis.expire(people, TTL_SECONDS),
      this.redis.expire(pages, TTL_SECONDS),
      this.redis.expire(posts, POSTS_SECONDS),
      this.redis.zremrangebyrank(pages, 0, -MAX_PAGES - 1),
      this.redis.zremrangebyrank(posts, 0, -POSTS_PER_PAGE - 1),
    ]);
  }

  /** How many people here shared each page in the last day. */
  async top(limit: number): Promise<{ page: string; people: number }[]> {
    const windows = Array.from({ length: WINDOWS }, (_, i) => this.window() - i);
    const listed = await Promise.all(windows.map((window) => this.redis.zrevrange(this.pagesKey(window), 0, MAX_PAGES - 1, "WITHSCORES")));
    const seen = new Map<string, number>();
    for (const flat of listed) for (let i = 0; i + 1 < flat.length; i += 2) seen.set(flat[i]!, (seen.get(flat[i]!) ?? 0) + (Number(flat[i + 1]) || 0));
    const most = [...seen].sort((a, b) => b[1] - a[1]).slice(0, limit * 2);
    const counted = await Promise.all(most.map(async ([page]) => ({ page, people: await this.redis.pfcount(...windows.map((window) => this.peopleKey(window, page))) })));
    return counted.sort((a, b) => b.people - a.people).slice(0, limit);
  }

  /** The newest posts here that link to a page, one an author. */
  async posts(page: string, limit: number): Promise<OwnLinkPost[]> {
    const flat = await this.redis.zrevrange(this.postsKey(page), 0, limit - 1, "WITHSCORES");
    return flat.filter((_, index) => index % 2 === 0).map((entry) => {
      const [uri, author] = JSON.parse(entry) as [string, string];
      return { uri, author };
    });
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private window(): number {
    return Math.floor(this.now() / WINDOW_MS);
  }

  private peopleKey(window: number, page: string): string {
    return `discovery:own-links:v1:${window}:people:${pageKey(page)}`;
  }

  private pagesKey(window: number): string {
    return `discovery:own-links:v1:${window}`;
  }

  private pagesOfPostKey(uri: string): string {
    return `discovery:own-link-pages:v1:${createHash("sha256").update(uri).digest("base64url")}`;
  }

  private postsKey(page: string): string {
    return `discovery:own-link-posts:v1:${pageKey(page)}`;
  }
}
