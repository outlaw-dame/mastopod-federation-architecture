/**
 * Builds the discovery service from the sidecar's own parts: the OpenSearch
 * reader, the remote fetch service (signed as the instance actor, with domain
 * blocks, rate limits and moderation rules), Valkey, and the public AppView.
 *
 * Settings (all optional; discovery is on by default):
 *   DISCOVERY_APPVIEW_URL     AppView for ATProto profiles (default: AT_THREAD_BACKFILL_APPVIEW_URL, then https://public.api.bsky.app)
 *   DISCOVERY_FEDIDB_POPULAR  false leaves FediDB's popular accounts out
 *   DISCOVERY_BLUESKY_SUGGESTIONS  false leaves the accounts Bluesky suggests out
 *   DISCOVERY_BLUESKY_POPULAR  false leaves the listed well-known Bluesky accounts out; see BlueskyPopular
 *   DISCOVERY_BLUESKY_TRENDS  false leaves Bluesky's own trends out of trending
 *   DISCOVERY_FEDIVERSE_TRENDS_SERVERS  Mastodon servers whose public trends are read, comma separated (default none); see FediverseTrends
 *   DISCOVERY_CLIP_VIDEOS     false turns off PeerTube videos for Clips; see ClipVideos
 *   DISCOVERY_PODCASTS        false turns off podcast episodes; see PodcastSources
 *   DISCOVERY_FUNKWHALE_SERVERS  Funkwhale servers whose public podcasts are read, comma separated ("off": none); see PodcastSources
 *   DISCOVERY_ACTOR_SEARCH_URLS  searchActors addresses to ask, comma separated ("off": none); see PeopleSearch
 *   DISCOVERY_FEDIVERSE_SEARCH_SERVERS  Mastodon servers asked for people by name, comma separated (default mastodon.social, "off": none); see PeopleSearch
 *   DISCOVERY_FEEDS           false turns off finding and reading ATProto feeds; see FeedDirectory
 *   DISCOVERY_PAPER_FEED_SERVICES  DIDs of feed services run with this architecture, comma separated (default none)
 *   DISCOVERY_TRENDING_MIN_PEOPLE  different people a hashtag needs in a day to trend or be popular (default 5)
 *   DISCOVERY_TRENDING_BLOCKED_TAGS  hashtags never shown as trends, comma separated
 *   DISCOVERY_REACTED_POSTS   false stops counting likes, boosts and links that pass through here; see ReactedPosts, OwnPosts and OwnLinks
 *   DISCOVERY_TOPIC_PICTURES  true also reads the picture of a post with few words; measure only logs what that costs (default off)
 *   DISCOVERY_TOPIC_MODEL     true sorts posts and hashtags without a telling hashtag with a language model (default off; see TopicModel),
 *                             and finds the pages that tell the same story (SameStory)
 *   DISCOVERY_BUDGET_MS       time allowed for checking accounts per request (default 6000)
 */
import { safeGet } from "../utils/safeHttp.js";
import type { PackIndex } from "./PackIndex.js";
import { PackSuggestions } from "./PackSuggestions.js";
import { AccountConsentChecker, type ApReader, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import { AuthorPosts } from "./AuthorPosts.js";
import { AccountProfiles, screenRefuses, type ProfileScreen } from "./AccountProfiles.js";
import { BlueskyPopular } from "./BlueskyPopular.js";
import { type BridgedReactions, type ListGet, nextPage, ListRefused } from "./BridgedReactions.js";
import { NetworkSuggestions } from "./NetworkSuggestions.js";
import { apActorSources, atActorSources, PeopleSearch } from "./PeopleSearch.js";
import { LoopsCreators, MAX_CREATORS } from "./LoopsCreators.js";
import { LoopsKits } from "./LoopsKits.js";
import { PopularAccounts } from "./PopularAccounts.js";
import { FediverseTrends, hostsNamed, trendServers } from "./FediverseTrends.js";
import { FeedDirectory } from "./FeedDirectory.js";
import { FeedPosts, type ViewerRead, type SendFeedback } from "./FeedPosts.js";
import { FollowLists } from "./FollowLists.js";
import { ClipVideos, type ClipVideosRedis } from "./ClipVideos.js";
import { PodcastEpisodes } from "./PodcastEpisodes.js";
import { podcastSources, type PublicJson } from "./PodcastSources.js";
import { type PopularPost, PopularPosts } from "./PopularPosts.js";
import type { OwnLinks } from "./OwnLinks.js";
import type { BridgedCopyStore } from "../search/aliases/BridgedCopyStore.js";
import type { ReactedPosts } from "./ReactedPosts.js";
import type { OwnFeeds } from "./OwnFeeds.js";
import type { RelayFeedCounts } from "./RelayFeedCounts.js";
import type { LikedTogether } from "./LikedTogether.js";
import type { RelayPostCounts } from "./RelayPostCounts.js";
import type { RelayTagCounts } from "./RelayTagCounts.js";
import type { RelayTagPosts } from "./RelayTagPosts.js";
import { TagPosts, type TagPostsRedis } from "./TagPosts.js";
import { type ContentSearch, SuggestionService } from "./SuggestionService.js";
import { sharedModelProcess } from "./ModelProcess.js";
import { PostMeanings } from "./PostMeanings.js";
import type { AuthorChoice } from "../content-terms/AuthorChoice.js";
import { SameStory } from "./SameStory.js";
import { pictureMode, TopicModel } from "./TopicModel.js";
import { Trending } from "./Trending.js";
import { LinkPosts } from "./LinkPosts.js";
import type { RelayLinkCounts } from "./RelayLinkCounts.js";
import { TrendingLinks } from "./TrendingLinks.js";

/** Read when the environment names none: both show their podcast channels to everyone. */
const FUNKWHALE_SERVERS = "music.humanoids.be,funkwhale.juniorjpdj.pl";
/** Podcast lists are large and are read in the background. */
const PODCASTS_TIMEOUT_MS = 20_000;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 5000;

type Logger = { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };

/** A GET that returns parsed JSON, refusing redirects, slow answers and bodies over 2 MB unless told otherwise. Exported for tests. */
export async function getJson(url: string, userAgent: string, fetchImpl: typeof fetch = fetch, limits: { maxBytes?: number; timeoutMs?: number } = {}): Promise<unknown> {
  const maxBytes = limits.maxBytes ?? MAX_JSON_BYTES;
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", "user-agent": userAgent },
    redirect: "error",
    signal: AbortSignal.timeout(limits.timeoutMs ?? TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new Error("answer too large");
  const text = await response.text();
  if (text.length > maxBytes) throw new Error("answer too large");
  return JSON.parse(text);
}

export function appViewGetter(baseUrl: string, userAgent: string, fetchImpl: typeof fetch = fetch): AppViewGet {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" || base.username || base.password) throw new Error("The discovery AppView must be an https address");
  return (method, params) => {
    const url = new URL(`/xrpc/${method}`, base);
    for (const [key, value] of Object.entries(params)) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, item);
    }
    return getJson(url.toString(), userAgent, fetchImpl);
  };
}

/** Reads JSON from addresses others wrote: public ones only, and none on a server this one blocks, redirects included. */
export function outsideJson(userAgent: string, screen: ProfileScreen | undefined, logger?: Logger): PublicJson {
  return async (url, maxBytes = MAX_JSON_BYTES) => {
    const response = await safeGet(url, {
      headers: { accept: "application/json", "user-agent": userAgent },
      timeoutMs: PODCASTS_TIMEOUT_MS,
      maxBytes,
      allowHop: async (hop) => !(await screenRefuses(screen, `${hop.origin}/`, logger)),
    });
    if (response?.statusCode !== 200 || response.truncated) throw new Error(`no answer from ${new URL(url).host}`);
    return JSON.parse(response.body.toString("utf8"));
  };
}

/** Reads a public list that a post's own server gives, a page at a time, under the same rules as outsideJson. `mayAsk`: whether a server has requests left. */
export function outsideList(userAgent: string, screen: ProfileScreen | undefined, mayAsk: (host: string) => Promise<boolean>, logger?: Logger): ListGet {
  return async (url) => {
    const { host } = new URL(url);
    if (!await mayAsk(host)) throw new ListRefused(host);
    const response = await safeGet(url, {
      headers: { accept: "application/json", "user-agent": userAgent },
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_JSON_BYTES,
      maxRedirects: 0,
      allowHop: async (hop) => !(await screenRefuses(screen, `${hop.origin}/`, logger)),
    });
    if (response?.statusCode !== 200 || response.truncated) throw new Error(`no answer from ${new URL(url).host}`);
    return { body: JSON.parse(response.body.toString("utf8")), next: nextPage(response.link) };
  };
}

/** The public AppView that the environment names. */
export const discoveryAppView = (env: NodeJS.ProcessEnv, userAgent: string): AppViewGet =>
  appViewGetter(env["DISCOVERY_APPVIEW_URL"] || env["AT_THREAD_BACKFILL_APPVIEW_URL"] || "https://public.api.bsky.app", userAgent);

export function createDiscovery(options: {
  content: ContentSearch;
  ap: ApReader;
  /** Reads follow lists, with its own limit per server so they never use up the one above. */
  followsAp?: ApReader;
  /** Reads podcast shows, of which one server can have dozens, without using up what the others may ask it. */
  podcastsAp?: ApReader;
  /** Reads the Loops creators this server follows, with an allowance of its own. */
  creatorsAp?: ApReader;
  cache: DiscoveryCache;
  userAgent: string;
  /** This server's moderation, applied to every profile answer (domain blocks, subject rules). */
  profileScreen?: ProfileScreen;
  /** Valkey for the pack index (PackIndex); without it there are no pack suggestions. */
  packIndex?: PackIndex | null;
  /** Hashtags counted across everything the ATProto relays send, for trending. */
  relayTags?: Pick<RelayTagCounts, "top"> | null;
  /** Addresses of the newest ATProto posts per hashtag, for opening one. */
  relayTagPosts?: Pick<RelayTagPosts, "newest"> | null;
  /** Web pages counted across everything the ATProto relays send, and where the posts about each are. */
  relayLinks?: Pick<RelayLinkCounts, "top"> | null;
  relayLinkPosts?: Pick<RelayTagPosts, "newest"> | null;
  /** Valkey for the limits on taking in posts with a hashtag; without it none are. */
  tagPostsRedis?: TagPostsRedis | null;
  /** The posts most people liked or reposted across the ATProto relays, for popular posts. */
  relayPosts?: Pick<RelayPostCounts, "top"> | null;
  /** Videos the same people like, found across the ATProto relays, for Clips. */
  likedTogether?: Pick<LikedTogether, "of"> | null;
  /** Posts people reacted to through this server, and what reads their counts from their own, for popular posts. */
  reactedPosts?: { posts: Pick<ReactedPosts, "top" | "byOurs">; ap: ApReader } | null;
  /** Where Bridgy put copies of fediverse posts on ATProto. */
  bridgedCopies?: Pick<BridgedCopyStore, "getCopy"> | null;
  /** How many reactions Bridgy carried from one network to the other. */
  bridgedReactions?: Pick<BridgedReactions, "read"> | null;
  /** Pages people on our own Pods share, for trending links and who is talking about a page. */
  ownLinks?: Pick<OwnLinks, "top" | "posts"> | null;
  /** Whether an actor is an account of a Pod here. */
  isOurs?: (actorUri: string) => boolean;
  /** The feeds people on the ATProto relays like now, for trending feeds. */
  relayFeeds?: Pick<RelayFeedCounts, "rising"> | null;
  /** Feeds published by accounts on our Pods, and whether an account is one of those. */
  ownFeeds?: Pick<OwnFeeds, "list"> | null;
  isOurAccount?: (did: string) => Promise<boolean>;
  /** Reads the AppView as an account hosted here, for a feed its reader asked to be known to. */
  readAsViewer?: ViewerRead | null;
  /** Sends a reader's feedback to a feed's own server, signed as their account. */
  sendFeedback?: SendFeedback | null;
  /** What authors allow AI to read: without it no post is read for its meaning. */
  authorChoice?: Pick<AuthorChoice, "allows"> | null;
  /** Has a popular post read from its author's server and passed on to search and the app. */
  bringPost?: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<unknown>;
  /** Whether a post was read and passed on recently already. */
  hasPost?: (post: Pick<PopularPost, "protocol" | "uri">) => Promise<boolean>;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
}): SuggestionService {
  const env = options.env ?? process.env;
  const appView = discoveryAppView(env, options.userAgent);
  const consent = new AccountConsentChecker({ ap: options.ap, appView, cache: options.cache, ...(options.isOurs ? { isOurs: options.isOurs } : {}), logger: options.logger });
  const profiles = new AccountProfiles({
    ap: options.ap,
    appView,
    cache: options.cache,
    ...(options.profileScreen ? { screen: options.profileScreen } : {}),
    logger: options.logger,
  });
  const popular = env["DISCOVERY_FEDIDB_POPULAR"] === "false"
    ? null
    : new PopularAccounts({ cache: options.cache, ap: options.ap, getJson: (url) => getJson(url, options.userAgent), logger: options.logger });
  const budget = Number.parseInt(env["DISCOVERY_BUDGET_MS"] ?? "", 10);
  const budgetMs = Number.isFinite(budget) && budget >= 500 ? Math.min(budget, 20_000) : 6000;
  const packs = options.packIndex
    ? new PackSuggestions({
      index: options.packIndex,
      appView,
      ap: options.ap,
      consent,
      cache: options.cache,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      budgetMs,
      logger: options.logger,
    })
    : null;
  // Off unless set: Loops' robots.txt asks automated readers to stay out of the address this list is at.
  const kits = env["DISCOVERY_LOOPS_KITS"] !== "true"
    ? null
    : new LoopsKits({
      getJson: (url) => getJson(url, options.userAgent),
      ap: options.ap,
      cache: options.cache,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      logger: options.logger,
    });
  const creatorsMax = Number.parseInt(env["AP_LOOPS_CREATORS_MAX"] ?? "", 10);
  const loopsCreators = env["AP_FOLLOW_LOOPS_CREATORS"] !== "false"
    ? new LoopsCreators({
      kits,
      ap: options.creatorsAp ?? options.ap,
      cache: options.cache,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      ...(creatorsMax >= 0 ? { max: Math.min(MAX_CREATORS, creatorsMax) } : {}),
      logger: options.logger,
    })
    : null;
  const servers = trendServers(env);
  const fediverse = servers.length
    ? new FediverseTrends({
      servers,
      getJson: (url) => getJson(url, options.userAgent),
      ...(options.profileScreen ? { isDomainBlocked: (host) => options.profileScreen!.isDomainBlocked(host) } : {}),
      logger: options.logger,
    })
    : null;
  const clipVideos = env["DISCOVERY_CLIP_VIDEOS"] !== "false" && options.tagPostsRedis && options.bringPost
    ? new ClipVideos({
      redis: options.tagPostsRedis as ClipVideosRedis,
      getJson: (url, maxBytes) => getJson(url, options.userAgent, fetch, { timeoutMs: PODCASTS_TIMEOUT_MS, ...(maxBytes ? { maxBytes } : {}) }),
      consent,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      bring: options.bringPost,
      ...(options.hasPost ? { has: options.hasPost } : {}),
      logger: options.logger,
    })
    : null;
  const tagPosts = options.tagPostsRedis && options.bringPost
    ? new TagPosts({
      redis: options.tagPostsRedis,
      relayPosts: options.relayTagPosts,
      content: options.content,
      fediverse,
      videos: clipVideos,
      consent,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      bring: options.bringPost,
      budgetMs,
      logger: options.logger,
    })
    : null;
  const authorPosts = options.tagPostsRedis && options.bringPost
    ? new AuthorPosts({
      redis: options.tagPostsRedis,
      ap: options.ap,
      appView,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      bring: options.bringPost,
      getJson: outsideJson(options.userAgent, options.profileScreen, options.logger),
      logger: options.logger,
    })
    : null;
  const feedsOn = env["DISCOVERY_FEEDS"] !== "false";
  const screen = options.profileScreen ? { screen: options.profileScreen } : {};
  const feeds = feedsOn
    ? new FeedDirectory({
      cache: options.cache,
      appView,
      relayFeeds: options.relayFeeds,
      ...screen,
      ownFeeds: options.ownFeeds,
      isOurAccount: options.isOurAccount,
      paperServices: new Set((env["DISCOVERY_PAPER_FEED_SERVICES"] ?? "").split(",").map((did) => did.trim()).filter(Boolean)),
      logger: options.logger,
    })
    : null;
  const feedPosts = feedsOn && options.tagPostsRedis && options.bringPost
    ? new FeedPosts({
      redis: options.tagPostsRedis,
      appView,
      readAsViewer: options.readAsViewer,
      sendFeedback: options.sendFeedback,
      ...screen,
      bring: options.bringPost,
      logger: options.logger,
    })
    : null;
  const getPodcasts: PublicJson = (url, maxBytes) => getJson(url, options.userAgent, fetch, { timeoutMs: PODCASTS_TIMEOUT_MS, ...(maxBytes ? { maxBytes } : {}) });
  const podcasts = env["DISCOVERY_PODCASTS"] === "false" ? null : new PodcastEpisodes({
    sources: podcastSources({
      getJson: getPodcasts,
      getOutsideJson: outsideJson(options.userAgent, options.profileScreen, options.logger),
      ap: options.podcastsAp ?? options.ap,
      appView,
      cache: options.cache,
      onError: (part, error) => options.logger?.warn("discovery: podcasts could not be read", { part, error: error instanceof Error ? error.message : String(error) }),
    }, hostsNamed("DISCOVERY_FUNKWHALE_SERVERS", env["DISCOVERY_FUNKWHALE_SERVERS"] ?? FUNKWHALE_SERVERS)),
    cache: options.cache,
    ...screen,
    logger: options.logger,
  });
  const minPeople = Number.parseInt(env["DISCOVERY_TRENDING_MIN_PEOPLE"] ?? "", 10);
  const topics = env["DISCOVERY_TOPIC_MODEL"] === "true" ? new TopicModel({
    cache: options.cache,
    process: sharedModelProcess(env),
    pictures: pictureMode(env["DISCOVERY_TOPIC_PICTURES"]),
    getPicture: async (url) => {
      const response = await safeGet(url, { headers: { accept: "image/webp,image/jpeg,image/png", "user-agent": options.userAgent }, timeoutMs: 5000, maxBytes: 3 * 1024 * 1024, allowHop: async (hop) => !(await screenRefuses(options.profileScreen, `${hop.origin}/`, options.logger)) });
      return response?.statusCode === 200 && !response.truncated && response.contentType.startsWith("image/") ? response.body : null;
    },
    logger: options.logger,
  }) : null;
  return new SuggestionService({
    network: env["DISCOVERY_BLUESKY_SUGGESTIONS"] === "false"
      ? null
      : new NetworkSuggestions({ cache: options.cache, appView, logger: options.logger }),
    blueskyPopular: env["DISCOVERY_BLUESKY_POPULAR"] === "false"
      ? null
      : new BlueskyPopular({ cache: options.cache, appView, logger: options.logger }),
    people: new PeopleSearch({
      sources: atActorSources(env, options.userAgent),
      apSources: apActorSources(env, options.userAgent),
      content: options.content,
      consent,
      profiles,
      ap: options.ap,
      appView,
      popular,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      cache: options.cache,
      budgetMs,
      logger: options.logger,
    }),
    trending: new Trending({
      content: options.content,
      cache: options.cache,
      relayTags: options.relayTags,
      topics,
      fediverse,
      ...(tagPosts ? { onListed: (tags: string[]) => void tagPosts.warm(tags) } : {}),
      blueskyTrends: env["DISCOVERY_BLUESKY_TRENDS"] === "false" ? null : appView,
      ...(Number.isFinite(minPeople) && minPeople >= 1 ? { minPeople } : {}),
      blockedTags: (env["DISCOVERY_TRENDING_BLOCKED_TAGS"] ?? "").split(",").map((tag) => tag.trim()).filter(Boolean),
      logger: options.logger,
    }),
    tagPosts,
    authorPosts,
    linkPosts: options.tagPostsRedis && options.bringPost
      ? new LinkPosts({ redis: options.tagPostsRedis, relayPosts: options.relayLinkPosts, fediverse, ownLinks: options.ownLinks, consent, ...(options.profileScreen ? { screen: options.profileScreen } : {}), bring: options.bringPost, ...(options.hasPost ? { has: options.hasPost } : {}), budgetMs, logger: options.logger })
      : null,
    trendingLinks: fediverse
      ? new TrendingLinks({ fediverse, relayLinks: options.relayLinks, ownLinks: options.ownLinks, cache: options.cache, ...(options.profileScreen ? { screen: options.profileScreen } : {}), logger: options.logger })
      : null,
    meanings: topics && options.authorChoice ? new PostMeanings({ cache: options.cache, process: sharedModelProcess(env), choice: options.authorChoice, logger: options.logger }) : null,
    sameStory: topics ? new SameStory({ cache: options.cache, process: sharedModelProcess(env), logger: options.logger }) : null,
    feeds,
    feedPosts,
    podcasts,
    clipVideos,
    likedTogether: options.likedTogether ?? null,
    loopsCreators,
    popularPosts: new PopularPosts({
      content: options.content,
      cache: options.cache,
      consent,
      appView,
      relayPosts: options.relayPosts,
      reacted: options.reactedPosts,
      bridgedCopies: options.bridgedCopies,
      bridgedReactions: options.bridgedReactions,
      fediverse,
      topics,
      ...(options.profileScreen ? { screen: options.profileScreen } : {}),
      ...(options.bringPost ? { bring: options.bringPost } : {}),
      budgetMs,
      logger: options.logger,
    }),
    content: options.content,
    consent,
    profiles,
    followLists: new FollowLists({ ap: options.followsAp ?? options.ap, appView, cache: options.cache, logger: options.logger }),
    popular,
    cache: options.cache,
    packs,
    kits,
    budgetMs,
    logger: options.logger,
  });
}
