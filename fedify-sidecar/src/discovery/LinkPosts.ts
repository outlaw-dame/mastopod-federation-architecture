/**
 * Who is talking about a web page: recent posts that link to it, on both networks.
 *  - ATProto: the newest the relays sent (RelayTagPosts, kept by page).
 *  - The fediverse: what the servers whose trends are read list for it (FediverseTrends.sharing), which is only pages that
 *    trend there and only people who agreed to be discovered.
 *
 * As with a hashtag's posts (TagPosts): only by authors who pass the consent check and whom this server's moderation
 * doesn't refuse, one post an author, each read from its author's own server and passed on to the app. The answer is the
 * addresses that were. Bounded: a page is looked up once per FRESH_SECONDS for everyone who asks, and all lookups
 * together take in at most POSTS_PER_HOUR posts. Servers are sent the page's address only.
 */
import { createHash } from "node:crypto";
import type { AccountConsentChecker } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { FediverseTrends } from "./FediverseTrends.js";
import type { PopularPost } from "./PopularPosts.js";
import type { RelayTagPosts } from "./RelayTagPosts.js";
import { pageOf, pagesInBlocks } from "./SharedLinks.js";
import type { TagPostsRedis } from "./TagPosts.js";

const PER_NETWORK = 15;
const CANDIDATES = 30;
const CONCURRENCY = 4;
const POSTS_PER_HOUR = 600;
const FRESH_SECONDS = 3 * 60;
/** Posts found earlier stay in the answer this long after the page was last looked up. */
const KEEP_SECONDS = 24 * 60 * 60;
const MAX_KEPT = 60;

export interface LinkPost { protocol: "ap" | "at"; uri: string }
type Found = LinkPost & { author: string };

/** The short name a page is kept under. */
export const pageKey = (page: string): string => createHash("sha256").update(page).digest("base64url").slice(0, 27);

/** How RelayTagPosts keeps posts by the pages they link to. */
export const POSTS_BY_PAGE = {
  prefix: "discovery:relay-link-posts:v1",
  minPosts: 3,
  maxKeys: 5000,
  keysOf: (blocks: Uint8Array): string[] => pagesInBlocks(blocks).map(pageKey),
};

export class LinkPosts {
  private readonly running = new Map<string, Promise<LinkPost[]>>();

  constructor(private readonly deps: {
    redis: TagPostsRedis;
    relayPosts?: Pick<RelayTagPosts, "newest"> | null;
    fediverse?: Pick<FediverseTrends, "sharing"> | null;
    consent: Pick<AccountConsentChecker, "checkActor" | "checkDid">;
    screen?: ProfileScreen;
    /** Has a post read from its author's server and passed on; true when it was. */
    bring: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    budgetMs?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Posts that link to a page, those found last first. */
  async open(address: string): Promise<LinkPost[]> {
    const page = pageOf(address);
    if (!page) return [];
    const known = this.running.get(page);
    if (known) return known;
    const run = this.lookUp(page, address).finally(() => this.running.delete(page));
    this.running.set(page, run);
    return run;
  }

  private async lookUp(page: string, address: string): Promise<LinkPost[]> {
    const key = `discovery:link-posts:v1:${pageKey(page)}`;
    const kept = await this.kept(key);
    if ((await this.deps.redis.set(`${key}:asked`, "1", "EX", FRESH_SECONDS, "NX")) !== "OK") return kept;
    const deadline = this.now() + (this.deps.budgetMs ?? 6000);
    const have = new Set(kept.map(({ uri }) => uri));
    const [at, ap] = await Promise.all([
      this.found(async () => ((await this.deps.relayPosts?.newest(pageKey(page), CANDIDATES)) ?? [])
        .map((uri): Found => ({ protocol: "at", uri, author: uri.split("/")[2]! }))),
      this.found(async () => ((await this.deps.fediverse?.sharing(page, address, CANDIDATES)) ?? [])
        .map((post): Found => ({ protocol: "ap", uri: post.uri, author: post.actorUri }))),
    ]);
    const taken = await Promise.all([at, ap].map((posts) => this.take(posts.filter(({ uri }) => !have.has(uri)), deadline)));
    const all = [...taken.flat(), ...kept].slice(0, MAX_KEPT);
    if (all.length) await this.deps.redis.set(key, JSON.stringify(all), "EX", KEEP_SECONDS).catch(() => undefined);
    return all;
  }

  private async kept(key: string): Promise<LinkPost[]> {
    try {
      const posts: unknown = JSON.parse((await this.deps.redis.get(key)) ?? "[]");
      return Array.isArray(posts) ? posts as LinkPost[] : [];
    } catch {
      return [];
    }
  }

  private async found(read: () => Promise<Found[]>): Promise<Found[]> {
    try {
      const authors = new Set<string>();
      return (await read()).filter(({ author }) => !authors.has(author) && Boolean(authors.add(author)));
    } catch (error) {
      this.deps.logger?.warn("discovery: posts about a page could not be read", { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  private async take(posts: Found[], deadline: number): Promise<LinkPost[]> {
    const taken = new Map<number, LinkPost>();
    let started = 0;
    let next = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < posts.length && started < PER_NETWORK && this.now() < deadline) {
        const place = next++;
        const { author, ...post } = posts[place]!;
        if (!(await this.mayShow(post.protocol, author)) || started >= PER_NETWORK) continue;
        started += 1;
        if (!(await this.room())) return;
        if (await this.deps.bring(post).catch(() => false)) taken.set(place, post);
        else started -= 1;
      }
    }));
    return [...taken].sort(([a], [b]) => a - b).map(([, post]) => post);
  }

  private async mayShow(protocol: "ap" | "at", author: string): Promise<boolean> {
    if (await screenRefuses(this.deps.screen, author, this.deps.logger)) return false;
    const answer = await (protocol === "at" ? this.deps.consent.checkDid(author) : this.deps.consent.checkActor(author)).catch(() => null);
    return answer?.ok === true;
  }

  /** Whether this hour still has room for a post, taking the place when so. */
  private async room(): Promise<boolean> {
    const key = `discovery:link-posts:hour:v1:${Math.floor(this.now() / 3_600_000)}`;
    const count = await this.deps.redis.incr(key);
    if (count === 1) await this.deps.redis.expire(key, 2 * 3600);
    return count <= POSTS_PER_HOUR;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
