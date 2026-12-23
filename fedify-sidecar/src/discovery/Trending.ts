/**
 * What is trending across the networks this server reads, as one list.
 *
 * The networks are counted differently. ATProto is counted from everything the
 * connected relays send (RelayTagCounts); without those counts, from the index.
 * The fediverse is counted from public-content-v1, which holds what our relays
 * and follows brought in, and from what several large servers count
 * (FediverseTrends); the larger count stands. Added up, the bigger network would
 * bury the smaller one, so each is ranked on its own terms and the two orders are
 * then put together by place (rankTogether). A topic on both networks is one
 * entry, and doing well on both puts it first.
 *
 * A tag trends by how many different people used it in the last day compared
 * with its usual day, so one busy account can't make a trend and a tag that is
 * always busy doesn't stay on top. Bridged copies are left out of the counts.
 *
 * Each trend gets a category (Categories): from the hashtag itself, else from the
 * hashtags people post it with.
 *
 * Bluesky's own trends (app.bsky.unspecced.getTrends) are added after ours, as
 * an extra: the method is unspecced and may change or go, and then the list is
 * simply ours. DISCOVERY_BLUESKY_TRENDS=false leaves them out.
 */
import { excludeHashtagOnly } from "../search/queries/HashtagOnlyPosts.js";
import { hasSearchOptOutTag } from "../utils/searchConsent.js";
import { asArray, record, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import { CATEGORIZED_TAGS, categoryFromBluesky, categoryOf, type Category } from "./Categories.js";
import { rankTogether, topicKey } from "./CrossNetwork.js";
import type { FediverseTag, FediverseTrends } from "./FediverseTrends.js";
import { KeptList } from "./KeptList.js";
import type { RelayTagCount, RelayTagCounts } from "./RelayTagCounts.js";
import type { ContentSearch } from "./SuggestionService.js";

export const MAX_TRENDS = 25;
/** Trends worked out per refresh, so a category has some of its own. */
const POOL = 100;
const FRESH_MS = 10 * 60 * 1000;
const KEEP_SECONDS = 60 * 60;
const CANDIDATE_TAGS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const BASELINE_DAYS = 7;
const DEFAULT_MIN_PEOPLE = 3;
/** Bluesky's trends get at most this share of the list when ours could fill it. */
const EXTRA_SHARE = 0.2;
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
  category: Category | null;
  /** relays: counted by us, on either network. bluesky: Bluesky's own trends. */
  source: "relays" | "bluesky";
}

/** One network's count of a topic; `tag` is the spelling most people use there. */
interface NetworkTopic { tag: string; people: number; usual: number | null }

interface TagCount { tag: string; posts: number; ap: number; at: number }

const authorCounts = {
  // Bridgy's actors are ATProto accounts, counted there.
  ap: { filter: { bool: { must: [{ exists: { field: "author.apUri" } }], must_not: [{ prefix: { "author.apUri": "https://bsky.brid.gy/" } }] } }, aggs: { people: { cardinality: { field: "author.apUri" } } } },
  at: {
    filter: { bool: { must: [{ exists: { field: "author.did" } }], must_not: [{ exists: { field: "author.apUri" } }] } },
    aggs: { people: { cardinality: { field: "author.did" } } },
  },
};

/**
 * How strongly a tag trends: people today above its usual day, against how much a tag that size varies anyway.
 * Exported for tests.
 */
export function trendScore(people: number, usual: number): number {
  return (people - usual) / Math.sqrt(usual + 1);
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
      category: categoryFromBluesky(entry!["category"]),
      source: "bluesky",
    });
  }
  return out;
}

export class Trending {
  private readonly kept: KeptList<Trend[]>;
  private readonly blocked: ReadonlySet<string>;

  constructor(private readonly deps: {
    content: ContentSearch;
    contentIndex?: string;
    cache: DiscoveryCache;
    /** ATProto hashtags across everything the relays send; left out, ATProto is counted from the index. */
    relayTags?: Pick<RelayTagCounts, "top"> | null;
    /** What large fediverse servers count; left out, the fediverse is counted from the index alone. */
    fediverse?: Pick<FediverseTrends, "tags"> | null;
    /** Reads Bluesky's trends; left out, the list is ours alone. */
    blueskyTrends?: AppViewGet | null;
    minPeople?: number;
    blockedTags?: string[];
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.blocked = new Set([...ADULT_TAGS, ...(deps.blockedTags ?? [])].map(topicKey));
    this.kept = new KeptList({
      cache: deps.cache,
      key: "discovery:trending:v3",
      freshMs: FRESH_MS,
      keepSeconds: KEEP_SECONDS,
      build: () => this.read(),
      ...(deps.now ? { now: deps.now } : {}),
      onError: (error) => this.warn("refresh", error),
    });
  }

  /** The trends now, best first, of one category when asked. Throws only when neither source answers. */
  async list(limit: number, category: Category | null = null): Promise<Trend[]> {
    const size = Math.max(1, Math.min(MAX_TRENDS, Math.floor(limit) || 10));
    const all = await this.kept.get();
    return mix(category ? all.filter((trend) => trend.category === category) : all, size);
  }

  private async read(): Promise<{ value: Trend[]; complete: boolean }> {
    const [ours, extra] = await Promise.allSettled([
      this.counted(),
      this.deps.blueskyTrends ? this.deps.blueskyTrends("app.bsky.unspecced.getTrends", { limit: "10" }).then(parseBlueskyTrends) : Promise.resolve([]),
    ]);
    if (ours.status === "rejected") this.warn("index", ours.reason);
    if (extra.status === "rejected") this.warn("bluesky", extra.reason);
    if (ours.status === "rejected" && (extra.status === "rejected" || extra.value.length === 0)) throw new Error("trends unavailable");
    const mine = ours.status === "fulfilled" ? ours.value : [];
    const known = new Map(mine.map((trend) => [topicKey(trend.name), trend]));
    const others: Trend[] = [];
    for (const trend of extra.status === "fulfilled" ? extra.value : []) {
      if (this.isBlocked(trend.tag ?? trend.name)) continue;
      const same = known.get(topicKey(trend.name));
      if (!same) {
        known.set(topicKey(trend.name), trend);
        others.push({ ...trend, category: trend.category ?? categoryOf([topicKey(trend.name)]) });
        continue;
      }
      // The same topic is shown once: ours, now known to be on Bluesky's network too.
      if (same.source === "relays" && !same.networks.includes("at")) same.networks.push("at");
      same.category ??= trend.category;
    }
    return { value: [...mine, ...others], complete: ours.status === "fulfilled" && extra.status === "fulfilled" };
  }

  private isBlocked(tag: string): boolean {
    return this.blocked.has(topicKey(tag)) || hasSearchOptOutTag([tag]);
  }

  private warn(source: string, error: unknown): void {
    this.deps.logger?.warn("discovery: trends could not be read", {
      source, error: error instanceof Error ? error.message : String(error),
    });
  }

  private async counted(): Promise<Trend[]> {
    const now = (this.deps.now ?? Date.now)();
    const [indexed, relayed, served] = await Promise.all([
      this.count(now - DAY_MS, now + 5 * 60_000, null),
      (this.deps.relayTags?.top(CANDIDATE_TAGS) ?? Promise.resolve([])).catch((error): RelayTagCount[] => {
        this.warn("relay hashtag counts", error);
        return [];
      }),
      (this.deps.fediverse?.tags() ?? Promise.resolve([])).catch((error): FediverseTag[] => {
        this.warn("fediverse servers", error);
        return [];
      }),
    ]);
    if (!indexed.length && !relayed.length && !served.length) return [];
    const week = indexed.length
      ? new Map((await this.count(now - (BASELINE_DAYS + 1) * DAY_MS, now - DAY_MS, indexed.map((entry) => entry.tag))).map((entry) => [entry.tag, entry]))
      : new Map<string, TagCount>();

    const fediverse = this.topics([
      ...indexed.filter((entry) => entry.ap > 0)
        .map((entry) => ({ tag: entry.tag, people: entry.ap, usual: (week.get(entry.tag)?.ap ?? 0) / BASELINE_DAYS })),
      ...served,
    ]);
    const atproto = this.topics([
      ...indexed.filter((entry) => entry.at > 0)
        .map((entry) => ({ tag: entry.tag, people: entry.at, usual: (week.get(entry.tag)?.at ?? 0) / BASELINE_DAYS })),
      ...relayed,
    ]);
    const minPeople = this.deps.minPeople ?? DEFAULT_MIN_PEOPLE;
    const enough = (key: string) => (fediverse.get(key)?.people ?? 0) + (atproto.get(key)?.people ?? 0) >= minPeople;
    // What rises on either network goes first; what is only busy, or has nothing to be compared with, after it.
    const order = (rising: boolean) => rankTogether(...[fediverse, atproto].map((topics) => [...topics]
      .map(([key, topic]) => ({ key, people: topic.people, score: topic.usual === null ? 0 : trendScore(topic.people, topic.usual) }))
      .filter((entry) => enough(entry.key) && (entry.score > 0) === rising)
      .sort((a, b) => b.score - a.score || b.people - a.people || a.key.localeCompare(b.key))
      .map((entry) => entry.key)));

    const postsOf = new Map(indexed.map((entry) => [entry.tag, entry.posts]));
    // The relays and the servers count people; how many posts that was is not known.
    const countedElsewhere = new Set([...relayed, ...served].map((entry) => topicKey(entry.tag)));
    const trends = [...new Set([...order(true), ...order(false)])].slice(0, POOL).map((key): Trend => {
      const ap = fediverse.get(key);
      const at = atproto.get(key);
      const tag = (at?.people ?? 0) > (ap?.people ?? 0) ? at!.tag : ap!.tag;
      return {
        name: `#${tag}`,
        tag,
        people: (ap?.people ?? 0) + (at?.people ?? 0),
        posts: countedElsewhere.has(key) ? null : postsOf.get(tag) ?? null,
        networks: [...(ap ? ["ap" as const] : []), ...(at ? ["at" as const] : [])],
        category: categoryOf([tag, key]),
        source: "relays",
      };
    });
    await this.categorize(trends, now).catch((error) => this.warn("categories", error));
    return trends;
  }

  /** One network's topics by key: the spelling, and the source, with the most people. Counts are not added up: they overlap. */
  private topics(counts: NetworkTopic[]): Map<string, NetworkTopic> {
    const topics = new Map<string, NetworkTopic>();
    for (const topic of counts) {
      const key = topicKey(topic.tag);
      if (!key || this.isBlocked(topic.tag)) continue;
      const known = topics.get(key);
      if (!known || topic.people > known.people) topics.set(key, topic);
    }
    return topics;
  }

  /** Gives trends whose hashtag says no category that of the hashtags posted with them in the last week. */
  private async categorize(trends: Trend[], now: number): Promise<void> {
    const open = trends.filter((trend) => trend.tag && !trend.category);
    if (!open.length) return;
    const tags = open.map((trend) => trend.tag!);
    const response = await this.deps.content.search({
      index: this.deps.contentIndex ?? "public-content-v1",
      body: {
        size: 0,
        timeout: "3s",
        query: {
          bool: {
            filter: [
              { terms: { tags } },
              { terms: { tags: CATEGORIZED_TAGS } },
              { term: { isDeleted: false } },
              { range: { createdAt: { gte: new Date(now - BASELINE_DAYS * DAY_MS).toISOString() } } },
            ],
            must_not: excludeHashtagOnly,
          },
        },
        aggs: {
          tags: {
            terms: { field: "tags", size: tags.length, include: tags },
            aggs: { beside: { terms: { field: "tags", size: 20, include: CATEGORIZED_TAGS } } },
          },
        },
      },
    });
    const beside = new Map<string, [string, number][]>();
    for (const raw of asArray(response.body?.aggregations?.tags?.buckets)) {
      const bucket = record(raw) as any;
      // One post says little.
      if (typeof bucket?.key !== "string" || !(Number(bucket.doc_count) >= 2)) continue;
      beside.set(bucket.key, asArray(bucket.beside?.buckets).map((item: any) => [String(item?.key), Number(item?.doc_count) || 0]));
    }
    for (const trend of open) trend.category = categoryOf(beside.get(trend.tag!) ?? []);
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
        aggs: { tags: { terms: { field: "tags", size: only ? only.length : CANDIDATE_TAGS, ...(only ? { include: only } : {}) }, aggs: authorCounts } },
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
  const extra = all.filter((trend) => trend.source === "bluesky");
  const places = Math.min(extra.length, Math.max(Math.floor(size * EXTRA_SHARE), size - ours.length));
  return [...ours.slice(0, size - places), ...extra.slice(0, places)];
}
