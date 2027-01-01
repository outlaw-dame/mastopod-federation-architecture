/**
 * ATProto feeds for the Feeds page: finding them, and what to show for one.
 *
 * Bluesky's own list is one order by likes ever given, so feeds that stopped years ago stay near the top and small
 * good ones are never seen. Here:
 *  - Candidates come from that list and from a search for each of our categories (TOPIC_WORDS), so every category has
 *    feeds of its own, from what people on every connected relay like now (RelayFeedCounts), and from Surf
 *    (surf.social), whose feeds have few likes on ATProto and would never reach a list ordered by them.
 *  - A feed is listed only when it was read lately and has a new post (health): dead and broken ones are left out. One
 *    that wants to know its reader first ("For You", "Mutuals") can't be read that way and is marked `personal`.
 *  - Lists for one reader (forTags, byPeople) are picked from the same directory by hashtags and accounts the app
 *    names; nothing here learns whose they are.
 *
 * Search and `info` show any feed, living or not, that isn't labelled: someone who names a feed should find it.
 *
 * A feed for adults (labelled so, or saying so itself) is marked `adult`, and given only when the caller asks for them,
 * which it does for people who turned adult content on.
 *
 * The directory is the same for everyone, kept in Valkey and built again behind (KeptList). This server's moderation
 * applies each time it is read. A feed by an account on our own Pods is a Paper feed, whichever app or server makes it;
 * those have a list of their own, new ones included, which no list by likes would show. `protocol` and `madeWith` leave room for feeds this architecture serves and for
 * ActivityPub ones, once there is a standard for them.
 */
import { asArray, DID_PATTERN, httpsUrl, plainText, record, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import { CATEGORIES, categoryOf, type Category } from "./Categories.js";
import { KeptList } from "./KeptList.js";
import type { OwnFeeds } from "./OwnFeeds.js";
import { FEED_URI, type RelayFeedCounts } from "./RelayFeedCounts.js";

export const MAX_FEEDS = 30;
export const MAX_FEED_INFO = 50;
export const MAX_FEED_SEARCH = 50;
export const MAX_FEED_TAGS = 50;
export const MAX_FEED_PEOPLE = 1000;

const FRESH_MS = 6 * 60 * 60 * 1000;
const KEEP_SECONDS = 7 * 24 * 60 * 60;
/** A new feed of ours is there within minutes. */
const OWN_FRESH_MS = 5 * 60 * 1000;
const CHECKED_OWN = 100;
/** Trending changes faster than the directory. */
const TRENDING_FRESH_MS = 30 * 60 * 1000;
const TRENDING_KEEP_SECONDS = 24 * 60 * 60;
/** Feeds read to see whether they live, per list. */
const CHECKED_POPULAR = 80;
const CHECKED_PER_CATEGORY = 30;
const CHECKED_TRENDING = 60;
const CHECKED_SURF = 60;
/** Apart from the others, so that they take no place from them. */
const CHECKED_ADULT = 40;
const CONCURRENCY = 4;
/** Building asks the AppView about 500 times, so it isn't done again within minutes for a few searches that failed. */
const FAILED_ASKS_FINE = 5;
/** A feed whose newest post is older than this is not listed. */
const ALIVE_MS = 7 * 24 * 60 * 60 * 1000;
const HEALTH_POSTS = 10;
/** Building the directory the first time takes longer than anyone waits: the answer is then empty, and right on the next visit. */
const WAIT_MS = 6000;
const DESCRIPTION_MAX = 300;
/** Likes a feed needs before the app offers it unasked. */
const MIN_LIKES = 10;
/** Surf counts its followers itself, so on ATProto even its good feeds have few likes. */
const SURF_MIN_LIKES = 2;
const SURF_SERVICE = "bsky.surf.social";
/** Surf puts its address in the description of the feeds made there, which is how they are found. */
const SURF_QUERY = "surf.social";
const SURF_PAGES = 3;

const DIRECTORY_KEY = "discovery:feeds:v4";

/** Labels that keep a feed, or whoever made it, out for everyone. */
const HIDDEN_LABELS = new Set([
  "!hide", "!warn", "!takedown", "!suspend", "!no-unauthenticated", "spam", "impersonation", "scam",
  "graphic-media", "gore", "corpse", "self-harm", "intolerant", "threat",
]);
/** Labels that keep it from everyone who hasn't turned adult content on. */
const ADULT_LABELS = new Set(["porn", "sexual", "nudity", "nsfw"]);
/** Adult feeds and starter packs are often not labelled, but say so. */
const ADULT_WORDS = /(?:^|[^\p{L}\p{N}])(?:nsfw|18\+|porn\p{L}*|boob\p{L}*|nudes?|nudity|hentai|onlyfans|xxx|lewds?|smut|bdsm|fetish\p{L}*|kink\p{L}*|erotic\p{L}*)(?:$|[^\p{L}\p{N}])/iu;

/** "No NSFW please" says the opposite. */
const ADULT_DENIED = /(?:^|[^\p{L}\p{N}])(?:no|not|non|never|without|zero|free of)[\s-]+(?:nsfw|porn\p{L}*|nudes?|nudity)(?![\p{L}\p{N}])/giu;

/** Whether a name or description says that what it names is for adults. */
export function saysAdult(words: string): boolean {
  return words.includes("🔞") || ADULT_WORDS.test(words.replace(ADULT_DENIED, " "));
}

/** Feeds that answer with a plain server error, not 401, when they aren't told who reads. */
export const PERSONAL_FEEDS: ReadonlySet<string> = new Set([
  "at://did:plc:z72i7hdynmk6r22z27h6tvur/app.bsky.feed.generator/with-friends",
]);

/** What is searched for each category. */
const TOPIC_WORDS: Record<Category, string[]> = {
  news: ["news", "politics", "journalism", "ukraine"],
  sports: ["sports", "football", "nba", "formula 1", "hockey", "baseball"],
  entertainment: ["movies", "tv", "anime", "comics", "horror"],
  music: ["music", "jazz", "kpop", "vinyl"],
  gaming: ["games", "gamedev", "board games", "ttrpg", "nintendo"],
  tech: ["tech", "programming", "ai", "linux", "security"],
  science: ["science", "astronomy", "climate", "medicine", "space"],
  arts: ["art", "photography", "books", "writing", "history", "design"],
  life: ["food", "gardening", "travel", "fitness", "knitting", "parenting"],
  nature: ["nature", "birds", "cats", "dogs", "wildlife"],
  business: ["business", "economics", "finance", "transit"],
  "social-web": ["fediverse", "atproto", "open source", "mastodon"],
};

export interface Feed {
  uri: string;
  protocol: "at" | "ap";
  /** "paper": by an account on our Pods, or served by this architecture (DISCOVERY_PAPER_FEED_SERVICES). */
  madeWith: "paper" | null;
  name: string;
  description: string | null;
  avatarUrl: string | null;
  creator: { did: string; handle: string | null; name: string | null; avatarUrl: string | null };
  /** The host that runs it. */
  service: string | null;
  likes: number;
  /** Different people who liked it (across the relays) or followed it (on our Pods) in the last day; null when not counted. */
  likesToday: number | null;
  category: Category | null;
  video: boolean;
  /** It only works when it knows who reads. */
  personal: boolean;
  /** Its maker says it takes "more like this" and "less like this". */
  takesFeedback: boolean;
  /** For adults: only for people who turned adult content on. */
  adult: boolean;
  /** Its newest post when it was last checked; null when it wasn't. */
  lastPostAt: string | null;
}

export interface FeedLists {
  popular: Feed[];
  trending: Feed[];
  forTags: Feed[];
  byPeople: Feed[];
  paper: Feed[];
  /** Made with Surf (surf.social). */
  surf: Feed[];
  categories: { category: Category; feeds: Feed[] }[];
}

/** What reading a feed without saying who asks showed. */
type Health = { state: "alive" | "personal" | "still" | "unknown"; lastPostAt: string | null };

/** The HTTP status in an error of the AppView getter; 0 when it has none. */
export function statusOf(error: unknown): number {
  return Number(/^HTTP (\d{3})\b/u.exec(error instanceof Error ? error.message : "")?.[1] ?? 0);
}

const labelled = (subject: Record<string, unknown> | null, labels: ReadonlySet<string>): boolean =>
  asArray(subject?.["labels"]).map(record).some((label) =>
    label?.["neg"] !== true && typeof label?.["val"] === "string" && labels.has(label["val"].toLowerCase()));

const text = (value: unknown, max: number): string | null => plainText(value, max) || null;

/** The words of a text, and each pair of neighbours run together, so "Game Dev" also says #gamedev. */
function wordsOf(value: string): string[] {
  const words = value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...words, ...words.slice(1).map((word, index) => `${words[index]}${word}`)];
}

/** What a feed is about: its name says it, or two different words of its description do. Exported for tests. */
export function feedCategory(name: string, description: string | null): Category | null {
  const fromName = categoryOf(new Set(wordsOf(name)));
  if (fromName) return fromName;
  const words = [...new Set(wordsOf(description ?? ""))];
  const category = categoryOf(words);
  return category && words.filter((word) => categoryOf([word]) === category).length >= 2 ? category : null;
}

/** A feed as the AppView describes it; null for one that is shown to nobody. Exported for tests. */
export function feedFromView(raw: unknown, paperServices: ReadonlySet<string> = new Set()): Feed | null {
  const view = record(raw);
  const creator = record(view?.["creator"]);
  const uri = view?.["uri"];
  const did = creator?.["did"];
  const name = text(view?.["displayName"], 120);
  if (!view || typeof uri !== "string" || !FEED_URI.test(uri) || typeof did !== "string" || !DID_PATTERN.test(did) || !name) return null;
  if (!uri.startsWith(`at://${did}/`) || labelled(view, HIDDEN_LABELS) || labelled(creator, HIDDEN_LABELS)) return null;
  const description = text(view["description"], DESCRIPTION_MAX);
  const service = typeof view["did"] === "string" ? view["did"] : "";
  const handle = typeof creator!["handle"] === "string" && creator!["handle"] !== "handle.invalid" ? creator!["handle"].slice(0, 253) : null;
  return {
    uri,
    protocol: "at",
    madeWith: paperServices.has(service) ? "paper" : null,
    name,
    description,
    avatarUrl: httpsUrl(view["avatar"]),
    creator: { did, handle, name: text(creator!["displayName"], 120), avatarUrl: httpsUrl(creator!["avatar"]) },
    service: /^did:web:[a-z0-9.-]{1,253}$/u.test(service) ? service.slice("did:web:".length) : null,
    likes: Math.max(0, Math.floor(Number(view["likeCount"]) || 0)),
    likesToday: null,
    category: feedCategory(name, description),
    video: view["contentMode"] === "app.bsky.feed.defs#contentModeVideo",
    personal: false,
    takesFeedback: view["acceptsInteractions"] === true,
    adult: labelled(view, ADULT_LABELS) || labelled(creator, ADULT_LABELS) || saysAdult(`${name}\n${description ?? ""}`),
    lastPostAt: null,
  };
}

/** What an answer to reading a feed anonymously says about it. Exported for tests. */
export function healthOf(body: unknown, now: number): Health {
  const entries = asArray(record(body)?.["feed"]).map(record);
  // A pinned entry is a notice from whoever runs the feed, often "sign in to use this", not a post of the feed.
  const posts = entries.filter((entry) => record(entry?.["reason"])?.["$type"] !== "app.bsky.feed.defs#reasonPin");
  if (!posts.length) return { state: entries.length ? "personal" : "still", lastPostAt: null };
  const newest = Math.max(...posts.map((entry) => Date.parse(String(record(entry?.["post"])?.["indexedAt"]))).filter(Number.isFinite), 0);
  if (!newest) return { state: "unknown", lastPostAt: null };
  return { state: now - newest <= ALIVE_MS ? "alive" : "still", lastPostAt: new Date(newest).toISOString() };
}

const shown = <T extends { uri: string }>(feeds: T[], limit: number): T[] => {
  const seen = new Set<string>();
  return feeds.filter(({ uri }) => !seen.has(uri) && Boolean(seen.add(uri))).slice(0, limit);
};

export class FeedDirectory {
  private readonly directory: KeptList<Feed[]>;
  private readonly rising: KeptList<Feed[]>;
  private readonly own: KeptList<Feed[]>;

  constructor(private readonly deps: {
    cache: DiscoveryCache;
    appView: AppViewGet;
    relayFeeds?: Pick<RelayFeedCounts, "rising"> | null;
    screen?: ProfileScreen;
    /** DIDs of services that serve feeds made with this architecture. */
    paperServices?: ReadonlySet<string>;
    /** Feeds published by accounts on our Pods. */
    ownFeeds?: Pick<OwnFeeds, "list"> | null;
    /** Whether an account is on our Pods. */
    isOurAccount?: (did: string) => Promise<boolean>;
    waitMs?: number;
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    const shared = { cache: deps.cache, now: () => this.now(), onError: (error: unknown) => this.warn("refresh", error) };
    this.directory = new KeptList({
      ...shared, key: DIRECTORY_KEY, freshMs: FRESH_MS, keepSeconds: KEEP_SECONDS,
      build: () => this.build(), keepPart: (feeds) => feeds.length >= MAX_FEEDS,
    });
    this.rising = new KeptList({
      ...shared, key: "discovery:feeds-rising:v3", freshMs: TRENDING_FRESH_MS, keepSeconds: TRENDING_KEEP_SECONDS,
      build: () => this.buildRising(), keepPart: () => true,
    });
    this.own = new KeptList({
      ...shared, key: "discovery:feeds-own:v2", freshMs: OWN_FRESH_MS, keepSeconds: TRENDING_KEEP_SECONDS,
      build: () => this.buildOwn(),
    });
  }

  /** Builds what isn't there yet, so the first reader finds it. */
  async warm(): Promise<void> {
    await Promise.all([this.directory.get(), this.rising.get(), this.own.get()]).catch((error) => this.warn("first build", error));
  }

  /** Everything the Feeds page offers. `tags` and `people` pick the lists for one reader; `adult`: feeds for adults may be among them. */
  async lists(limit: number, tags: readonly string[] = [], people: readonly string[] = [], adult = false): Promise<FeedLists> {
    const [all, trending, own] = await Promise.all([
      this.soon("directory", this.directory.get()),
      this.soon("trending", this.rising.get()),
      this.soon("own", this.own.get()),
    ]);
    const refused = new Set<string>();
    await Promise.all([...new Set([...all, ...trending, ...own].map((feed) => feed.creator.did))].map(async (did) => {
      if (await screenRefuses(this.deps.screen, did, this.deps.logger)) refused.add(did);
    }));
    const today = new Map(trending.map((feed) => [feed.uri, feed.likesToday]));
    const allowed = (feeds: Feed[]) => feeds.filter((feed) => (adult || !feed.adult) && !refused.has(feed.creator.did));
    const withToday = (feeds: Feed[]) => feeds.map((feed) => ({ ...feed, likesToday: today.get(feed.uri) ?? null }));
    const listed = withToday(allowed(all));
    const rising = allowed(trending);
    const ours = withToday(allowed(own));
    const makers = new Set(people);
    const wanted = new Set(tags.flatMap((tag) => wordsOf(tag)));
    const named = [...listed, ...rising, ...ours];
    return {
      popular: shown(listed, limit),
      trending: shown(rising, limit),
      forTags: wanted.size ? shown(this.about(named, wanted), limit) : [],
      byPeople: makers.size ? shown(named.filter((feed) => makers.has(feed.creator.did)), limit) : [],
      paper: shown(named.filter((feed) => feed.madeWith === "paper"), limit),
      surf: shown(listed.filter((feed) => feed.service === SURF_SERVICE), limit),
      categories: CATEGORIES
        .map((category) => ({ category, feeds: shown(listed.filter((feed) => feed.category === category), limit) }))
        .filter(({ feeds }) => feeds.length > 0),
    };
  }

  /** Feeds by name or subject, as the AppView finds them. */
  async search(query: string, limit: number, cursor: string | null = null, adult = false): Promise<{ feeds: Feed[]; cursor: string | null; adultLeftOut: boolean }> {
    const body = record(await this.deps.appView("app.bsky.unspecced.getPopularFeedGenerators", {
      query, limit: String(limit), ...(cursor ? { cursor } : {}),
    }));
    if (!Array.isArray(body?.["feeds"])) throw new Error("the AppView did not answer with feeds");
    const next = body["cursor"];
    const found = this.read(body["feeds"]);
    return {
      feeds: await this.known(found, adult),
      cursor: typeof next === "string" && next && next.length <= 1024 ? next : null,
      adultLeftOut: !adult && found.some((feed) => feed.adult),
    };
  }

  /** What to show for feeds named by address, in the order asked; unknown and refused ones are left out. */
  async info(uris: readonly string[], adult = false): Promise<Feed[]> {
    const wanted = [...new Set(uris)].filter((uri) => FEED_URI.test(uri)).slice(0, MAX_FEED_INFO);
    if (!wanted.length) return [];
    const feeds = new Map((await this.known(await this.describe(wanted), adult)).map((feed) => [feed.uri, feed]));
    return wanted.flatMap((uri) => feeds.get(uri) ?? []);
  }

  /** A list, or an empty one when it fails or takes too long; it is kept for the next reader either way. */
  private async soon(source: string, list: Promise<Feed[]>): Promise<Feed[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Feed[]>((resolve) => { timer = setTimeout(() => resolve([]), this.deps.waitMs ?? WAIT_MS); });
    try {
      return await Promise.race([list, late]);
    } catch (error) {
      this.warn(source, error);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Feeds that say what the reader is into: in their name first, then by how many of the words they share, then by likes. */
  private about(feeds: Feed[], wanted: ReadonlySet<string>): Feed[] {
    return feeds.map((feed) => {
      const inName = new Set(wordsOf(feed.name).filter((word) => wanted.has(word))).size;
      const inText = new Set(wordsOf(feed.description ?? "").filter((word) => wanted.has(word))).size;
      return { feed, score: inName * 3 + Math.min(inText, 3) };
    }).filter(({ score }) => score >= 2).sort((a, b) => b.score - a.score || b.feed.likes - a.feed.likes).map(({ feed }) => feed);
  }

  /** Adds what the directory knows of these feeds, and takes out those this server refuses, and those for adults unless asked for. */
  private async known(found: Feed[], adult: boolean): Promise<Feed[]> {
    const feeds = found.filter((feed) => adult || !feed.adult);
    const kept = new Map<string, Feed>();
    try {
      const raw = await this.deps.cache.get(DIRECTORY_KEY);
      for (const feed of (raw ? (JSON.parse(raw) as { value: Feed[] }).value : [])) kept.set(feed.uri, feed);
    } catch {
      // Shown without it.
    }
    const refused = await Promise.all(feeds.map((feed) => screenRefuses(this.deps.screen, feed.creator.did, this.deps.logger)));
    return (await this.marked(feeds.filter((_, index) => !refused[index]))).map((feed) => {
      const listed = kept.get(feed.uri);
      return listed ? { ...feed, personal: listed.personal, lastPostAt: listed.lastPostAt } : feed;
    });
  }

  private read(views: unknown[]): Feed[] {
    return views.flatMap((view) => feedFromView(view, this.deps.paperServices) ?? []);
  }

  private async describe(uris: string[]): Promise<Feed[]> {
    const body = record(await this.deps.appView("app.bsky.feed.getFeedGenerators", { feeds: uris }));
    if (!Array.isArray(body?.["feeds"])) throw new Error("the AppView did not answer with feeds");
    return this.read(body["feeds"]);
  }

  private async build(): Promise<{ value: Feed[]; complete: boolean }> {
    let failed = 0;
    const ask = async (params: Record<string, string>): Promise<{ feeds: Feed[]; cursor: string | null }> => {
      try {
        const body = record(await this.deps.appView("app.bsky.unspecced.getPopularFeedGenerators", { limit: "100", ...params }));
        const cursor = body?.["cursor"];
        return { feeds: this.read(asArray(body?.["feeds"])), cursor: typeof cursor === "string" && cursor ? cursor : null };
      } catch (error) {
        failed += 1;
        this.warn("AppView list", error);
        return { feeds: [], cursor: null };
      }
    };
    const first = await ask({});
    const listed = failed === 0;
    const second = first.cursor ? await ask({ cursor: first.cursor }) : { feeds: [] };
    const found = await inTurn(CATEGORIES.flatMap((category) => TOPIC_WORDS[category]), (query) => ask({ query }));
    const surf: Feed[] = [];
    for (let page = 0, cursor: string | null = ""; page < SURF_PAGES && cursor !== null; page++) {
      const answer: { feeds: Feed[]; cursor: string | null } = await ask({ query: SURF_QUERY, ...(cursor ? { cursor } : {}) });
      surf.push(...answer.feeds.filter((feed) => feed.service === SURF_SERVICE));
      cursor = answer.cursor;
    }
    const byLikes = (feeds: Feed[]) => shown(feeds.filter((feed) => feed.likes >= (feed.service === SURF_SERVICE ? SURF_MIN_LIKES : MIN_LIKES)).sort((a, b) => b.likes - a.likes), Infinity);
    const popular = [...first.feeds, ...second.feeds];
    const everything = byLikes([...popular, ...found.flatMap(({ feeds }) => feeds), ...surf]);
    const forAll = (feeds: Feed[]) => byLikes(feeds).filter((feed) => !feed.adult);
    const candidates = shown([
      ...forAll(popular).slice(0, CHECKED_POPULAR),
      ...CATEGORIES.flatMap((category) => everything.filter((feed) => feed.category === category && !feed.adult).slice(0, CHECKED_PER_CATEGORY)),
      ...forAll(surf).slice(0, CHECKED_SURF),
      ...everything.filter((feed) => feed.adult).slice(0, CHECKED_ADULT),
    ], Infinity);
    if (!candidates.length) throw new Error("no feeds were found");
    return { value: await this.marked(byLikes(await this.living(candidates))), complete: listed && failed <= FAILED_ASKS_FINE };
  }

  private async buildRising(): Promise<{ value: Feed[]; complete: boolean }> {
    const rising = (await this.deps.relayFeeds?.rising(CHECKED_TRENDING)) ?? [];
    if (!rising.length) return { value: [], complete: false };
    const people = new Map(rising.map((feed) => [feed.uri, feed.people]));
    const pages = [rising.slice(0, MAX_FEED_INFO), rising.slice(MAX_FEED_INFO)].filter((page) => page.length);
    const feeds = new Map((await Promise.all(pages.map((page) => this.describe(page.map(({ uri }) => uri))))).flat().map((feed) => [feed.uri, feed]));
    const ordered = rising.flatMap(({ uri }) => feeds.get(uri) ?? []);
    return { value: (await this.marked(await this.living(ordered))).map((feed) => ({ ...feed, likesToday: people.get(feed.uri) ?? null })), complete: true };
  }

  /** Feeds by accounts here, the newest first. They need no likes, only posts, like any other feed that is listed. */
  private async buildOwn(): Promise<{ value: Feed[]; complete: boolean }> {
    const uris = (await this.deps.ownFeeds?.list(CHECKED_OWN)) ?? [];
    const pages = [uris.slice(0, MAX_FEED_INFO), uris.slice(MAX_FEED_INFO)].filter((page) => page.length);
    const feeds = new Map((await Promise.all(pages.map((page) => this.describe(page)))).flat().map((feed) => [feed.uri, feed]));
    return { value: await this.marked(await this.living(uris.flatMap((uri) => feeds.get(uri) ?? []))), complete: true };
  }

  /** Marks the feeds whose maker has their account on our Pods. */
  private async marked(feeds: Feed[]): Promise<Feed[]> {
    const { isOurAccount } = this.deps;
    if (!isOurAccount) return feeds;
    const makers = [...new Set(feeds.map((feed) => feed.creator.did))];
    const ours = new Set((await inTurn(makers, async (did) => (await isOurAccount(did).catch(() => false)) ? did : null)).filter((did) => did !== null));
    return feeds.map((feed) => ours.has(feed.creator.did) ? { ...feed, madeWith: "paper" as const } : feed);
  }

  /** The feeds with a new post, and those that need to know who reads, in the order given. */
  private async living(feeds: Feed[]): Promise<Feed[]> {
    const health = await inTurn(feeds, (feed) => this.check(feed.uri));
    return feeds.flatMap((feed, index) => {
      const { state, lastPostAt } = health[index]!;
      return state === "alive" || state === "personal" ? [{ ...feed, personal: state === "personal", lastPostAt }] : [];
    });
  }

  private async check(uri: string): Promise<Health> {
    if (PERSONAL_FEEDS.has(uri)) return { state: "personal", lastPostAt: null };
    try {
      return healthOf(await this.deps.appView("app.bsky.feed.getFeed", { feed: uri, limit: String(HEALTH_POSTS) }), this.now());
    } catch (error) {
      // 401: it says it is personalized. Anything else is a feed that doesn't answer.
      return { state: statusOf(error) === 401 ? "personal" : "unknown", lastPostAt: null };
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private warn(source: string, error: unknown): void {
    this.deps.logger?.warn("discovery: feeds, a part did not answer", { source, error: error instanceof Error ? error.message : String(error) });
  }
}

async function inTurn<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  }));
  return results;
}
