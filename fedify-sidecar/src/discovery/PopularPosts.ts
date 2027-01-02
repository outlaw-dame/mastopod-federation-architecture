/**
 * Popular posts from both networks, as one list.
 *
 * Where candidates come from:
 *  - ATProto: the posts most people liked, reposted, answered or quoted across every
 *    connected relay (RelayPostCounts). Their current counts and labels are read from the
 *    AppView; a post whose labels can't be read is not shown.
 *  - The fediverse: what large servers trend (FediverseTrends), the posts in
 *    our own index whose servers state enough likes and boosts, and the posts
 *    people react to through this server (ReactedPosts), with the counts their own
 *    server gives now. The last are how posts made on a Pod count, in Paper or any
 *    other app: nothing states their counts to us.
 *
 * A post that is on both networks is one post, with what it collected on both added
 * up (onBothNetworks): ours, and those Bridgy copied, whichever way.
 *
 * Within a network a post ranks by how many people it reached, halved every
 * HALF_LIFE_HOURS. Likes and reposts carry it; replies and quotes add to that,
 * but never more than the likes and reposts themselves, so a post nobody replies
 * to can lead the list and an argument alone can't (reach). The two orders are
 * put together by place, never by count, so the larger network doesn't fill the
 * list (rankTogether). A bridged copy is folded into its original, and each
 * author has at most one post.
 *
 * A post from here gets no better place than others with the same counts.
 *
 * Only first posts without a content warning, by authors who pass the consent
 * check suggestions use. This server's moderation applies each time the list is
 * read. A reader's own languages come first when the app names them: what the
 * author declared, or what the text clearly is (Languages). Each viewer's blocks,
 * mutes and filters are the app's to apply.
 *
 * The answer is addresses, not content: `bring` has each post read from its
 * author's own server, the way a thread's posts are, and the app shows its copy.
 */
import { excludeHashtagOnly } from "../search/queries/HashtagOnlyPosts.js";
import { asArray, DID_PATTERN, record, type AccountConsentChecker, type ApReader, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import { isExcludedFromDiscovery } from "../federation-blocks/active.js";
import { bridgedRecordHost } from "../federation-blocks/bridged.js";
import { screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import { categoryOf, categoryOfText, type Category } from "./Categories.js";
import type { BridgedReactions } from "./BridgedReactions.js";
import type { BridgedCopyStore } from "../search/aliases/BridgedCopyStore.js";
import { BRIDGED_POST, originalOfBridgedPost, rankTogether } from "./CrossNetwork.js";
import type { FediverseTrends } from "./FediverseTrends.js";
import { detectLanguage, languageCodes, readersFirst } from "./Languages.js";
import { KeptList } from "./KeptList.js";
import { readOriginCounts } from "./OriginCounts.js";
import type { ReactedPosts } from "./ReactedPosts.js";
import type { RelayPostCounts } from "./RelayPostCounts.js";
import type { ContentSearch } from "./SuggestionService.js";
import type { Picture, TopicModel } from "./TopicModel.js";

export const MAX_POPULAR = 50;
const PER_NETWORK = 40;
const FRESH_MS = 10 * 60 * 1000;
/** Building the list takes seconds, so an older one is shown, for this long at most, while a new one is made. */
const KEEP_SECONDS = 12 * 60 * 60;
/** With this many posts the list is worth keeping, though time ran out before every author was checked. */
const WORTH_KEEPING = 10;
const HOUR_MS = 60 * 60 * 1000;
const MAX_AGE_MS = 36 * HOUR_MS;
const HALF_LIFE_HOURS = 3;
/** Likes and boosts a post in our index needs; Mastodon trends from five as well. */
const MIN_ENGAGEMENT = 5;
const AT_CANDIDATES = 150;
/** Posts people here reacted to: how many are looked up in our index, and how many of those have their counts read. */
const REACTED_CANDIDATES = 200;
const REACTED_READS = 40;
/** Posts on both networks whose reactions are looked through for those that Bridgy carried over: the most popular ones. */
const SHARED_READS = 40;
const POSTS_PER_REQUEST = 25;
const CONCURRENCY = 6;
const BRING_CONCURRENCY = 3;
/** Labels that keep a post, or its author, off a page shown to everyone. */
const HIDDEN_LABELS = new Set([
  "!hide", "!warn", "!takedown", "!suspend", "!no-unauthenticated", "spam", "impersonation", "scam",
  "porn", "sexual", "nudity", "graphic-media", "gore", "nsfw", "corpse", "self-harm", "intolerant", "threat",
]);

export interface PopularPost {
  protocol: "ap" | "at";
  /** The post's own address: its ActivityPub id, or its at:// address. */
  uri: string;
  /** The author's actor URI or DID. */
  author: string;
  createdAt: string;
  category: Category | null;
  /** The networks it is on; both when a bridged copy was seen. */
  networks: ("ap" | "at")[];
  /** Its languages; empty when not known. */
  langs: string[];
}

/** A post in the kept list; `told` when its own hashtags say the category. */
type Listed = PopularPost & { told: boolean };

/** What a post collected: likes and reposts, and replies and quotes. */
export interface Engagement { shares: number; talk: number }

interface Candidate extends Engagement {
  protocol: "ap" | "at";
  uri: string;
  url: string | null;
  author: string;
  createdAt: number;
  tags: string[];
  langs: string[];
  /** Its words, and the title of the page it links to. */
  text: string;
  picture?: Picture | null;
  bridged: boolean;
  /** By an account of a Pod here. */
  ours?: boolean;
  /** Its address on ATProto, when it was published on both. */
  atUri?: string;
  /** What its own network counts, when the numbers above already hold its copies' as well. */
  alone?: Engagement;
  /** What accounts of other servers added on the fediverse; an account here may have reacted on both networks at once. */
  outside?: Engagement;
  /** Taken in because someone reacted to it: it still has to reach MIN_ENGAGEMENT. */
  unproven?: boolean;
}

/**
 * How far a post reached. Replies and quotes can at most double it: a much liked post needs none, and one that
 * draws replies but few likes is more often an argument than popular. Exported for tests.
 */
export function reach({ shares, talk }: Engagement): number {
  return shares + Math.min(shares, talk);
}

const larger = (a: Engagement | undefined, b: Engagement): Engagement =>
  ({ shares: Math.max(a?.shares ?? 0, b.shares), talk: Math.max(a?.talk ?? 0, b.talk) });

/**
 * What a post collected on both networks: both counts, less the reactions that are in both (`shared`): those of our own
 * accounts, which go out on each, and those Bridgy carried over (BridgedReactions). Never less than what either network
 * counts. Exported for tests.
 */
export function onBothNetworks(post: Engagement & { alone?: Engagement }, atproto: Engagement, shared: Engagement = { shares: 0, talk: 0 }): Engagement {
  const alone = post.alone ?? post;
  return larger(larger(alone, atproto), { shares: alone.shares + atproto.shares - shared.shares, talk: alone.talk + atproto.talk - shared.talk });
}

/** How popular a post is now: a doubling of people makes up for HALF_LIFE_HOURS of age. Exported for tests. */
export function heat(engagement: number, createdAt: number, now: number): number {
  return Math.log2(engagement + 1) - Math.max(0, now - createdAt) / HOUR_MS / HALF_LIFE_HOURS;
}

/** Whether a label keeps a post or account off a page shown to everyone. */
export const hiddenByLabel = (subject: Record<string, unknown> | null | undefined): boolean =>
  asArray(subject?.["labels"]).map(record).some((label) =>
    label?.["neg"] !== true && typeof label?.["val"] === "string" && HIDDEN_LABELS.has(label["val"].toLowerCase()));

/** Hashtags of a post record: its tags, and those in its text. */
function tagsOf(post: Record<string, unknown>): string[] {
  const inText = asArray(post["facets"]).flatMap((facet) => asArray(record(facet)?.["features"])).map((feature) => record(feature)?.["tag"]);
  return [...asArray(post["tags"]), ...inText].filter((tag): tag is string => typeof tag === "string").slice(0, 20);
}

/** The title of the page a post record links to, with or without a quoted post beside it. */
function linkTitle(post: Record<string, unknown>): unknown {
  const embed = record(post["embed"]);
  return record(embed?.["external"] ?? record(embed?.["media"])?.["external"])?.["title"];
}

/** The first picture a post view shows, or its video's still, with what the author wrote about it. */
function pictureIn(embed: unknown): Picture | null {
  const whole = record(embed);
  const media = record(whole?.["media"]) ?? whole;
  const image = record(asArray(media?.["images"])[0]) ?? media;
  const url = image?.["thumb"] ?? image?.["thumbnail"];
  return typeof url === "string" && url.startsWith("https://") ? { url, description: typeof image?.["alt"] === "string" ? image["alt"] : "" } : null;
}

export class PopularPosts {
  private readonly kept: KeptList<Listed[]>;

  constructor(private readonly deps: {
    content: ContentSearch;
    contentIndex?: string;
    cache: DiscoveryCache;
    consent: Pick<AccountConsentChecker, "checkActor" | "checkDid">;
    appView: AppViewGet;
    relayPosts?: Pick<RelayPostCounts, "top"> | null;
    /** Posts people reacted to through this server, and what reads their counts from their own. */
    reacted?: { posts: Pick<ReactedPosts, "top" | "byOurs">; ap: ApReader } | null;
    /** Where Bridgy put copies of fediverse posts on ATProto. */
    bridgedCopies?: Pick<BridgedCopyStore, "getCopy"> | null;
    /** How many reactions Bridgy carried from one network to the other. */
    bridgedReactions?: Pick<BridgedReactions, "read"> | null;
    fediverse?: Pick<FediverseTrends, "posts"> | null;
    screen?: ProfileScreen;
    /** Sorts posts whose hashtags don't say a category, behind the list. */
    topics?: Pick<TopicModel, "known" | "sort"> | null;
    /** Has a post read from its author's server and passed on to search and the app. */
    bring?: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
    /** Time allowed for checking authors. */
    budgetMs?: number;
    now?: () => number;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {
    this.kept = new KeptList({
      cache: deps.cache,
      key: "discovery:popular-posts:v3",
      freshMs: FRESH_MS,
      keepSeconds: KEEP_SECONDS,
      build: () => this.build(),
      keepPart: (posts) => posts.length >= WORTH_KEEPING,
      now: () => this.now(),
      onError: (error) => this.warn("refresh", error),
    });
  }

  /** Popular posts now, best first, of one category when asked, with the reader's languages before others. */
  async list(limit: number, category: Category | null = null, languages: readonly string[] = []): Promise<PopularPost[]> {
    const size = Math.max(1, Math.min(MAX_POPULAR, Math.floor(limit) || 20));
    const all = (await this.sorted(await this.kept.get())).filter((post) => !category || post.category === category);
    const refused = await Promise.all(all.map((post) => screenRefuses(this.deps.screen, post.author, this.deps.logger)));
    return readersFirst(all.filter((_, index) => !refused[index]), languages).slice(0, size);
  }

  /** The list with what the topic model has found out since. It goes before the words of a post, not before its hashtags. */
  private async sorted(posts: Listed[]): Promise<PopularPost[]> {
    const open = posts.filter((post) => !post.told);
    const found = this.deps.topics && open.length ? await this.deps.topics.known(open.map((post) => post.uri)) : [];
    const byUri = new Map(open.map((post, index) => [post.uri, found[index] ?? null]));
    return posts.map(({ told: _told, ...post }) => ({ ...post, category: byUri.get(post.uri) ?? post.category }));
  }

  private async build(): Promise<{ value: Listed[]; complete: boolean }> {
    const now = this.now();
    const deadline = now + (this.deps.budgetMs ?? 6000);
    const [served, indexed, relayed, reacted] = await Promise.allSettled([
      this.deps.fediverse?.posts() ?? Promise.resolve([]),
      this.fromIndex(now),
      this.deps.relayPosts?.top(AT_CANDIDATES, now - MAX_AGE_MS) ?? Promise.resolve([]),
      // Half the time at most, so that authors can still be checked.
      this.fromReactions(now, now + (deadline - now) / 2),
    ]);
    if (served.status === "rejected") this.warn("fediverse servers", served.reason);
    if (indexed.status === "rejected") this.warn("index", indexed.reason);
    if (relayed.status === "rejected") this.warn("relay counts", relayed.reason);
    if (reacted.status === "rejected") this.warn("reactions here", reacted.reason);

    const fediverse = new Map<string, Candidate>();
    /** ATProto posts whose fediverse copy was seen, with what it collected there. */
    const copies = new Map<string, Engagement>();
    for (const post of [
      ...(served.status === "fulfilled" ? served.value.map((entry): Candidate => ({ protocol: "ap", author: entry.actorUri, bridged: false, ...entry })) : []),
      ...(indexed.status === "fulfilled" ? indexed.value : []),
      ...(reacted.status === "fulfilled" ? reacted.value.posts : []),
    ]) {
      if (now - post.createdAt > MAX_AGE_MS || post.createdAt > now + 5 * 60_000) continue;
      const original = originalOfBridgedPost(post.uri);
      if (original) {
        copies.set(original, larger(copies.get(original), post));
        continue;
      }
      // Servers count the same people: the largest count stands.
      const known = fediverse.get(post.uri);
      if (!known) fediverse.set(post.uri, post);
      else Object.assign(known, larger(known, post), known.alone || post.alone ? { alone: larger(known.alone ?? known, post.alone ?? post) } : {}, { ours: known.ours || post.ours, atUri: known.atUri ?? post.atUri, outside: known.outside ?? post.outside });
    }

    const both = new Map([...fediverse.values()].flatMap((post) => post.atUri ? [[post.atUri, post] as const] : []));
    // A copy rarely collects enough to be found on its own, so it is looked for by its original.
    const bridged = await this.copiesOnAt([...fediverse.values()].filter((post) => !post.atUri && !post.ours));
    const wanted = [...new Set([...both.keys(), ...copies.keys(), ...(relayed.status === "fulfilled" ? relayed.value.map((post) => post.uri) : [])])].slice(0, AT_CANDIDATES);
    const { posts: atproto, refused, complete: atRead } = await this.readAt([...new Set([...wanted, ...bridged.keys()])], copies, now);
    const byUrl = new Map([...fediverse.values()].flatMap((post) => [[post.uri, post] as const, ...(post.url ? [[post.url, post] as const] : [])]));
    // A label on one side of a post keeps the whole post off the list, and so does not knowing whether there is one.
    for (const [atUri, post] of [...both, ...bridged]) if (refused.has(atUri)) fediverse.delete(post.uri);
    const originalOf = ({ post, originalUrl }: { post: Candidate; originalUrl: string | null }) =>
      bridged.get(post.uri) ?? (originalUrl ? byUrl.get(originalUrl) : undefined);
    const byOurs = await this.deps.reacted?.posts.byOurs([...new Set(atproto.flatMap((entry) => originalOf(entry)?.uri ?? []))])
      .catch((error) => { this.warn("reactions by our accounts", error); return null; });
    const shared = await this.sharedReactions(atproto.flatMap((entry) => {
      const { post } = entry;
      if (both.has(post.uri)) return [];
      const original = originalOf(entry);
      const copy = copies.get(post.uri);
      const total = original ? onBothNetworks(original, post) : copy && onBothNetworks(copy, post);
      return total ? [{ atUri: post.uri, apUri: original?.uri ?? BRIDGED_POST + post.uri, heat: heat(reach(total), post.createdAt, now) }] : [];
    }), now + (deadline - now) / 2);
    const native = atproto.filter((entry) => {
      const { post } = entry;
      const same = both.get(post.uri);
      if (same) {
        // The AppView counts our own accounts' reactions too, so only those from other servers are added to its counts.
        Object.assign(same, larger(same, { shares: post.shares + (same.outside?.shares ?? 0), talk: post.talk + (same.outside?.talk ?? 0) }), { bridged: true });
        if (!same.langs.length) same.langs = post.langs;
        same.picture ??= post.picture;
        return false;
      }
      const original = originalOf(entry);
      const carried = shared.get(post.uri) ?? { shares: 0, talk: 0 };
      if (!original) {
        const copy = copies.get(post.uri);
        if (copy) Object.assign(post, onBothNetworks(copy, post, carried));
        return true;
      }
      Object.assign(original, onBothNetworks(original, post, { shares: carried.shares + (byOurs?.get(original.uri) ?? 0), talk: carried.talk }), { bridged: true });
      return false;
    }).map(({ post }) => post);
    for (const post of fediverse.values()) if (post.unproven && post.shares < MIN_ENGAGEMENT) fediverse.delete(post.uri);

    const ranked = [[...fediverse.values()], native].map((posts) => onePerAuthor(
      posts.map((post) => ({ post, heat: heat(reach(post), post.createdAt, now) })).sort((a, b) => b.heat - a.heat).map(({ post }) => post)));
    const checked = await Promise.all(ranked.map((posts) => this.consenting(posts, deadline)));
    const accepted = checked.map((answer) => answer.posts);
    const byUri = new Map(accepted.flat().map((post) => [post.uri, post]));
    for (const post of byUri.values()) {
      if (post.langs.length) continue;
      const language = await detectLanguage(post.text);
      if (language) post.langs = [language];
    }
    const value = rankTogether(...accepted.map((posts) => posts.map((post) => post.uri))).map((uri): Listed => {
      const post = byUri.get(uri)!;
      const told = categoryOf(post.tags);
      return {
        protocol: post.protocol,
        uri,
        author: post.author,
        createdAt: new Date(post.createdAt).toISOString(),
        category: told ?? categoryOfText(post.text),
        told: told !== null,
        networks: post.bridged ? ["ap", "at"] : [post.protocol],
        langs: post.langs,
      };
    });
    this.deps.logger?.info?.("discovery: popular posts built", {
      ap: value.filter((post) => post.protocol === "ap").length,
      at: value.filter((post) => post.protocol === "at").length,
      ours: value.filter((post) => byUri.get(post.uri)?.ours).length,
      ...(reacted.status === "fulfilled" ? { reactedTo: reacted.value.found, countsRead: reacted.value.posts.length } : {}),
    });
    void this.bringAll(value);
    void this.deps.topics?.sort(value.filter((post) => !post.told).map(({ uri }) => ({ key: uri, text: byUri.get(uri)!.text, picture: byUri.get(uri)!.picture ?? null })));
    return {
      value,
      complete: served.status === "fulfilled" && indexed.status === "fulfilled" && relayed.status === "fulfilled"
        && reacted.status === "fulfilled" && reacted.value.complete && atRead && checked.every((answer) => answer.complete),
    };
  }

  /** These posts by the address of Bridgy's copy on ATProto, of those it copied. */
  private async copiesOnAt(posts: Candidate[]): Promise<Map<string, Candidate>> {
    const store = this.deps.bridgedCopies;
    if (!store) return new Map();
    const found = await Promise.all(posts.map((post) => store.getCopy({ protocol: "ap", id: post.uri })))
      .catch((error) => { this.warn("bridged copies", error); return []; });
    return new Map(found.flatMap((copy, index) => copy?.protocol === "at" ? [[copy.uri, posts[index]!] as const] : []));
  }

  /**
   * How many reactions to these posts are in both networks' counts, because Bridgy carried them over, by ATProto address.
   * Only the hottest are looked at, and only until the deadline; what isn't known by then is kept for the next list.
   */
  private async sharedReactions(posts: { atUri: string; apUri: string; heat: number }[], deadline: number): Promise<Map<string, Engagement>> {
    const found = new Map<string, Engagement>();
    const reader = this.deps.bridgedReactions;
    if (!reader || !posts.length) return found;
    const hottest = [...posts].sort((a, b) => b.heat - a.heat).slice(0, SHARED_READS);
    let next = 0;
    const all = Promise.all(Array.from({ length: Math.min(CONCURRENCY, hottest.length) }, async () => {
      while (next < hottest.length) {
        const { atUri, apUri } = hottest[next++]!;
        const { likes, shares, replies } = await reader.read(atUri, apUri);
        found.set(atUri, { shares: (likes ?? 0) + (shares ?? 0), talk: replies ?? 0 });
      }
    })).catch((error) => this.warn("reactions on both networks", error));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - this.now())); })]);
    clearTimeout(timer);
    return new Map(found);
  }

  /** Fediverse posts in our own index with enough likes and boosts, as their servers last stated them. */
  private fromIndex(now: number): Promise<Candidate[]> {
    return this.indexed(now, { range: { "engagement.likeCount": { gte: MIN_ENGAGEMENT } } }, 100);
  }

  /** Posts people reacted to through this server, with the counts their own server gives now. */
  private async fromReactions(now: number, deadline: number): Promise<{ posts: Candidate[]; found: number; complete: boolean }> {
    const uris = await this.deps.reacted?.posts.top(REACTED_CANDIDATES) ?? [];
    if (!uris.length) return { posts: [], found: 0, complete: true };
    const place = new Map(uris.map((uri, index) => [uri, index]));
    // Every reaction to a post from here passes through here, but only some to others: ours are read first.
    const found = (await this.indexed(now, { terms: { "ap.objectUri": uris } }, uris.length))
      .sort((a, b) => Number(b.ours ?? false) - Number(a.ours ?? false) || place.get(a.uri)! - place.get(b.uri)!)
      .slice(0, REACTED_READS);
    const posts: Candidate[] = [];
    let next = 0;
    let complete = true;
    // A read under way isn't waited for either: a slow server must not use up the time for checking authors.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - this.now()), null); });
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, found.length) }, async () => {
      while (next < found.length) {
        const post = found[next++]!;
        if (this.now() >= deadline) { complete = false; return; }
        const counts = await Promise.race([readOriginCounts(this.deps.reacted!.ap, post.uri).catch(() => null), late]);
        if (!counts) {
          // One of ours that can't be read is a fault to try again after; other servers fail all the time.
          if (post.ours) complete = false;
          continue;
        }
        const { likes, shares, replies } = counts;
        posts.push({
          ...post, shares: likes.total + shares.total, talk: replies.total, alone: undefined,
          outside: { shares: likes.outside + shares.outside, talk: replies.outside }, unproven: true,
        });
      }
    })).finally(() => clearTimeout(timer));
    return { posts, found: found.length, complete };
  }

  /** Recent public first posts of the fediverse in our own index that match, the most liked first. */
  private async indexed(now: number, match: Record<string, unknown>, size: number): Promise<Candidate[]> {
    const response = await this.deps.content.search({
      index: this.deps.contentIndex ?? "public-content-v1",
      body: {
        size,
        timeout: "3s",
        _source: ["ap.objectUri", "at.uri", "author.apUri", "createdAt", "engagement", "tags", "langs", "title", "text", "sourceSafety", "sourceKind", "bridge.standIn", "bridge.originEngagement"],
        query: {
          bool: {
            filter: [
              { term: { protocolPresence: "ap" } },
              { term: { isDeleted: false } },
              { range: { createdAt: { gte: new Date(now - MAX_AGE_MS).toISOString() } } },
              match,
            ],
            must_not: [...excludeHashtagOnly, { exists: { field: "replyToStableId" } }],
          },
        },
        sort: [{ "engagement.likeCount": "desc" }],
      },
    });
    if (response.body?.timed_out === true) throw new Error("popular posts query timed out");
    return asArray(response.body?.hits?.hits).flatMap((hit): Candidate[] => {
      const doc = record(record(hit)?.["_source"]) as any;
      const uri = doc?.ap?.objectUri;
      const author = doc?.author?.apUri;
      const createdAt = Date.parse(doc?.createdAt);
      if (typeof uri !== "string" || typeof author !== "string" || !Number.isFinite(createdAt)) return [];
      // An ATProto original with a fediverse copy is ranked on its own network. One of ours on both is the same post.
      const ours = doc.sourceKind === "local";
      const atUri = typeof doc.at?.uri === "string" ? doc.at.uri : undefined;
      if ((atUri && !ours) || doc.bridge?.standIn || doc.sourceSafety?.sensitive || doc.sourceSafety?.contentWarning) return [];
      const collected = (counts: any): Engagement => ({
        shares: (Number(counts?.likeCount) || 0) + (Number(counts?.repostCount) || 0), talk: Number(counts?.replyCount) || 0,
      });
      return [{
        protocol: "ap", uri, url: null, author, createdAt,
        ...collected(doc.engagement),
        ...(doc.bridge?.originEngagement ? { alone: collected(doc.bridge.originEngagement) } : {}),
        langs: languageCodes(doc.langs),
        tags: asArray(doc.tags).filter((tag): tag is string => typeof tag === "string"),
        text: [doc.title, doc.text].filter((part) => typeof part === "string").join("\n").slice(0, 5000),
        bridged: false,
        ...(ours ? { ours } : {}),
        ...(atUri ? { atUri } : {}),
      }];
    });
  }

  /** ATProto posts as they stand now, without replies and those a label keeps back. */
  private async readAt(uris: string[], copies: Map<string, Engagement>, now: number) {
    const pages = Array.from({ length: Math.ceil(uris.length / POSTS_PER_REQUEST) }, (_, i) =>
      uris.slice(i * POSTS_PER_REQUEST, (i + 1) * POSTS_PER_REQUEST));
    let complete = true;
    /** Posts a label keeps back, and those whose labels could not be read. One the AppView doesn't have has none to read. */
    const refused = new Set<string>();
    const answers = await Promise.all(pages.map((page) =>
      this.deps.appView("app.bsky.feed.getPosts", { uris: page }).catch((error) => {
        complete = false;
        for (const uri of page) refused.add(uri);
        this.warn("AppView posts", error);
        return null;
      })));
    const asked = new Set(uris);
    const posts = answers.flatMap((body) => asArray(record(body)?.["posts"])).flatMap((raw) => {
      const view = record(raw);
      const author = record(view?.["author"]);
      const post = record(view?.["record"]);
      const uri = view?.["uri"];
      const did = author?.["did"];
      if (!view || !post || typeof uri !== "string" || !asked.has(uri) || typeof did !== "string" || !DID_PATTERN.test(did)) return [];
      if (!uri.startsWith(`at://${did}/`)) return [];
      if (isExcludedFromDiscovery(bridgedRecordHost(post))) {
        refused.add(uri);
        return [];
      }
      if (hiddenByLabel(view) || hiddenByLabel(author) || hiddenByLabel({ labels: record(post["labels"])?.["values"] })) {
        refused.add(uri);
        return [];
      }
      if (post["reply"]) return [];
      const createdAt = Date.parse(String(post["createdAt"]));
      if (!Number.isFinite(createdAt) || now - createdAt > MAX_AGE_MS || createdAt > now + 5 * 60_000) return [];
      const handle = typeof author!["handle"] === "string" ? author!["handle"] : "";
      const originalUrl = handle.endsWith(".ap.brid.gy") && typeof post["bridgyOriginalUrl"] === "string" ? post["bridgyOriginalUrl"] : null;
      return [{
        originalUrl,
        post: {
          protocol: "at" as const, uri, url: null, author: did, createdAt,
          shares: (Number(view["likeCount"]) || 0) + (Number(view["repostCount"]) || 0),
          talk: (Number(view["replyCount"]) || 0) + (Number(view["quoteCount"]) || 0),
          langs: languageCodes(post["langs"]),
          tags: tagsOf(post),
          text: [post["text"], linkTitle(post)].filter((part) => typeof part === "string").join("\n").slice(0, 5000),
          picture: pictureIn(view["embed"]),
          bridged: copies.has(uri) || originalUrl !== null,
        },
      }];
    });
    return { posts, refused, complete };
  }

  /** The first posts whose authors agreed to be found, in order. */
  private async consenting(posts: Candidate[], deadline: number): Promise<{ posts: Candidate[]; complete: boolean }> {
    const passed: boolean[] = [];
    let next = 0;
    let accepted = 0;
    let complete = true;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, posts.length) }, async () => {
      while (next < posts.length && accepted < PER_NETWORK) {
        const index = next++;
        if (this.now() >= deadline) { complete = false; return; }
        const { protocol, author, ours } = posts[index]!;
        const answer = await (protocol === "at" ? this.deps.consent.checkDid(author) : this.deps.consent.checkActor(author, ours ? { ours } : {})).catch(() => null);
        if (!answer?.ok) continue;
        passed[index] = true;
        accepted += 1;
      }
    }));
    return { posts: posts.filter((_, index) => passed[index]).slice(0, PER_NETWORK), complete };
  }

  private async bringAll(posts: PopularPost[]): Promise<void> {
    const bring = this.deps.bring;
    if (!bring) return;
    let next = 0;
    await Promise.all(Array.from({ length: BRING_CONCURRENCY }, async () => {
      while (next < posts.length) {
        const { protocol, uri } = posts[next++]!;
        await bring({ protocol, uri }).catch((error) => this.warn("post read", error));
      }
    }));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private warn(source: string, error: unknown): void {
    this.deps.logger?.warn("discovery: popular posts, a part did not answer", {
      source, error: error instanceof Error ? error.message : String(error),
    });
  }
}

function onePerAuthor(posts: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return posts.filter((post) => !seen.has(post.author) && Boolean(seen.add(post.author)));
}
