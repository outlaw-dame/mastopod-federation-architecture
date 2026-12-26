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
 * POST /internal/discovery/trending-links — web pages many people share now, as large fediverse servers count them (TrendingLinks).
 * POST /internal/discovery/popular-posts — popular posts on both networks, ranked together (PopularPosts).
 *
 * POST /internal/discovery/author-posts — lists an account's posts where it lives and takes them in, for its profile (AuthorPosts).
 * POST /internal/discovery/tag-posts — takes in recent posts with a hashtag, for its page (TagPosts).
 *
 * POST /internal/discovery/pack-suggestions — public starter packs and collections about those hashtags, on both
 * protocols, whose curators asked to be found (PackSuggestions). Same body:
 *   → { "packs": [{ uri, protocol, curator, curatorHandle, name, description, members, joined, tags }] }
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { MAX_LIMIT, MAX_TAGS, type SuggestionService } from "./SuggestionService.js";
import { MAX_PACK_LIMIT } from "./PackSuggestions.js";
import { MAX_PEOPLE_LIMIT, MAX_QUERY_LENGTH, normalizePeopleQuery } from "./PeopleSearch.js";
import { type Category, isCategory } from "./Categories.js";
import { languageCodes } from "./Languages.js";
import { MAX_POPULAR } from "./PopularPosts.js";
import { MAX_TRENDS } from "./Trending.js";
import { MAX_LINKS } from "./TrendingLinks.js";
import { MAX_WARM_TAGS, tagToOpen } from "./TagPosts.js";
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
    const results = await inBatches(accounts, CONSENT_CONCURRENCY, async (account) => {
      let answer: ConsentAnswer;
      try {
        answer = "did" in account ? await consent.checkDid(account.did) : await consent.checkActor(account.actorUri);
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
   *   popular-posts → { posts: [{ protocol, uri, author, createdAt, category, networks, langs }] }: addresses (PopularPosts)
   *   trending-links → { links: [{ url, title, description, image, people, category, langs }] }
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

  const { trending, popularPosts, trendingLinks } = suggestions;
  listRoute("trending", "trends", MAX_TRENDS, 10, trending ? (...asked) => trending.list(...asked) : null);
  listRoute("popular-tags", "trends", MAX_TRENDS, 10, trending ? (...asked) => trending.popular(...asked) : null);
  listRoute("popular-posts", "posts", MAX_POPULAR, 20, popularPosts ? (...asked) => popularPosts.list(...asked) : null);
  listRoute("trending-links", "links", MAX_LINKS, 10, trendingLinks ? (...asked) => trendingLinks.list(...asked) : null);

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
      return { packs: await packs.suggest(tags as string[], limit) };
    } catch (error) {
      deps.logger?.error("discovery: pack suggestions failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });
}
