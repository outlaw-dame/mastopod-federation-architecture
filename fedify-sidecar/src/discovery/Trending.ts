/**
 * What is trending across the networks this server reads, as one list.
 *
 * The networks are counted differently. ATProto is counted from everything the
 * connected relays send (RelayTagCounts); without those counts, from the index.
 * The fediverse is counted from public-content-v1, which holds what our relays
 * and follows brought in, and from what several large servers count
 * (FediverseTrends); the larger count stands. Those servers see few of the people
 * on our own Pods, whatever app they post with, so these are added to their counts.
 * Added up, the bigger network would
 * bury the smaller one, so each is ranked on its own terms and the two orders are
 * then put together by place (rankTogether). A topic on both networks is one
 * entry, and doing well on both puts it first.
 *
 * Two lists come out, because they answer different questions:
 *  - trending (list): only what clearly rises, by how many different people used
 *    it in the last day compared with its usual day (clearRise). One busy account
 *    can't make a trend, a tag that is always busy isn't one, and a tag there is
 *    nothing to compare with isn't one yet.
 *  - popular (popular): the hashtags most people use now, rising or not.
 * Bridged copies are left out of the counts.
 *
 * Our own index only knows the servers we read, so its usual level is raised by
 * as much as the index grew: a new relay is not a surge.
 *
 * A reader's own languages come first when the app names them (Languages).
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
import { languageCodes, mainLanguages, readersFirst } from "./Languages.js";
import { KeptList } from "./KeptList.js";
import type { RelayTagCount, RelayTagCounts } from "./RelayTagCounts.js";
import { UNCOUNTED_PEOPLE } from "./RelayTagCounts.js";
import type { ContentSearch } from "./SuggestionService.js";
import type { TopicModel } from "./TopicModel.js";

export const MAX_TRENDS = 25;
/** Trends worked out per refresh, so a category has some of its own. */
const POOL = 100;
const FRESH_MS = 10 * 60 * 1000;
/** Working them out takes seconds, so older ones are shown, for this long at most, while new ones are made. */
const KEEP_SECONDS = 12 * 60 * 60;
const WORTH_KEEPING = 10;
const CANDIDATE_TAGS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const BASELINE_DAYS = 7;
/** As Mastodon asks before a hashtag trends. */
const DEFAULT_MIN_PEOPLE = 5;
/** From this many times the usual day a rise is called hot. */
const HOT_FACTOR = 5;
/** A rise is this many times the usual day... */
const RISE_FACTOR = 2;
/** ...and further above it than a tag that size varies by itself. */
const MIN_RISE_SCORE = 2;
/** Bluesky's trends get at most this share of the list when ours could fill it. */
const EXTRA_SHARE = 0.2;
/** Posts read to tell what a hashtag is about. */
const POSTS_PER_TAG = 5;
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
  /** The languages most people post it in; empty when not known. */
  langs: string[];
  /** On what rises. new: hardly anyone used it in the week before. hot: many times its usual day. */
  pace?: "new" | "hot";
}

interface TrendLists { trending: Trend[]; popular: Trend[] }

/** One network's count of a topic; `tag` is the spelling most people use there. */
interface NetworkTopic { tag: string; people: number; usual: number | null; langs?: string[]; /** The usual day can have had this many people without the count saying so. */ unseen?: number }

/** `ours`: those of `ap` who are on a Pod here. */
interface TagCount { tag: string; posts: number; ap: number; ours: number; at: number; langs: [string, number][] }
/** People using any hashtag in a day; null when the index didn't say. */
interface Everyone { ap: number | null; at: number | null }

const authorCounts = {
  // Bridgy's actors are ATProto accounts, counted there.
  ap: { filter: { bool: { must: [{ exists: { field: "author.apUri" } }], must_not: [{ prefix: { "author.apUri": "https://bsky.brid.gy/" } }] } }, aggs: { people: { cardinality: { field: "author.apUri" } } } },
  ours: { filter: { bool: { must: [{ exists: { field: "author.apUri" } }, { term: { sourceKind: "local" } }] } }, aggs: { people: { cardinality: { field: "author.apUri" } } } },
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

/** Whether a tag clearly rises: at least twice its usual day, and by more than chance. Exported for tests. */
export function clearRise(people: number, usual: number | null): boolean {
  return usual !== null && people >= usual * RISE_FACTOR && trendScore(people, usual) >= MIN_RISE_SCORE;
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
      langs: [],
    });
  }
  return out;
}

const tagTopicKey = (tag: string): string => `tag ${tag.toLowerCase()}`;

export class Trending {
  private readonly kept: KeptList<TrendLists>;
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
    /** Told the hashtags of new lists, first the most likely to be shown, so posts with them can be taken in (TagPosts). */
    onListed?: (tags: string[]) => void;
    /** Sorts hashtags that say no category, by the posts they are on, behind the list. */
    topics?: Pick<TopicModel, "known" | "sort" | "keep"> | null;
    minPeople?: number;
    blockedTags?: string[];
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.blocked = new Set([...ADULT_TAGS, ...(deps.blockedTags ?? [])].map(topicKey));
    this.kept = new KeptList({
      cache: deps.cache,
      key: "discovery:trending:v4",
      freshMs: FRESH_MS,
      keepSeconds: KEEP_SECONDS,
      build: () => this.read(),
      // Without Bluesky's own trends the list still holds what was counted here.
      keepPart: ({ popular }) => popular.length >= WORTH_KEEPING,
      ...(deps.now ? { now: deps.now } : {}),
      onError: (error) => this.warn("refresh", error),
    });
  }

  /** What clearly rises now, best first, of one category when asked. Throws only when neither source answers. */
  async list(limit: number, category: Category | null = null, languages: readonly string[] = []): Promise<Trend[]> {
    return mix(readersFirst(pick(await this.sorted((await this.kept.get()).trending), category), languages), sizeOf(limit));
  }

  /** The hashtags most people use now, rising or not. */
  async popular(limit: number, category: Category | null = null, languages: readonly string[] = []): Promise<Trend[]> {
    return readersFirst(pick(await this.sorted((await this.kept.get()).popular), category), languages).slice(0, sizeOf(limit));
  }

  private async read(): Promise<{ value: TrendLists; complete: boolean }> {
    const [ours, extra] = await Promise.allSettled([
      this.counted(),
      this.deps.blueskyTrends ? this.deps.blueskyTrends("app.bsky.unspecced.getTrends", { limit: "10" }).then(parseBlueskyTrends) : Promise.resolve([]),
    ]);
    if (ours.status === "rejected") this.warn("index", ours.reason);
    if (extra.status === "rejected") this.warn("bluesky", extra.reason);
    if (ours.status === "rejected" && (extra.status === "rejected" || extra.value.length === 0)) throw new Error("trends unavailable");
    const { trending: mine, popular } = ours.status === "fulfilled" ? ours.value : { trending: [], popular: [] };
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
    const trending = [...mine, ...others];
    this.deps.onListed?.([...trending.slice(0, MAX_TRENDS), ...popular.slice(0, MAX_TRENDS)].flatMap((trend) => (trend.tag ? [trend.tag] : [])));
    void this.sortByPosts([...trending.slice(0, MAX_TRENDS), ...popular.slice(0, MAX_TRENDS)], (this.deps.now ?? Date.now)())
      .catch((error) => this.warn("topics", error));
    return { value: { trending, popular }, complete: ours.status === "fulfilled" && extra.status === "fulfilled" };
  }

  /** The list with the categories the topic model has found out since. */
  private async sorted(trends: Trend[]): Promise<Trend[]> {
    const open = trends.filter((trend) => trend.tag && !trend.category);
    if (!this.deps.topics || !open.length) return trends;
    const found = await this.deps.topics.known(open.map((trend) => tagTopicKey(trend.tag!)));
    const byTag = new Map(open.map((trend, index) => [trend.tag!, found[index] ?? null]));
    return trends.map((trend) => (trend.category || !trend.tag ? trend : { ...trend, category: byTag.get(trend.tag) ?? null }));
  }

  /** Sorts hashtags without a category by their newest posts: at least two must be sorted alike, and most of those sorted. */
  private async sortByPosts(trends: Trend[], now: number): Promise<void> {
    const topics = this.deps.topics;
    const tags = [...new Set(trends.flatMap((trend) => (trend.tag && !trend.category ? [trend.tag.toLowerCase()] : [])))];
    if (!topics || !tags.length) return;
    const response = await this.deps.content.search({
      index: this.deps.contentIndex ?? "public-content-v1",
      body: {
        size: 0,
        timeout: "3s",
        query: {
          bool: {
            filter: [{ terms: { tags } }, { term: { isDeleted: false } }, { range: { createdAt: { gte: new Date(now - DAY_MS).toISOString() } } }],
            must_not: excludeHashtagOnly,
          },
        },
        aggs: {
          tags: {
            terms: { field: "tags", size: tags.length, include: tags },
            aggs: { newest: { top_hits: { size: POSTS_PER_TAG, sort: [{ createdAt: "desc" }], _source: ["title", "text"] } } },
          },
        },
      },
    });
    await Promise.all(asArray(response.body?.aggregations?.tags?.buckets).map(async (raw) => {
      const bucket = record(raw) as any;
      const posts = asArray(bucket?.newest?.hits?.hits).flatMap((hit) => {
        const { _id: id, _source: doc } = (record(hit) ?? {}) as any;
        return typeof id === "string" ? [{ key: `post ${id}`, text: [doc?.title, doc?.text].filter((part) => typeof part === "string").join("\n") }] : [];
      });
      const votes = new Map<Category, number>();
      const answers = (await topics.sort(posts)).filter((category): category is Category => category !== null);
      for (const category of answers) votes.set(category, (votes.get(category) ?? 0) + 1);
      const [best] = [...votes].sort((a, b) => b[1] - a[1]);
      if (best && best[1] >= 2 && best[1] * 2 > answers.length) await topics.keep(tagTopicKey(String(bucket.key)), best[0]);
    }));
  }

  private isBlocked(tag: string): boolean {
    return this.blocked.has(topicKey(tag)) || hasSearchOptOutTag([tag]);
  }

  private warn(source: string, error: unknown): void {
    this.deps.logger?.warn("discovery: trends could not be read", {
      source, error: error instanceof Error ? error.message : String(error),
    });
  }

  private async counted(): Promise<TrendLists> {
    const now = (this.deps.now ?? Date.now)();
    const [today, relayed, served] = await Promise.all([
      this.today(now),
      (this.deps.relayTags?.top(CANDIDATE_TAGS) ?? Promise.resolve([])).catch((error): RelayTagCount[] => {
        this.warn("relay hashtag counts", error);
        return [];
      }),
      (this.deps.fediverse?.tags() ?? Promise.resolve([])).catch((error): FediverseTag[] => {
        this.warn("fediverse servers", error);
        return [];
      }),
    ]);
    const indexed = today.tags;
    if (!indexed.length && !relayed.length && !served.length) return { trending: [], popular: [] };
    const usual = indexed.length ? await this.usualDay(now, indexed.map((entry) => entry.tag), today.everyone) : null;

    const here = new Map(indexed.filter((entry) => entry.ours > 0).map((entry) => [topicKey(entry.tag), entry]));
    const fediverse = this.topics([
      ...indexed.filter((entry) => entry.ap > 0)
        .map((entry) => ({ tag: entry.tag, people: entry.ap, usual: usual?.(entry.tag, "ap") ?? null, langs: mainLanguages(entry.langs) })),
      ...served.map((entry) => {
        const own = here.get(topicKey(entry.tag));
        return own ? { ...entry, people: entry.people + own.ours, usual: entry.usual === null ? null : entry.usual + (usual?.(own.tag, "ours") ?? 0) } : entry;
      }),
    ]);
    const atproto = this.topics([
      ...indexed.filter((entry) => entry.at > 0)
        .map((entry) => ({ tag: entry.tag, people: entry.at, usual: usual?.(entry.tag, "at") ?? null, langs: mainLanguages(entry.langs) })),
      ...relayed.map((entry) => ({ ...entry, unseen: UNCOUNTED_PEOPLE })),
    ]);
    const minPeople = this.deps.minPeople ?? DEFAULT_MIN_PEOPLE;
    const enough = (key: string) => (fediverse.get(key)?.people ?? 0) + (atproto.get(key)?.people ?? 0) >= minPeople;
    const order = (score: (topic: NetworkTopic) => number | null) => rankTogether(...[fediverse, atproto].map((topics) => [...topics]
      .flatMap(([key, topic]) => {
        const value = enough(key) ? score(topic) : null;
        return value === null ? [] : [{ key, people: topic.people, value }];
      })
      .sort((a, b) => b.value - a.value || b.people - a.people || a.key.localeCompare(b.key))
      .map((entry) => entry.key))).slice(0, POOL);
    const rising = order((topic) => (clearRise(topic.people, topic.usual) ? trendScore(topic.people, topic.usual!) : null));
    const most = order((topic) => topic.people);

    const postsOf = new Map(indexed.map((entry) => [entry.tag, entry.posts]));
    // The relays and the servers count people; how many posts that was is not known.
    const countedElsewhere = new Set([...relayed, ...served].map((entry) => topicKey(entry.tag)));
    const trends = new Map([...new Set([...rising, ...most])].map((key): [string, Trend] => {
      const ap = fediverse.get(key);
      const at = atproto.get(key);
      const tag = (at?.people ?? 0) > (ap?.people ?? 0) ? at!.tag : ap!.tag;
      return [key, {
        name: `#${tag}`,
        tag,
        people: (ap?.people ?? 0) + (at?.people ?? 0),
        posts: countedElsewhere.has(key) ? null : postsOf.get(tag) ?? null,
        networks: [...(ap ? ["ap" as const] : []), ...(at ? ["at" as const] : [])],
        category: categoryOf([tag, key]),
        source: "relays",
        langs: languageCodes([...new Set([...(at?.langs ?? []), ...(ap?.langs ?? [])])]),
      }];
    }));
    await this.categorize([...trends.values()], now).catch((error) => this.warn("categories", error));
    const paceOf = (key: string) => {
      const topics = [fediverse.get(key), atproto.get(key)].filter((topic): topic is NetworkTopic => topic != null);
      // A network that can't say what is usual may have used the topic as much all week.
      if (topics.some((topic) => topic.usual === null)) return {};
      const people = topics.reduce((sum, topic) => sum + topic.people, 0);
      const before = topics.reduce((sum, topic) => sum + Math.max(topic.usual!, topic.unseen ?? 0), 0);
      return before < 1 ? { pace: "new" as const } : people >= before * HOT_FACTOR ? { pace: "hot" as const } : {};
    };
    return { trending: rising.map((key) => ({ ...trends.get(key)!, ...paceOf(key) })), popular: most.map((key) => ({ ...trends.get(key)! })) };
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

  /** Hashtags of the last day, with who uses them and in which languages. */
  private async today(now: number): Promise<{ tags: TagCount[]; everyone: Everyone }> {
    const aggregations = await this.aggregate(now - DAY_MS, now + 5 * 60_000, {
      ...authorCounts,
      tags: { terms: { field: "tags", size: CANDIDATE_TAGS }, aggs: { ...authorCounts, langs: { terms: { field: "langs", size: 10 } } } },
    });
    return {
      everyone: { ap: peopleIn(aggregations?.ap), at: peopleIn(aggregations?.at) },
      tags: asArray(aggregations?.tags?.buckets).flatMap((raw) => {
        const bucket = record(raw) as any;
        if (typeof bucket?.key !== "string") return [];
        return [{
          tag: bucket.key,
          posts: Number(bucket.doc_count) || 0,
          ap: peopleIn(bucket.ap) ?? 0,
          ours: peopleIn(bucket.ours) ?? 0,
          at: peopleIn(bucket.at) ?? 0,
          langs: asArray(bucket.langs?.buckets).map((item: any): [string, number] => [String(item?.key), Number(item?.doc_count) || 0]),
        }];
      }),
    };
  }

  /**
   * How many people use each tag on a usual day of the week before, raised by as much as the index grew since.
   * Counted day by day: someone who posts a tag every day is one of its people every day. Null for a network the
   * index held nothing of.
   */
  private async usualDay(now: number, tags: string[], today: Everyone): Promise<(tag: string, network: "ap" | "at" | "ours") => number | null> {
    const from = now - (BASELINE_DAYS + 1) * DAY_MS;
    const days = { date_histogram: { field: "createdAt", fixed_interval: "24h", offset: `${from % DAY_MS}ms` }, aggs: authorCounts };
    const aggregations = await this.aggregate(from, now - DAY_MS, {
      days,
      tags: { terms: { field: "tags", size: tags.length, include: tags }, aggs: { days } },
    });
    const usual = (buckets: unknown, network: "ap" | "at" | "ours") =>
      asArray(buckets).reduce<number>((sum, day) => sum + (peopleIn((day as any)?.[network]) ?? 0), 0) / BASELINE_DAYS;
    const byTag = new Map(asArray(aggregations?.tags?.buckets).map((bucket: any) => [bucket?.key, bucket?.days?.buckets]));
    const growth = (network: "ap" | "at"): number | null => {
      const before = usual(aggregations?.days?.buckets, network);
      return before > 0 ? Math.max(1, (today[network] ?? 0) / before) : null;
    };
    const grew = { ap: growth("ap"), at: growth("at") };
    return (tag, network) => {
      // Everyone here is always read, so more of them is no change in what the index knows.
      if (network === "ours") return usual(byTag.get(tag), network);
      return grew[network] === null ? null : usual(byTag.get(tag), network) * grew[network];
    };
  }

  private async aggregate(from: number, to: number, aggs: Record<string, unknown>): Promise<any> {
    const response = await this.deps.content.search({
      index: this.deps.contentIndex ?? "public-content-v1",
      body: {
        size: 0,
        timeout: "4s",
        query: {
          bool: {
            filter: [
              { exists: { field: "tags" } },
              { term: { isDeleted: false } },
              { range: { createdAt: { gte: new Date(from).toISOString(), lt: new Date(to).toISOString() } } },
            ],
            must_not: excludeHashtagOnly,
          },
        },
        aggs,
      },
    });
    if (response.body?.timed_out === true) throw new Error("trend count timed out");
    return response.body?.aggregations;
  }
}

/** The people of one network in an aggregation (authorCounts). */
function peopleIn(network: any): number | null {
  const value = Number(network?.people?.value);
  return Number.isFinite(value) ? value : null;
}

const pick = (trends: Trend[], category: Category | null) => (category ? trends.filter((trend) => trend.category === category) : trends);

const sizeOf = (limit: number) => Math.max(1, Math.min(MAX_TRENDS, Math.floor(limit) || 10));

/** Ours first, then Bluesky's in the places kept for them, or in any ours leave free. */
function mix(all: Trend[], size: number): Trend[] {
  const ours = all.filter((trend) => trend.source === "relays");
  const extra = all.filter((trend) => trend.source === "bluesky");
  const places = Math.min(extra.length, Math.max(Math.floor(size * EXTRA_SHARE), size - ours.length));
  return [...ours.slice(0, size - places), ...extra.slice(0, places)];
}
