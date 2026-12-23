/**
 * Trending hashtags across the networks this server reads.
 *
 * Counted from public-content-v1, which holds what every connected ATProto
 * relay and every ActivityPub relay brought in, once per post however many
 * relays carried it. Relays can't be asked what is trending, and the intake is
 * filtered and sampled, so these are trends in what Paper sees, not totals for
 * the networks.
 *
 * A tag trends by how many different people used it in the last day, and by how
 * far that is above its usual week, so one busy account can't make a trend and
 * a tag that is always busy doesn't stay on top.
 *
 * Bluesky's own trends (app.bsky.unspecced.getTrends) are added after ours, as
 * an extra: the method is unspecced and may change or go, and then the list is
 * simply ours. DISCOVERY_BLUESKY_TRENDS=false leaves them out.
 */
import { excludeHashtagOnly } from "../search/queries/HashtagOnlyPosts.js";
import { hasSearchOptOutTag } from "../utils/searchConsent.js";
import { asArray, record, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import type { ContentSearch } from "./SuggestionService.js";

export const MAX_TRENDS = 25;
const CACHE_KEY = "discovery:trending:v1";
const TTL_SECONDS = 10 * 60;
const CANDIDATE_TAGS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const BASELINE_DAYS = 7;
const DEFAULT_MIN_PEOPLE = 3;
/** Bluesky's trends get at most this share of the list when ours could fill it. */
const EXTRA_SHARE = 0.4;
/** Not shown as trends; still found by searching for them. */
const ADULT_TAGS = ["nsfw", "porn", "nude", "nudes", "nudity", "sex", "xxx", "hentai", "onlyfans", "nsfwart", "adult", "18plus"];

export interface Trend {
  /** What to show: "#tag", or a topic's name. */
  name: string;
  /** The hashtag, lower case without #; null for a topic that is not one. */
  tag: string | null;
  /** Different people posting it in the last day, as this server sees it; null when the source doesn't say. */
  people: number | null;
  posts: number | null;
  networks: ("ap" | "at")[];
  source: "relays" | "bluesky";
}

interface TagCount { tag: string; posts: number; ap: number; at: number }

const authorCounts = {
  ap: { filter: { exists: { field: "author.apUri" } }, aggs: { people: { cardinality: { field: "author.apUri" } } } },
  at: {
    filter: { bool: { must: [{ exists: { field: "author.did" } }], must_not: [{ exists: { field: "author.apUri" } }] } },
    aggs: { people: { cardinality: { field: "author.did" } } },
  },
};

/** How strongly a tag trends: people today, raised by how far they are above a usual day. Exported for tests. */
export function trendScore(people: number, weekPeople: number): number {
  const lift = Math.min(20, (people + 1) / (weekPeople / BASELINE_DAYS + 1));
  return people * Math.log2(1 + lift);
}

/** Bluesky's trends to ours. Exported for tests. */
export function parseBlueskyTrends(body: unknown): Trend[] {
  const out: Trend[] = [];
  for (const raw of asArray(record(body)?.["trends"])) {
    const entry = record(raw);
    const label = entry?.["displayName"] ?? entry?.["topic"];
    if (typeof label !== "string") continue;
    const name = label.replace(/\s+/gu, " ").trim().slice(0, 100);
    if (!name) continue;
    const posts = entry!["postCount"];
    out.push({
      name,
      tag: /^#[\p{L}\p{N}_]{1,100}$/u.test(name) ? name.slice(1).toLowerCase() : null,
      people: null,
      posts: typeof posts === "number" && Number.isFinite(posts) && posts >= 0 ? Math.floor(posts) : null,
      networks: ["at"],
      source: "bluesky",
    });
  }
  return out;
}

export class Trending {
  private pending: Promise<Trend[]> | null = null;
  private readonly blocked: ReadonlySet<string>;

  constructor(private readonly deps: {
    content: ContentSearch;
    contentIndex?: string;
    cache: DiscoveryCache;
    /** Reads Bluesky's trends; left out, the list is ours alone. */
    blueskyTrends?: AppViewGet | null;
    minPeople?: number;
    blockedTags?: string[];
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.blocked = new Set([...ADULT_TAGS, ...(deps.blockedTags ?? [])].map((tag) => tag.replace(/^#/u, "").toLowerCase()));
  }

  /** The trends now, best first. Throws only when neither source answers. */
  async list(limit: number): Promise<Trend[]> {
    const size = Math.max(1, Math.min(MAX_TRENDS, Math.floor(limit) || 10));
    const kept = await this.deps.cache.get(CACHE_KEY).catch(() => null);
    if (kept) {
      try { return mix(JSON.parse(kept) as Trend[], size); } catch { /* count again */ }
    }
    // One count at a time, however many people open the page together.
    this.pending ??= this.read().finally(() => { this.pending = null; });
    return mix(await this.pending, size);
  }

  private async read(): Promise<Trend[]> {
    const [ours, extra] = await Promise.allSettled([
      this.fromIndex(),
      this.deps.blueskyTrends ? this.deps.blueskyTrends("app.bsky.unspecced.getTrends", { limit: "10" }).then(parseBlueskyTrends) : Promise.resolve([]),
    ]);
    for (const [source, answer] of [["index", ours], ["bluesky", extra]] as const) {
      if (answer.status === "rejected") {
        this.deps.logger?.warn("discovery: trends could not be read", {
          source, error: answer.reason instanceof Error ? answer.reason.message : String(answer.reason),
        });
      }
    }
    if (ours.status === "rejected" && (extra.status === "rejected" || extra.value.length === 0)) throw new Error("trends unavailable");
    const all = [
      ...(ours.status === "fulfilled" ? ours.value : []),
      ...(extra.status === "fulfilled" ? extra.value.filter((trend) => !this.isBlocked(trend.tag ?? trend.name)) : []),
    ];
    if (ours.status === "fulfilled" && extra.status === "fulfilled") {
      await this.deps.cache.set(CACHE_KEY, JSON.stringify(all), "EX", TTL_SECONDS).catch(() => undefined);
    }
    return all;
  }

  private isBlocked(tag: string): boolean {
    return this.blocked.has(tag.toLowerCase()) || hasSearchOptOutTag([tag]);
  }

  private async fromIndex(): Promise<Trend[]> {
    const now = (this.deps.now ?? Date.now)();
    const today = await this.count(now - DAY_MS, now + 5 * 60_000, null);
    const minPeople = this.deps.minPeople ?? DEFAULT_MIN_PEOPLE;
    const busy = today.filter((entry) => entry.ap + entry.at >= minPeople && !this.isBlocked(entry.tag));
    if (!busy.length) return [];
    const week = new Map((await this.count(now - (BASELINE_DAYS + 1) * DAY_MS, now - DAY_MS, busy.map((entry) => entry.tag)))
      .map((entry) => [entry.tag, entry.ap + entry.at]));
    return busy
      .map((entry) => ({ entry, score: trendScore(entry.ap + entry.at, week.get(entry.tag) ?? 0) }))
      .sort((a, b) => b.score - a.score || a.entry.tag.localeCompare(b.entry.tag))
      .slice(0, MAX_TRENDS)
      .map(({ entry }) => ({
        name: `#${entry.tag}`,
        tag: entry.tag,
        people: entry.ap + entry.at,
        posts: entry.posts,
        networks: [...(entry.ap ? ["ap" as const] : []), ...(entry.at ? ["at" as const] : [])],
        source: "relays" as const,
      }));
  }

  private async count(from: number, to: number, only: string[] | null): Promise<TagCount[]> {
    const response = await this.deps.content.search({
      index: this.deps.contentIndex ?? "public-content-v1",
      body: {
        size: 0,
        timeout: "4s",
        query: {
          bool: {
            filter: [
              only ? { terms: { tags: only } } : { exists: { field: "tags" } },
              { term: { isDeleted: false } },
              { range: { createdAt: { gte: new Date(from).toISOString(), lt: new Date(to).toISOString() } } },
            ],
            must_not: excludeHashtagOnly,
          },
        },
        aggs: { tags: { terms: { field: "tags", size: CANDIDATE_TAGS, ...(only ? { include: only } : {}) }, aggs: authorCounts } },
      },
    });
    if (response.body?.timed_out === true) throw new Error("trend count timed out");
    return asArray(response.body?.aggregations?.tags?.buckets).flatMap((raw) => {
      const bucket = record(raw) as any;
      if (typeof bucket?.key !== "string") return [];
      return [{
        tag: bucket.key,
        posts: Number(bucket.doc_count) || 0,
        ap: Number(bucket.ap?.people?.value) || 0,
        at: Number(bucket.at?.people?.value) || 0,
      }];
    });
  }
}

/** Ours first, then Bluesky's in the places kept for them, or in any ours leave free. */
function mix(all: Trend[], size: number): Trend[] {
  const ours = all.filter((trend) => trend.source === "relays");
  const known = new Set(ours.slice(0, size).map((trend) => trend.name.replace(/^#/u, "").toLowerCase()));
  const extra = all.filter((trend) => trend.source === "bluesky" && !known.has(trend.name.replace(/^#/u, "").toLowerCase()));
  const places = Math.min(extra.length, Math.max(Math.floor(size * EXTRA_SHARE), size - ours.length));
  return [...ours.slice(0, size - places), ...extra.slice(0, places)];
}
