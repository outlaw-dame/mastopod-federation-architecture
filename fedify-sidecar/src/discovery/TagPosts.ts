/**
 * Posts for a hashtag someone opens, or that is about to be listed.
 *
 * Hashtags are counted across everything the relays send and what large servers
 * report, while only posts somebody here has a use for are stored. So a tag can
 * trend with none of its posts here. This finds the addresses of recent ones:
 *  - ATProto: the newest the relays sent (RelayTagPosts).
 *  - The fediverse: the public timeline for the tag on the servers whose trends
 *    are read (FediverseTrends), asked a few at a time.
 *  - PeerTube: its search across servers (ClipVideos).
 * and has a few of each read from their authors' own servers and passed on to
 * search and the app, as popular posts are.
 *
 * Only by authors who pass the consent check suggestions use, and whom this
 * server's moderation doesn't refuse; at most one post an author. Bounded: a tag
 * is looked up once per COOLDOWN_SECONDS, and all lookups together take in at
 * most POSTS_PER_HOUR posts. Servers are sent the hashtag only.
 */
import { hasSearchOptOutTag } from "../utils/searchConsent.js";
import { normalizeHashtag } from "../utils/hashtags.js";
import type { AccountConsentChecker } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import type { ClipVideos } from "./ClipVideos.js";
import type { FediverseTrends } from "./FediverseTrends.js";
import type { PopularPost } from "./PopularPosts.js";
import type { ContentSearch } from "./SuggestionService.js";
import type { RelayTagPosts } from "./RelayTagPosts.js";

/** Posts taken in per network for one lookup. */
const PER_NETWORK = 10;
/** Of its videos, fewer: they are often from years ago. */
const VIDEOS = 5;
const CANDIDATES = 20;
const POSTS_PER_HOUR = 800;
/** Of those, kept for tags someone opens: listing many tags never uses them up. */
const KEPT_FOR_OPENED = 100;
const COOLDOWN_SECONDS = 10 * 60;
/** A listed tag that got enough posts for a first screen isn't looked up for the list again for this long; one that got fewer, for less. */
const WARM_SECONDS = 2 * 60 * 60;
const THIN_SECONDS = 30 * 60;
const ENOUGH = 5;
const CONCURRENCY = 4;
const TAGS_AT_ONCE = 3;
export const MAX_WARM_TAGS = 50;

export interface TagPostsRedis {
  exists(key: string): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ex: "EX", seconds: number, nx?: "NX"): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
}

type Found = { protocol: "ap" | "at"; uri: string; author: string };

/** The hashtag as it is kept, without #; null when it can't be one or asks not to be searched. Exported for tests. */
export function tagToOpen(value: unknown): string | null {
  const tag = typeof value === "string" ? normalizeHashtag(value, { allowMissingHash: true }) : null;
  return tag && [...tag].length <= 64 && !hasSearchOptOutTag([tag]) ? tag : null;
}

export class TagPosts {
  private readonly running = new Map<string, Promise<number>>();

  constructor(private readonly deps: {
    redis: TagPostsRedis;
    relayPosts?: Pick<RelayTagPosts, "newest"> | null;
    fediverse?: Pick<FediverseTrends, "tagged"> | null;
    videos?: Pick<ClipVideos, "tagged"> | null;
    /** Our public index, for posts made on our own Pods, in any app. */
    content?: ContentSearch | null;
    consent: Pick<AccountConsentChecker, "checkActor" | "checkDid">;
    screen?: ProfileScreen;
    /** Has a post read from its author's server and passed on; true when it was. */
    bring: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    budgetMs?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** Takes in recent posts with a hashtag; how many. 0 when it was looked up lately. */
  open(tag: string): Promise<number> {
    return this.run(tag, POSTS_PER_HOUR);
  }

  private run(tag: string, hourLimit: number): Promise<number> {
    const known = this.running.get(tag);
    if (known) return known;
    const run = this.lookUp(tag, hourLimit).catch((error) => {
      this.warn(tag, error);
      return 0;
    }).finally(() => this.running.delete(tag));
    this.running.set(tag, run);
    return run;
  }

  /** Looks up several tags, a few at a time, so they have posts before anyone opens them. */
  async warm(tags: readonly string[]): Promise<void> {
    const waiting = [...new Set(tags)].slice(0, MAX_WARM_TAGS);
    await Promise.all(Array.from({ length: TAGS_AT_ONCE }, async () => {
      for (let tag = waiting.shift(); tag !== undefined; tag = waiting.shift()) {
        const key = `discovery:tag-posts:warm:v1:${tag}`;
        try {
          if (await this.deps.redis.exists(key)) continue;
          const taken = await this.run(tag, POSTS_PER_HOUR - KEPT_FOR_OPENED);
          if (taken) await this.deps.redis.set(key, "1", "EX", taken >= ENOUGH ? WARM_SECONDS : THIN_SECONDS);
        } catch (error) {
          this.warn(tag, error);
        }
      }
    }));
  }

  private async lookUp(tag: string, hourLimit: number): Promise<number> {
    const claimed = await this.deps.redis.set(`discovery:tag-posts:asked:v1:${tag}`, "1", "EX", COOLDOWN_SECONDS, "NX");
    if (claimed !== "OK") return 0;
    const budget = this.deps.budgetMs ?? 6000;
    const deadline = this.now() + budget;
    // Each on its own: a source that is slow to answer never holds up what the others found.
    const taken = await Promise.all([
      async () => ((await this.deps.relayPosts?.newest(tag, CANDIDATES)) ?? [])
        .map((uri): Found => ({ protocol: "at", uri, author: uri.split("/")[2]! })),
      () => this.onOurPods(tag),
      async () => ((await this.deps.fediverse?.tagged(tag, CANDIDATES)) ?? [])
        .map((post): Found => ({ protocol: "ap", uri: post.uri, author: post.actorUri })),
      async () => ((await this.deps.videos?.tagged(tag, VIDEOS)) ?? [])
        .map((video): Found => ({ protocol: "ap", uri: video.uri, author: video.actorUri })),
    ].map(async (read) => this.take(await this.found(tag, read, budget), deadline, hourLimit)));
    return taken.reduce((sum, count) => sum + count, 0);
  }

  /** The newest posts with the hashtag by accounts of our own Pods: no relay or other server need have them. */
  private async onOurPods(tag: string): Promise<Found[]> {
    const response = await this.deps.content?.search({
      index: "public-content-v1",
      body: {
        size: CANDIDATES,
        timeout: "2s",
        _source: ["ap.objectUri", "author.apUri"],
        query: { bool: {
          filter: [{ term: { tags: tag } }, { term: { sourceKind: "local" } }, { term: { isDeleted: false } }, { exists: { field: "ap.objectUri" } },
            { range: { createdAt: { gte: new Date(this.now() - 7 * 24 * 60 * 60 * 1000).toISOString() } } }],
        } },
        sort: [{ createdAt: "desc" }],
      },
    });
    const hits: any[] = response?.body?.hits?.hits ?? [];
    return hits.flatMap(({ _source: doc }) => typeof doc?.ap?.objectUri === "string" && typeof doc?.author?.apUri === "string"
      ? [{ protocol: "ap" as const, uri: doc.ap.objectUri, author: doc.author.apUri }] : []);
  }

  /** What a source found, one an author; nothing when it fails or takes longer than `withinMs`. */
  private async found(tag: string, read: () => Promise<Found[]>, withinMs: number): Promise<Found[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const authors = new Set<string>();
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no answer in time")), withinMs); });
      return (await Promise.race([read(), late])).filter(({ author }) => !authors.has(author) && Boolean(authors.add(author)));
    } catch (error) {
      this.warn(tag, error);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  private async take(posts: Found[], deadline: number, hourLimit: number): Promise<number> {
    let taken = 0;
    let started = 0;
    let next = 0;
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      while (next < posts.length && started < PER_NETWORK && this.now() < deadline) {
        const post = posts[next++]!;
        if (!(await this.mayShow(post)) || started >= PER_NETWORK) continue;
        started += 1;
        if (!(await this.room(hourLimit))) return;
        if (await this.deps.bring(post).catch(() => false)) taken += 1;
        else started -= 1;
      }
    }));
    return taken;
  }

  private async mayShow({ protocol, author }: Found): Promise<boolean> {
    if (await screenRefuses(this.deps.screen, author, this.deps.logger)) return false;
    const answer = await (protocol === "at" ? this.deps.consent.checkDid(author) : this.deps.consent.checkActor(author)).catch(() => null);
    return answer?.ok === true;
  }

  /** Whether this hour still has room for a post, taking the place when so. */
  private async room(hourLimit: number): Promise<boolean> {
    const key = `discovery:tag-posts:hour:v1:${Math.floor(this.now() / 3_600_000)}`;
    if (Number((await this.deps.redis.get(key)) ?? 0) >= hourLimit) return false;
    const count = await this.deps.redis.incr(key);
    if (count === 1) await this.deps.redis.expire(key, 2 * 3600);
    return count <= hourLimit;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private warn(tag: string, error: unknown): void {
    this.deps.logger?.warn("discovery: a hashtag's posts could not be read", { tag, error: error instanceof Error ? error.message : String(error) });
  }
}
