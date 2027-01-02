/**
 * POST /internal/discovery/suggestions — follow suggestions for interest hashtags.
 *
 * POST /internal/discovery/consent — whether accounts asked to be found, by the
 * same check suggestions use (indexable on ActivityPub, not hidden from
 * logged-out viewers on ATProto, no no-indexing tag in bio or pinned posts on
 * either). The Pod provider asks before it lists an account in a starter pack.
 *
 *   { "accounts": [{ "actorUri": "https://…" }, { "did": "did:plc:…" }] }
 *   → { "results": [{ "actorUri": "https://…", "ok": true }, { "did": "did:plc:…", "ok": false, "reason": "opt_out_tag" }] }
 *
 * With "allowHiddenFromLoggedOut": true, an ATProto account isn't refused only because it hides from logged-out
 * viewers. Starter packs ask this way: Bluesky lets anyone add such an account too.
 *
 * With "show": true, an account that said yes also comes with what to show for it, under "account".
 *
 * "unreadable" means the account could not be checked just now, not that it said no.
 *
 * Internal: the caller sends the sidecar token. The body is the interests'
 * hashtags and a limit, nothing about who is asking.
 *
 *   { "tags": ["ai", "artificialintelligence"], "limit": 30 }
 *   → { "accounts": [{ protocol, actorUri, did, handle, displayName, avatarUrl, summary, reason, tags }] }
 *
 * POST /internal/discovery/follows — whom one account follows, when it shows that to everyone (FollowLists).
 *
 * POST /internal/discovery/search-people — people by name, handle or address on both networks (PeopleSearch).
 * POST /internal/discovery/trending — hashtags that clearly rise in what the relays bring in, with Bluesky's as an extra (Trending).
 * POST /internal/discovery/popular-tags — the hashtags most people use now, rising or not (Trending).
 *
 * POST /internal/discovery/trending-links — web pages many people share now on both networks (TrendingLinks).
 * POST /internal/discovery/same-story — which of some web pages are about the same event, by their headlines (SameStory).
 * POST /internal/discovery/meanings — what public posts mean, as numbers to compare (PostMeanings).
 * POST /internal/discovery/link-posts — finds the posts about a web page and takes them in (LinkPosts).
 * POST /internal/discovery/popular-posts — popular posts on both networks, ranked together (PopularPosts).
 *
 * POST /internal/discovery/liked-together — for Bluesky videos, those the same people like (LikedTogether).
 * POST /internal/discovery/clip-videos — popular PeerTube videos that Clips shows whatever their length (ClipVideos).
 * POST /internal/discovery/podcasts — popular podcast episodes, and new ones of popular shows, on both networks (PodcastEpisodes).
 *
 * POST /internal/discovery/posts — takes single posts in by their address, such as those other posts quote (AuthorPosts.bringPosts).
 * POST /internal/discovery/author-posts — lists an account's posts where it lives and takes them in, for its profile (AuthorPosts).
 * POST /internal/discovery/community-posts — what a fediverse community last passed on to its members, which is taken in (AuthorPosts.community).
 * POST /internal/discovery/featured — an account's pinned posts, which are taken in, and its featured hashtags (AuthorPosts).
 * POST /internal/discovery/tag-posts — takes in recent posts with a hashtag, for its page (TagPosts).
 *
 * POST /internal/discovery/feeds, search-feeds, feed-info — ATProto feeds to offer, by name, by address (FeedDirectory).
 * Those for adults only with "adult": true.
 * POST /internal/discovery/feed-posts — the posts of a feed someone opens, which are then taken in (FeedPosts).
 * POST /internal/discovery/feed-feedback — a reader's "more like this" or "less like this", for the feed's own server (FeedPosts.feedback).
 *
 * POST /internal/discovery/pack-suggestions — public starter packs and collections about those hashtags, on both
 * protocols, whose curators asked to be found (PackSuggestions). Same body, with "adult": true where packs for adults
 * may be among them (left out otherwise; pack-search takes it too):
 *   → { "packs": [{ uri, protocol, curator, curatorHandle, name, description, members, joined, tags }] }
 * POST /internal/discovery/popular-kits — popular starter kits on Loops (LoopsKits). { limit }
 *   → { "packs": [the same, with avatar and banner] }
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { MAX_LIMIT, MAX_TAGS, type SuggestionService } from "./SuggestionService.js";
import { MAX_POPULAR_KITS } from "./LoopsKits.js";
import { MAX_PACK_LIMIT } from "./PackSuggestions.js";
import { MAX_PEOPLE_LIMIT, MAX_QUERY_LENGTH, normalizePeopleQuery } from "./PeopleSearch.js";
import { type Category, isCategory } from "./Categories.js";
import { languageCodes } from "./Languages.js";
import { MAX_CLIP_VIDEOS } from "./ClipVideos.js";
import { MAX_ASKED } from "./LikedTogether.js";
import { MAX_EPISODES } from "./PodcastEpisodes.js";
import { MAX_POPULAR } from "./PopularPosts.js";
import { MAX_TRENDS } from "./Trending.js";
import { MAX_LINKS } from "./TrendingLinks.js";
import { type Headline, MAX_HEADLINE, MAX_STORY_PAGES, MAX_SUBJECTS, type Subject } from "./SameStory.js";
import { MAX_MEANING_TEXT, MAX_MEANINGS, type PostWords } from "./PostMeanings.js";
import { pageOf } from "./SharedLinks.js";
import { MAX_WARM_TAGS, tagToOpen } from "./TagPosts.js";
import { MAX_FEED_INFO, MAX_FEED_PEOPLE, MAX_FEED_SEARCH, MAX_FEED_TAGS, MAX_FEEDS } from "./FeedDirectory.js";
import { MAX_CURSOR, MAX_FEED_PAGE, MAX_TOKEN, POST_URI } from "./FeedPosts.js";
import { FEED_URI } from "./RelayFeedCounts.js";
import type { ConsentAnswer } from "./AccountConsent.js";
import { followerIdFor, type FollowedTags, MAX_TAGS_PER_FOLLOWER } from "./FollowedTags.js";

export const MAX_CONSENT_ACCOUNTS = 50;
export const MAX_PROFILE_ACCOUNTS = 50;
const CONSENT_CONCURRENCY = 6;
const HTTPS_ACTOR = /^https?:\/\/[^\s#?]{1,2040}$/u;
const DID = /^did:(plc|web):[a-zA-Z0-9._:%-]{1,2000}$/u;

type ConsentRequest = { actorUri: string } | { did: string };

function consentRequests(value: unknown): ConsentRequest[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CONSENT_ACCOUNTS) return null;
  const out: ConsentRequest[] = [];
  for (const item of value) {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    const actorUri = entry?.["actorUri"];
    const did = entry?.["did"];
    if (typeof actorUri === "string" && did === undefined && HTTPS_ACTOR.test(actorUri)) out.push({ actorUri });
    else if (typeof did === "string" && actorUri === undefined && DID.test(did)) out.push({ did });
    else return null;
  }
  return out;
}

async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let start = 0; start < items.length; start += size) {
    out.push(...(await Promise.all(items.slice(start, start + size).map(fn))));
  }
  return out;
}

/** The JSON object sent, or an empty one. The sidecar's server hands JSON bodies on as text, for signature checks. */
function jsonBody(req: FastifyRequest): Record<string, unknown> {
  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return {};
    }
  }
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

/** Whether the request carries the sidecar token as a Bearer credential (compared in constant time). */
export function bearerAuthorized(req: FastifyRequest, token: string): boolean {
  return authorized(req, token);
}

function isPostWords(value: unknown): value is PostWords {
  const { text, author } = (value ?? {}) as Record<string, unknown>;
  return typeof text === "string" && text.length <= MAX_MEANING_TEXT && typeof author === "string" && (HTTPS_ACTOR.test(author) || DID.test(author));
}

function authorized(req: FastifyRequest, token: string): boolean {
  if (!token) return false;
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const [scheme, supplied, ...extra] = header.split(" ");
  if (scheme !== "Bearer" || typeof supplied !== "string" || extra.length) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerDiscoveryRoutes(app: FastifyInstance, deps: {
  sidecarToken: string;
  suggestions?: SuggestionService | null;
  followedTags?: FollowedTags | null;
  /** Called after a follower's tags change (the relay service follows or drops tag relays). */
  onFollowedTagsChanged?: () => void;
  logger?: { error(message: string, meta?: Record<string, unknown>): void };
}): void {
  /**
   * PUT /internal/followed-tags { webId, tags } — the Pod provider's whole list
   * of a person's followed hashtags, sent whenever it changes. Only a hash of
   * the WebID is kept.
   */
  if (deps.followedTags) {
    const followedTags = deps.followedTags;
    app.put("/internal/followed-tags", { bodyLimit: 256 * 1024 }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
      const body = jsonBody(req);
      const webId = body["webId"];
      const tags = body["tags"];
      if (typeof webId !== "string" || !/^https?:\/\/\S{1,2040}$/u.test(webId) || !Array.isArray(tags) || tags.length > MAX_TAGS_PER_FOLLOWER) {
        return reply.code(400).send({ error: "invalid_request", message: `send webId and a list of at most ${MAX_TAGS_PER_FOLLOWER} tags` });
      }
      try {
        const result = await followedTags.setFollowerTags(followerIdFor(webId), tags);
        deps.onFollowedTagsChanged?.();
        return result;
      } catch (error) {
        deps.logger?.error("followed tags: update failed", { error: error instanceof Error ? error.message : String(error) });
        return reply.code(503).send({ error: "unavailable" });
      }
    });
  }

  if (!deps.suggestions) return;
  const suggestions = deps.suggestions;
  app.post("/internal/discovery/consent", { bodyLimit: 128 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const body = jsonBody(req);
    const accounts = consentRequests(body["accounts"]);
    if (!accounts) {
      return reply.code(400).send({
        error: "invalid_request",
        message: `accounts must be 1 to ${MAX_CONSENT_ACCOUNTS} entries, each { actorUri } (http or https) or { did } (did:plc or did:web)`,
      });
    }
    const consent = suggestions.consent;
    const show = body["show"] === true;
    const allowHiddenFromLoggedOut = body["allowHiddenFromLoggedOut"] === true;
    const results = await inBatches(accounts, CONSENT_CONCURRENCY, async (account) => {
      let answer: ConsentAnswer;
      try {
        answer = "did" in account ? await consent.checkDid(account.did, { allowHiddenFromLoggedOut }) : await consent.checkActor(account.actorUri);
      } catch {
        answer = { ok: false, reason: "unreadable" };
      }
      return answer.ok ? { ...account, ok: true, ...(show ? { account: answer.account } : {}) } : { ...account, ok: false, reason: answer.reason };
    });
    return { results };
  });

  /**
   * { actorUri } or { did } → { ok: true, follows: ["https://…actor", "did:plc:…"] }, or { ok: false, reason } with
   * "hidden" when the account keeps its follows to itself. One account at a time, and nothing about who is asking.
   */
  app.post("/internal/discovery/follows", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.followLists) return reply.code(503).send({ error: "unavailable" });
    const account = consentRequests([jsonBody(req)])?.[0];
    if (!account) {
      return reply.code(400).send({ error: "invalid_request", message: "send one { actorUri } (http or https) or { did } (did:plc or did:web)" });
    }
    return suggestions.followLists.read("did" in account ? account.did : account.actorUri);
  });

  /**
   * POST /internal/discovery/profiles { accounts: ["https://…actor", "did:plc:…"] } — what to show for accounts
   * an app lists (a starter pack's people): { profiles: [{ ok: true, profile } | { ok: false, id, reason }] },
   * in the order asked. No consent check: the list already names them.
   */
  app.post("/internal/discovery/profiles", { bodyLimit: 128 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const profiles = suggestions.profiles;
    if (!profiles) return reply.code(503).send({ error: "unavailable" });
    const body = jsonBody(req);
    const accounts = body["accounts"];
    if (
      !Array.isArray(accounts) || accounts.length === 0 || accounts.length > MAX_PROFILE_ACCOUNTS ||
      !accounts.every((id) => typeof id === "string" && id.length > 0 && id.length <= 2048)
    ) {
      return reply.code(400).send({
        error: "invalid_request",
        message: `accounts must be 1 to ${MAX_PROFILE_ACCOUNTS} actor URIs or DIDs`,
      });
    }
    // Each id is checked on its own: one the reader does not take answers { ok: false, reason: "invalid" }
    // without costing the others their answers.
    try {
      return { profiles: await profiles.read(accounts as string[]) };
    } catch (error) {
      deps.logger?.error("discovery: profiles failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  app.post("/internal/discovery/suggestions", { bodyLimit: 32 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const body = jsonBody(req);
    const tags = body["tags"];
    if (!Array.isArray(tags) || tags.length > MAX_TAGS) {
      return reply.code(400).send({ error: "invalid_request", message: `tags must be a list of at most ${MAX_TAGS} hashtags` });
    }
    const popularOnly = body["popularOnly"] === true;
    const limit = typeof body["limit"] === "number" ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(body["limit"]))) : 20;
    try {
      return {
        accounts: popularOnly
          ? await suggestions.suggest(tags as string[], limit, { popularOnly })
          : await suggestions.suggest(tags as string[], limit),
      };
    } catch (error) {
      deps.logger?.error("discovery: suggestions failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  /** { q, limit } → { accounts: [{ protocol, actorUri, did, handle, displayName, avatarUrl, summary, exact }], partial } */
  app.post("/internal/discovery/search-people", { bodyLimit: 4 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.people) return reply.code(503).send({ error: "unavailable" });
    const body = jsonBody(req);
    const query = normalizePeopleQuery(body["q"]);
    if (!query) {
      return reply.code(400).send({ error: "invalid_request", message: `q must be 2 to ${MAX_QUERY_LENGTH} characters` });
    }
    const limit = typeof body["limit"] === "number" ? Math.min(MAX_PEOPLE_LIMIT, Math.max(1, Math.floor(body["limit"]))) : 20;
    try {
      return await suggestions.people.search(query, limit);
    } catch (error) {
      deps.logger?.error("discovery: people search failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  /**
   * Lists of what goes on now: { limit, category?, languages? } → best first, with what is in the languages before the
   * rest. `languages` are codes such as "en"; the caller never says whose they are.
   *   trending, popular-tags → { trends: [{ name, tag, people, posts, networks, category, source, langs }] }
   *   podcasts → { episodes: [{ platform, protocol, url, title, image, audio, show, … }] } (PodcastEpisodes); no category
   *   clip-videos → { videos: [{ uri, seconds }] }: popular PeerTube videos taken in for Clips, of any length (ClipVideos); category and languages are not looked at
   *   popular-posts → { posts: [{ protocol, uri, author, createdAt, category, networks, langs }] }: addresses (PopularPosts)
   *   trending-links → { links: [{ url, title, description, image, people, networks, category, langs }] }; title null when the page has to say it
   */
  const listRoute = (path: string, key: string, most: number, usual: number, list: ((limit: number, category: Category | null, languages: string[]) => Promise<unknown[]>) | null) =>
    app.post(`/internal/discovery/${path}`, { bodyLimit: 1024 }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
      if (!list) return reply.code(503).send({ error: "unavailable" });
      const body = jsonBody(req);
      const limit = typeof body["limit"] === "number" ? Math.min(most, Math.max(1, Math.floor(body["limit"]))) : usual;
      const category = body["category"] ?? null;
      if (category !== null && !isCategory(category)) return reply.code(400).send({ error: "invalid_request", message: "unknown category" });
      try {
        return { [key]: await list(limit, category, languageCodes(body["languages"])) };
      } catch (error) {
        deps.logger?.error(`discovery: ${path} failed`, { error: error instanceof Error ? error.message : String(error) });
        return reply.code(503).send({ error: "unavailable" });
      }
    });
  /**
   * POST /internal/discovery/tag-posts — has recent posts with a hashtag taken in from both networks (TagPosts).
   *   { tag } → { taken }: once they were read, or 0 when it was asked for lately
   *   { tags } → { asked }: at once; the posts follow
   */
  app.post("/internal/discovery/tag-posts", { bodyLimit: 16 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const { tagPosts } = suggestions;
    if (!tagPosts) return reply.code(503).send({ error: "unavailable" });
    const body = jsonBody(req);
    if (Array.isArray(body["tags"]) && body["tags"].length <= MAX_WARM_TAGS) {
      const tags = body["tags"].map(tagToOpen).filter((tag): tag is string => tag !== null);
      void tagPosts.warm(tags);
      return { asked: tags.length };
    }
    const tag = tagToOpen(body["tag"]);
    if (!tag) return reply.code(400).send({ error: "invalid_request", message: `send tag, or tags (at most ${MAX_WARM_TAGS})` });
    return { taken: await tagPosts.open(tag) };
  });

  /**
   * POST /internal/discovery/same-story { pages: [{ url, title, language?, about?: [{ item, country }] }] }, best first → { stories: [[0, 3]], complete }:
   * the places in the list of pages that belong together. about has what a title names, as Wikidata items: without it, only titles in one language are joined. Not complete while headlines are still being read: ask again.
   */
  app.post("/internal/discovery/same-story", { bodyLimit: 256 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.sameStory) return reply.code(503).send({ error: "unavailable" });
    const { pages } = jsonBody(req);
    if (!Array.isArray(pages) || pages.length > MAX_STORY_PAGES || !pages.every(isHeadline)) {
      return reply.code(400).send({ error: "invalid_request", message: `send up to ${MAX_STORY_PAGES} pages with url and title` });
    }
    return suggestions.sameStory.group(pages);
  });

  /**
   * POST /internal/discovery/meanings { posts: [{ text, author }] } → { meanings: [{ numbers, category } | null], complete }, in
   * that order. Public posts only, and never who asks. null: not read yet, or not to be read. Not complete while some
   * are still being read: ask again.
   */
  app.post("/internal/discovery/meanings", { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.meanings) return reply.code(503).send({ error: "unavailable" });
    const { posts } = jsonBody(req);
    if (!Array.isArray(posts) || posts.length > MAX_MEANINGS || !posts.every(isPostWords)) {
      return reply.code(400).send({ error: "invalid_request", message: `send up to ${MAX_MEANINGS} posts with text and author` });
    }
    return suggestions.meanings.of(posts);
  });

  /**
   * POST /internal/discovery/liked-together { posts: [at:// address] } → { videos: [{ uri, near: [[uri, closeness]] }] }: of these
   * Bluesky videos those that are known, with the videos the same people like, closest first (LikedTogether).
   */
  app.post("/internal/discovery/liked-together", { bodyLimit: 256 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.likedTogether) return reply.code(503).send({ error: "unavailable" });
    const { posts } = jsonBody(req);
    if (!Array.isArray(posts) || posts.length > MAX_ASKED || !posts.every((uri) => typeof uri === "string" && uri.length <= 1024 && uri.startsWith("at://did:"))) {
      return reply.code(400).send({ error: "invalid_request", message: `send up to ${MAX_ASKED} at:// addresses` });
    }
    try {
      return { videos: await suggestions.likedTogether.of(posts as string[]) };
    } catch (error) {
      deps.logger?.error("discovery: liked-together failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  /**
   * POST /internal/discovery/link-posts { url } → { posts: [{ protocol, uri }] }: posts about a web page on both networks,
   * those found last first (LinkPosts). They reach the app shortly after.
   */
  app.post("/internal/discovery/link-posts", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.linkPosts) return reply.code(503).send({ error: "unavailable" });
    const url = jsonBody(req)["url"];
    if (typeof url !== "string" || !pageOf(url)) return reply.code(400).send({ error: "invalid_request", message: "send url, a public web page" });
    try {
      return { posts: await suggestions.linkPosts.open(url) };
    } catch (error) {
      deps.logger?.error("discovery: link-posts failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  /**
   * POST /internal/discovery/author-posts { actorUri } or { did }, with before (a time) for older ones
   *   → { uris, through, more, read } (AuthorPosts): the posts reach the app shortly after.
   */
  app.post("/internal/discovery/author-posts", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.authorPosts) return reply.code(503).send({ error: "unavailable" });
    const body = jsonBody(req);
    const account = consentRequests([body])?.[0];
    const before = body["before"] ?? null;
    if (!account || (before !== null && (typeof before !== "string" || !Number.isFinite(Date.parse(before))))) {
      return reply.code(400).send({ error: "invalid_request", message: "send one { actorUri } or { did }, and before as a time" });
    }
    return suggestions.authorPosts.open("did" in account ? account.did : account.actorUri, before);
  });

  /** POST /internal/discovery/community-posts { actorUri } → { posts: [{ uri, at }], read }: the posts reach the app shortly after. */
  app.post("/internal/discovery/community-posts", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.authorPosts) return reply.code(503).send({ error: "unavailable" });
    const account = consentRequests([jsonBody(req)])?.[0];
    if (!account || "did" in account) return reply.code(400).send({ error: "invalid_request", message: "send one { actorUri }" });
    return suggestions.authorPosts.community(account.actorUri);
  });

  /** POST /internal/discovery/posts { uris }, 30 at most → 202 { asked }: the posts reach the app shortly after. */
  app.post("/internal/discovery/posts", { bodyLimit: 128 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.authorPosts) return reply.code(503).send({ error: "unavailable" });
    const uris = jsonBody(req)["uris"];
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 30 || !uris.every((uri) => typeof uri === "string" && uri.length <= 3072)) {
      return reply.code(400).send({ error: "invalid_request", message: "send { uris }, 30 at most" });
    }
    return reply.code(202).send({ asked: suggestions.authorPosts.bringPosts(uris) });
  });

  /**
   * POST /internal/discovery/featured { actorUri } or { did }
   *   → { pinned, tags, read } (AuthorPosts.featured): the posts reach the app shortly after.
   */
  app.post("/internal/discovery/featured", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    if (!suggestions.authorPosts) return reply.code(503).send({ error: "unavailable" });
    const account = consentRequests([jsonBody(req)])?.[0];
    if (!account) return reply.code(400).send({ error: "invalid_request", message: "send one { actorUri } or { did }" });
    return suggestions.authorPosts.featured("did" in account ? account.did : account.actorUri);
  });

  /** A route of the Feeds page: the token, whether it is on, what was asked, and a 503 when the AppView fails. */
  const feedRoute = <T>(path: string, bytes: number, on: boolean, parse: (body: Record<string, unknown>) => T | null, expected: string, answer: (asked: T) => Promise<unknown>) =>
    app.post(`/internal/discovery/${path}`, { bodyLimit: bytes }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
      if (!on) return reply.code(503).send({ error: "unavailable" });
      const asked = parse(jsonBody(req));
      if (asked === null) return reply.code(400).send({ error: "invalid_request", message: expected });
      try {
        return await answer(asked);
      } catch (error) {
        deps.logger?.error(`discovery: ${path} failed`, { error: error instanceof Error ? error.message : String(error) });
        // 503 means only that feeds are turned off here, which Memory shows as empty lists.
        return reply.code(502).send({ error: "upstream_failed" });
      }
    });
  const { feeds, feedPosts } = suggestions;
  const size = (value: unknown, most: number, usual: number) =>
    typeof value === "number" && Number.isFinite(value) ? Math.min(most, Math.max(1, Math.floor(value))) : usual;
  /** A list of at most `most` texts that pass; an empty one when none was sent, null for anything else. */
  const texts = (value: unknown, most: number, passes: (text: string) => boolean): string[] | null =>
    value === undefined ? []
      : Array.isArray(value) && value.length <= most && value.every((item) => typeof item === "string" && passes(item)) ? value : null;
  const cursorOf = (value: unknown): string | null | undefined =>
    value === undefined || value === null ? null : typeof value === "string" && value && value.length <= MAX_CURSOR ? value : undefined;

  feedRoute("feeds", 512 * 1024, Boolean(feeds), (body) => {
    const tags = texts(body["tags"], MAX_FEED_TAGS, (tag) => tag.length <= 100);
    const people = texts(body["people"], MAX_FEED_PEOPLE, (did) => DID.test(did));
    return tags && people ? { limit: size(body["limit"], MAX_FEEDS, 12), tags, people, adult: body["adult"] === true } : null;
  }, `tags: at most ${MAX_FEED_TAGS}; people: at most ${MAX_FEED_PEOPLE} DIDs`, ({ limit, tags, people, adult }) => feeds!.lists(limit, tags, people, adult));

  feedRoute("search-feeds", 8 * 1024, Boolean(feeds), (body) => {
    const q = typeof body["q"] === "string" ? body["q"].trim() : "";
    const cursor = cursorOf(body["cursor"]);
    return [...q].length >= 2 && [...q].length <= 100 && cursor !== undefined ? { q, cursor, limit: size(body["limit"], MAX_FEED_SEARCH, 25), adult: body["adult"] === true } : null;
  }, "q must be 2 to 100 characters", ({ q, limit, cursor, adult }) => feeds!.search(q, limit, cursor, adult));

  feedRoute("feed-info", 64 * 1024, Boolean(feeds), (body) => {
    const uris = texts(body["uris"], MAX_FEED_INFO, (uri) => uri.length <= 2048);
    return uris?.length ? { uris, adult: body["adult"] === true } : null;
  }, `uris must be 1 to ${MAX_FEED_INFO} feed addresses`, async ({ uris, adult }) => ({ feeds: await feeds!.info(uris, adult) }));

  feedRoute("feed-posts", 8 * 1024, Boolean(feedPosts), (body) => {
    const uri = body["uri"];
    const cursor = cursorOf(body["cursor"]);
    const viewer = body["viewer"] ?? null;
    if (typeof uri !== "string" || !FEED_URI.test(uri) || cursor === undefined) return null;
    if (viewer !== null && (typeof viewer !== "string" || !HTTPS_ACTOR.test(viewer))) return null;
    return { uri, cursor, viewer, limit: size(body["limit"], MAX_FEED_PAGE, 20) };
  }, "send uri (an at:// feed address), and limit, cursor and viewer (a WebID) when needed", ({ uri, ...options }) => feedPosts!.open(uri, options));

  feedRoute("feed-feedback", 64 * 1024, Boolean(feedPosts), (body) => {
    const { uri, post, viewer, event, token = null } = body;
    if (typeof uri !== "string" || !FEED_URI.test(uri) || typeof post !== "string" || !POST_URI.test(post)) return null;
    if (typeof viewer !== "string" || !HTTPS_ACTOR.test(viewer) || (event !== "more" && event !== "less")) return null;
    if (token !== null && (typeof token !== "string" || token.length > MAX_TOKEN)) return null;
    return { uri, post, viewer, event, token } as const;
  }, "send uri (a feed), post, viewer (a WebID), event (more or less), and token when the feed gave one", async (asked) => ({ status: await feedPosts!.feedback(asked) }));

  const { trending, popularPosts, trendingLinks } = suggestions;
  listRoute("trending", "trends", MAX_TRENDS, 10, trending ? (...asked) => trending.list(...asked) : null);
  listRoute("popular-tags", "trends", MAX_TRENDS, 10, trending ? (...asked) => trending.popular(...asked) : null);
  listRoute("podcasts", "episodes", MAX_EPISODES, 20, suggestions.podcasts ? (...asked) => suggestions.podcasts!.list(...asked) : null);
  listRoute("clip-videos", "videos", MAX_CLIP_VIDEOS, MAX_CLIP_VIDEOS, suggestions.clipVideos ? (limit) => suggestions.clipVideos!.list(limit) : null);
  listRoute("popular-posts", "posts", MAX_POPULAR, 20, popularPosts ? (...asked) => popularPosts.list(...asked) : null);
  listRoute("popular-kits", "packs", MAX_POPULAR_KITS, 12, suggestions.kits ? (limit) => suggestions.kits!.list(limit) : null);
  listRoute("trending-links", "links", MAX_LINKS, 10, trendingLinks ? (...asked) => trendingLinks.list(...asked) : null);

  /** { q, limit } → { packs }: starter packs, starter kits and collections of every network with all those words. */
  app.post("/internal/discovery/pack-search", { bodyLimit: 8 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const packs = suggestions.packs;
    if (!packs) return reply.code(503).send({ error: "unavailable" });
    const body = jsonBody(req);
    const q = body["q"];
    if (typeof q !== "string" || !q.trim() || q.length > 200) {
      return reply.code(400).send({ error: "invalid_request", message: "q must be the words to look for, at most 200 characters" });
    }
    const limit = typeof body["limit"] === "number" ? Math.min(MAX_PACK_LIMIT, Math.max(1, Math.floor(body["limit"]))) : 20;
    try {
      return { packs: await packs.search(q, limit, body["adult"] === true) };
    } catch (error) {
      deps.logger?.error("discovery: pack search failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  app.post("/internal/discovery/pack-suggestions", { bodyLimit: 32 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const packs = suggestions.packs;
    if (!packs) return reply.code(503).send({ error: "unavailable" });
    const body = jsonBody(req);
    const tags = body["tags"];
    if (!Array.isArray(tags) || tags.length > MAX_TAGS) {
      return reply.code(400).send({ error: "invalid_request", message: `tags must be a list of at most ${MAX_TAGS} hashtags` });
    }
    const limit = typeof body["limit"] === "number" ? Math.min(MAX_PACK_LIMIT, Math.max(1, Math.floor(body["limit"]))) : 10;
    try {
      return { packs: await packs.suggest(tags as string[], limit, body["adult"] === true) };
    } catch (error) {
      deps.logger?.error("discovery: pack suggestions failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });
}

function isHeadline(value: unknown): value is Headline {
  const { url, title, language, about } = (value ?? {}) as Record<string, unknown>;
  return typeof url === "string" && url.length <= 4096 && typeof title === "string" && title.length <= MAX_HEADLINE
    && (language === undefined || language === null || typeof language === "string")
    && (about === undefined || (Array.isArray(about) && about.length <= MAX_SUBJECTS && about.every(isSubject)));
}

function isSubject(value: unknown): value is Subject {
  const { item, country } = (value ?? {}) as Record<string, unknown>;
  return typeof item === "string" && /^Q[1-9][0-9]{0,14}$/.test(item) && typeof country === "boolean";
}
