/**
 * Follow suggestions for a set of interest hashtags, on both protocols.
 *
 * Where candidates come from:
 *  - posts_tag: authors of recent public posts with those hashtags in
 *    public-content-v1, which holds what our relays bring in from the wider
 *    fediverse and what the firehose brings in from ATProto. The index only
 *    holds posts whose authors allowed search.
 *  - featured_tag: a candidate whose Mastodon featured hashtags include one of
 *    the interest's tags ranks first; featured tags say what an account is about.
 *  - popular: FediDB's most followed accounts and the accounts Bluesky suggests
 *    to anyone, a few slots after the matches.
 *
 * Matches from the two networks are checked in turn, so the one that sends more
 * posts doesn't use up the checks.
 *
 * Every candidate then passes AccountConsentChecker (indexable on ActivityPub,
 * not hidden from logged-out viewers on ATProto, no no-indexing tag in its bio or
 * pinned posts). A candidate that can't be checked in time is left out, not
 * suggested unchecked. The caller sends only hashtags: nothing about who asks.
 */
import { TAG_PATTERN } from "./FollowedTags.js";
import { excludeHashtagOnly } from "../search/queries/HashtagOnlyPosts.js";
import { createHash } from "node:crypto";
import { networkTotals, shownByNetwork, type AccountConsentChecker, type DiscoveryCache, type SuggestableAccount } from "./AccountConsent.js";
import type { AccountProfiles } from "./AccountProfiles.js";
import type { FeedDirectory } from "./FeedDirectory.js";
import type { FeedPosts } from "./FeedPosts.js";
import type { FollowLists } from "./FollowLists.js";
import type { LoopsCreators } from "./LoopsCreators.js";
import type { LoopsKits } from "./LoopsKits.js";
import type { PackSuggestions } from "./PackSuggestions.js";
import type { BlueskyPopular } from "./BlueskyPopular.js";
import type { NetworkSuggestions } from "./NetworkSuggestions.js";
import { alternate, type PeopleSearch } from "./PeopleSearch.js";
import type { PopularAccounts } from "./PopularAccounts.js";
import type { LikedTogether } from "./LikedTogether.js";
import type { ClipVideos } from "./ClipVideos.js";
import type { PodcastEpisodes } from "./PodcastEpisodes.js";
import type { PopularPosts } from "./PopularPosts.js";
import type { LinkPosts } from "./LinkPosts.js";
import type { PostMeanings } from "./PostMeanings.js";
import type { SameStory } from "./SameStory.js";
import type { TrendingLinks } from "./TrendingLinks.js";
import type { AuthorPosts } from "./AuthorPosts.js";
import type { TagPosts } from "./TagPosts.js";
import type { Trending } from "./Trending.js";
import { onePerPerson } from "./CrossNetwork.js";

export type SuggestionReason = "featured_tag" | "posts_tag" | "popular";

export interface Suggestion extends Omit<SuggestableAccount, "featuredTags"> {
  reason: SuggestionReason;
  /** The asked hashtags this account matched. */
  tags: string[];
}

export interface ContentSearch {
  search(params: { index: string; body: Record<string, unknown> }): Promise<{ body: any }>;
}

export const MAX_TAGS = 200;
export const MAX_LIMIT = 50;
const RESULT_TTL_SECONDS = 10 * 60;
const WINDOW_DAYS = 30;
/** Authors read from the index per protocol. */
const AUTHORS_PER_PROTOCOL = 60;
/** At most this many accounts are checked per request; the rest wait for the next ask (their answers are kept). */
const MAX_CHECKS = 56;
const CONCURRENCY = 6;
const POPULAR_SLOTS = 5;
/** Popular accounts considered per network, as some won't pass the check. */
const POPULAR_LEADS = 10;
/** The same when popular accounts are the whole list. Many are refused, and those already checked are kept, so later lists cost little. */
const POPULAR_ONLY_LEADS = 20;
const POPULAR_WAIT_MS = 2000;
/** When popular accounts are all there is to show, they are worth a longer wait. */
const POPULAR_ONLY_WAIT_MS = 4500;

/** Lower case, no #, letters/digits/underscore only, without repeats. Exported for tests. */
export function normalizeTags(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<string>();
  for (const value of input) {
    if (typeof value !== "string") continue;
    const tag = value.trim().replace(/^#+/u, "").normalize("NFKC").toLowerCase();
    if (TAG_PATTERN.test(tag)) out.add(tag);
    if (out.size >= MAX_TAGS) break;
  }
  return [...out];
}

interface Candidate {
  protocol: "ap" | "at";
  id: string;
  posts: number;
  tags: Set<string>;
  popularRank?: number;
}

async function mapLimited<T, R>(items: T[], limit: number, deadline: number, fn: (item: T) => Promise<R>): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && Date.now() < deadline) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The best by score, with a third of the places kept for each network that can
 * fill them, so the one with more posts doesn't fill the list. Keeps score order.
 */
function withBothNetworks<T extends { suggestion: Suggestion }>(byScore: T[], places: number): T[] {
  const kept = new Set((["ap", "at"] as const).flatMap((protocol) =>
    byScore.filter((m) => m.suggestion.protocol === protocol).slice(0, Math.floor(places / 3))));
  for (const m of byScore) {
    if (kept.size >= places) break;
    kept.add(m);
  }
  return byScore.filter((m) => kept.has(m));
}

export class SuggestionService {
  constructor(private readonly deps: {
    content: ContentSearch;
    contentIndex?: string;
    consent: AccountConsentChecker;
    /** What an app shows for accounts it lists (a starter pack's people). */
    profiles?: AccountProfiles | null;
    /** Whom an account follows, when it shows that. */
    followLists?: FollowLists | null;
    popular?: PopularAccounts | null;
    /** Well-known Bluesky accounts, a few each day. */
    blueskyPopular?: Pick<BlueskyPopular, "leads"> | null;
    /** Accounts Bluesky suggests to anyone. */
    network?: Pick<NetworkSuggestions, "leads"> | null;
    /** Search for people by name or handle, and trending hashtags, for an app's explore page. */
    people?: PeopleSearch | null;
    trending?: Trending | null;
    popularPosts?: PopularPosts | null;
    podcasts?: PodcastEpisodes | null;
    clipVideos?: ClipVideos | null;
    /** Videos the same people like, for Clips. */
    likedTogether?: Pick<LikedTogether, "of"> | null;
    /** The Loops creators this server follows. */
    loopsCreators?: LoopsCreators | null;
    /** Web pages many people share, when servers to read them from are set. */
    trendingLinks?: TrendingLinks | null;
    sameStory?: SameStory | null;
    meanings?: PostMeanings | null;
    /** Finds and takes in the posts about a web page someone opens. */
    linkPosts?: LinkPosts | null;
    /** Takes in recent posts with a hashtag someone opens. */
    tagPosts?: TagPosts | null;
    /** Takes in the posts of an account whose profile someone opens. */
    authorPosts?: AuthorPosts | null;
    /** ATProto feeds: finding them, and the posts of one someone opens. */
    feeds?: FeedDirectory | null;
    feedPosts?: FeedPosts | null;
    /** Starter packs and collections matched to the same hashtags, when the pack index is built. */
    packs?: PackSuggestions | null;
    /** Loops' popular starter kits. */
    kits?: LoopsKits | null;
    cache: DiscoveryCache;
    /** Time allowed for checking accounts, so the answer comes back before the caller gives up. */
    budgetMs?: number;
    now?: () => number;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  }) {}

  /** The consent check that suggestions use, for callers that check accounts one by one (starter packs). */
  get consent(): AccountConsentChecker {
    return this.deps.consent;
  }

  /** The profile reader for listed accounts, when built. */
  get profiles(): AccountProfiles | null {
    return this.deps.profiles ?? null;
  }

  get followLists(): FollowLists | null {
    return this.deps.followLists ?? null;
  }

  /** Pack suggestions, when the pack index is built. */
  get kits(): LoopsKits | null {
    return this.deps.kits ?? null;
  }

  get packs(): PackSuggestions | null {
    return this.deps.packs ?? null;
  }

  get people(): PeopleSearch | null {
    return this.deps.people ?? null;
  }

  get trending(): Trending | null {
    return this.deps.trending ?? null;
  }

  get authorPosts(): AuthorPosts | null {
    return this.deps.authorPosts ?? null;
  }

  get feeds(): FeedDirectory | null {
    return this.deps.feeds ?? null;
  }

  get feedPosts(): FeedPosts | null {
    return this.deps.feedPosts ?? null;
  }

  get tagPosts(): TagPosts | null {
    return this.deps.tagPosts ?? null;
  }

  get linkPosts(): LinkPosts | null {
    return this.deps.linkPosts ?? null;
  }

  get loopsCreators(): LoopsCreators | null {
    return this.deps.loopsCreators ?? null;
  }

  get likedTogether(): Pick<LikedTogether, "of"> | null {
    return this.deps.likedTogether ?? null;
  }

  get clipVideos(): ClipVideos | null {
    return this.deps.clipVideos ?? null;
  }

  get podcasts(): PodcastEpisodes | null {
    return this.deps.podcasts ?? null;
  }

  get trendingLinks(): TrendingLinks | null {
    return this.deps.trendingLinks ?? null;
  }

  /** Null when the model is off. */
  get meanings(): PostMeanings | null {
    return this.deps.meanings ?? null;
  }

  get sameStory(): SameStory | null {
    return this.deps.sameStory ?? null;
  }

  get popularPosts(): PopularPosts | null {
    return this.deps.popularPosts ?? null;
  }

  /** Accounts for these hashtags. With popularOnly, no hashtags is not an empty answer but popular accounts alone. */
  async suggest(tags: string[], limit: number, options: { popularOnly?: boolean } = {}): Promise<Suggestion[]> {
    const wanted = normalizeTags(tags);
    const size = Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit) || 20));
    if (!wanted.length && !options.popularOnly) return [];

    const key = `discovery:suggest:v3:${createHash("sha256").update(`${size}\n${[...wanted].sort().join("\n")}`).digest("hex")}`;
    const hit = await this.deps.cache.get(key).catch(() => null);
    if (hit) {
      try { return JSON.parse(hit) as Suggestion[]; } catch { /* rebuild */ }
    }

    const now = this.deps.now ?? Date.now;
    const deadline = now() + (this.deps.budgetMs ?? 6000);
    // Beside interest matches popular accounts are a garnish: a slow FediDB or WebFinger answer doesn't hold up the list.
    let popularLate = false;
    const popularInTime = Promise.race([
      this.popularLeads(wanted.length ? POPULAR_LEADS : POPULAR_ONLY_LEADS).catch(() => [] as Candidate[]),
      new Promise<Candidate[]>((resolve) => setTimeout(() => { popularLate = true; resolve([]); }, wanted.length ? POPULAR_WAIT_MS : POPULAR_ONLY_WAIT_MS).unref?.()),
    ]);
    const [authors, popular] = await Promise.all([wanted.length ? this.taggedAuthors(wanted) : [], popularInTime]);
    const withoutPopular = popularLate;

    // Interest matches first (most posts with the tags), then a few popular accounts.
    const best = authors.sort((a, b) => b.tags.size - a.tags.size || b.posts - a.posts);
    const ranked = alternate(best.filter((c) => c.protocol === "ap"), best.filter((c) => c.protocol === "at"))
      .slice(0, MAX_CHECKS - popular.length);
    const seen = new Set(ranked.map((c) => `${c.protocol}:${c.id}`));
    for (const lead of popular) {
      if (seen.has(`${lead.protocol}:${lead.id}`)) continue;
      seen.add(`${lead.protocol}:${lead.id}`);
      ranked.push(lead);
    }

    const answers = await mapLimited(ranked, CONCURRENCY, deadline, async (candidate) =>
      candidate.protocol === "ap" ? this.deps.consent.checkActor(candidate.id) : this.deps.consent.checkDid(candidate.id),
    );

    const matched: { suggestion: Suggestion; score: number }[] = [];
    const popularOut: Suggestion[] = [];
    const ids = new Set<string>();
    ranked.forEach((candidate, index) => {
      const answer = answers[index];
      if (!answer?.ok) return;
      const account = answer.account;
      const identity = account.actorUri ?? account.did!;
      if (ids.has(identity)) return;
      ids.add(identity);
      const featured = account.featuredTags.filter((tag) => wanted.includes(tag));
      const tagsMatched = [...new Set([...candidate.tags, ...featured])];
      const { featuredTags: _featured, ...shown } = account;
      if (candidate.popularRank !== undefined && !tagsMatched.length) {
        popularOut.push({ ...shown, reason: "popular", tags: [] });
        return;
      }
      matched.push({
        suggestion: { ...shown, reason: featured.length ? "featured_tag" : "posts_tag", tags: tagsMatched.slice(0, 10) },
        score: featured.length * 3 + tagsMatched.length + Math.log1p(candidate.posts),
      });
    });
    matched.sort((a, b) => b.score - a.score);
    const places = Math.max(0, size - Math.min(POPULAR_SLOTS, popularOut.length));
    const people = withBothNetworks(matched, places);

    // Someone bridged to the other network is one person.
    const result = onePerPerson([...people.map((m) => m.suggestion), ...popularOut]).slice(0, size);
    this.deps.logger?.info?.("discovery: suggestions built", {
      ...networkTotals(ranked.map(({ protocol }, index) => ({ protocol, answer: answers[index] }))),
      shown: shownByNetwork(result),
      withoutPopular,
    });
    // Keep only a complete answer, so a slow first ask doesn't fix a short list for ten minutes.
    if (now() < deadline && !withoutPopular) await this.deps.cache.set(key, JSON.stringify(result), "EX", RESULT_TTL_SECONDS).catch(() => undefined);
    return result;
  }

  private async taggedAuthors(tags: string[]): Promise<Candidate[]> {
    const since = new Date((this.deps.now ?? Date.now)() - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const authorAgg = (field: string) => ({
      terms: { field, size: AUTHORS_PER_PROTOCOL },
      aggs: { tags: { terms: { field: "tags", include: tags, size: 10 } } },
    });
    let response: { body: any };
    try {
      response = await this.deps.content.search({
        index: this.deps.contentIndex ?? "public-content-v1",
        body: {
          size: 0,
          query: {
            bool: {
              filter: [
                { terms: { tags } },
                { term: { isDeleted: false } },
                { range: { createdAt: { gte: since } } },
              ],
              must_not: excludeHashtagOnly,
            },
          },
          aggs: {
            ap: { filter: { exists: { field: "author.apUri" } }, aggs: { authors: authorAgg("author.apUri") } },
            at: {
              filter: { bool: { must: [{ exists: { field: "author.did" } }], must_not: [{ exists: { field: "author.apUri" } }] } },
              aggs: { authors: authorAgg("author.did") },
            },
          },
        },
      });
    } catch (error) {
      this.deps.logger?.warn("discovery: tag search failed", { error: error instanceof Error ? error.message : String(error) });
      return [];
    }
    const out: Candidate[] = [];
    for (const protocol of ["ap", "at"] as const) {
      for (const bucket of response.body?.aggregations?.[protocol]?.authors?.buckets ?? []) {
        if (typeof bucket?.key !== "string") continue;
        out.push({
          protocol,
          id: bucket.key,
          posts: Number(bucket.doc_count) || 0,
          tags: new Set((bucket.tags?.buckets ?? []).map((b: any) => String(b.key))),
        });
      }
    }
    return out;
  }

  /** Popular accounts from both networks, in turn. */
  private async popularLeads(count: number): Promise<Candidate[]> {
    const lead = (protocol: "ap" | "at", id: string, rank: number): Candidate =>
      ({ protocol, id, posts: 0, tags: new Set<string>(), popularRank: rank });
    const [ap, at] = await Promise.all([
      (async () => {
        const popular = this.deps.popular;
        if (!popular) return [];
        const leads = (await popular.leads()).slice(0, count);
        const actors = await Promise.all(leads.map((entry) => popular.actorFor(entry).catch(() => null)));
        return leads.flatMap((entry, index) => (actors[index] ? [lead("ap", actors[index]!, entry.rank)] : []));
      })().catch(() => [] as Candidate[]),
      (async () => {
        const [listed, suggested] = await Promise.all([
          this.deps.blueskyPopular?.leads(count).catch(() => [] as string[]) ?? [],
          this.deps.network?.leads().catch(() => [] as string[]) ?? [],
        ]);
        return [...new Set(alternate(listed, suggested))].slice(0, count).map((did, index) => lead("at", did, index + 1));
      })().catch(() => [] as Candidate[]),
    ]);
    return alternate(ap, at);
  }
}
