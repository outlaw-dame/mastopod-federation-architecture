/**
 * Conversation backfill: bring in the rest of a thread, each post from its
 * own server.
 *
 * When a public post arrives, the posts around it are fetched so the whole
 * conversation is there, not only the parts someone happened to deliver:
 *
 *   1. Ancestors: the `inReplyTo` chain up to the thread's first post, one
 *      post at a time (GoToSocial and NodeBB do the same).
 *   2. The rest of the thread, from the first post, in this order:
 *        a. its `context` collection of posts (FEP-7888 / FEP-f228, as
 *           NodeBB, Discourse, WordPress, Mastodon 4.5+ and others publish);
 *        b. when the context holds activities instead (`contextHistory`,
 *           FEP-bad1 `history`, FEP-171b containers), the posts those
 *           activities carry;
 *        c. when neither gives anything, or the context's server is blocked
 *           or unreachable, the `replies` collections, recursively (what
 *           Mastodon does).
 *
 * Origin first ("origin is gospel"): a collection is only a list of
 * addresses. Every post is fetched from its own `id`, through
 * RemoteFetchService (DNS-pinned egress, size and time caps, per-domain rate
 * limits, redirects re-checked, refetch from `id` when the origin
 * disagrees), and must then pass `verifyOriginPost`: same `id` as asked,
 * authors on the post's own host, public or unlisted. What a listing server
 * inlines about someone else's post is never used.
 *
 * Blocks apply per post, never per thread:
 *   - a blocked server is never contacted (RemoteFetchService refuses before
 *     any request), so its posts and its collections are skipped;
 *   - a post refused by the screen (blocked or suspended author, subject
 *     rule, spam) is not published, but the crawl still goes through its
 *     replies, so other people's answers in that branch still come in (the
 *     backfill's RemoteFetchService runs with `screenAuthors: false` so it
 *     can read that post for its pointers; the screen here decides);
 *   - per-user blocks and mutes are the viewer's: they are applied where a
 *     person's timeline or thread is read, not here.
 *
 * Counts come from the origin too: `likes`, `shares` and `replies`
 * `totalItems` as the post's own server states them, refreshed whenever the
 * post is fetched again.
 *
 * Cost bounds: one pass per thread per cooldown (Redis claim, shared by all
 * replicas); a post fetched by any pass is not fetched again for a while,
 * and what it pointed at (parent, context, replies) is remembered so later
 * passes walk past it without a request; request, item, page, depth and
 * ancestor budgets per pass; a few passes at once per process, extra ones
 * skipped (a later post in the thread triggers again).
 */

import { createHash, randomUUID } from "node:crypto";
import type { RemoteFetchRequest, RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";
import {
  FRONTIER_TTL_SECONDS, MAX_FRONTIER_PAGES, frontierHash, parsePublicContextFrontier,
  publicContextFirstPage, readPublicContextPage, samePublicOrigin, type PublicContextFrontier,
} from "./PublicContextFrontier.js";
import {
  extractContextCollectionUri,
  extractContextHistoryUri,
  extractHistoryCollectionUri,
  extractInReplyToUri,
  extractNextUri,
  extractRepliesUri,
  looksLikeCollection,
  readOriginEngagementCounts,
  type OriginEngagementCounts,
} from "./apRefs.js";

export const CONVERSATION_POST_TYPES: ReadonlySet<string> = new Set(["Note", "Article", "Page", "Question", "Video", "Audio"]);
const AS_PUBLIC = new Set(["https://www.w3.org/ns/activitystreams#Public", "as:Public", "Public"]);
const CARRIER_ACTIVITY_TYPES = new Set(["Create", "Update", "Add"]);
const TRANSIENT_REFUSALS = new Set(["rate-limited", "signing-failed", "timeout", "network"]);

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ConversationBackfillLimits {
  /** Parent posts walked up from the post that arrived. Default 40. */
  maxAncestors: number;
  /** Posts fetched per pass. Default 500. */
  maxItems: number;
  /** Requests per pass, posts and collection pages together. Default 1,000. */
  maxRequests: number;
  /** Pages read per collection. Default 50. */
  maxPagesPerCollection: number;
  /** Levels of `replies` followed below the first post. Default 10. */
  maxDepth: number;
  /** A thread is crawled at most once per this many seconds. Default 900. */
  threadCooldownSeconds: number;
  /** A post fetched by any pass is not fetched again for this long. Default 21,600. */
  objectCooldownSeconds: number;
  /** Passes running at once in this process; extra triggers are skipped. Default 4. */
  maxConcurrentPasses: number;
  /** Fetches in flight within one pass. Default 4. */
  fetchConcurrency: number;
  /**
   * Passes started per minute by posts from one server. Default 10. A
   * reply decides what a pass reads (its context and collections), so one
   * sender can't keep every pass busy or steer them all at one host.
   */
  maxPassesPerSourceHostPerMinute: number;
}

export const DEFAULT_CONVERSATION_BACKFILL_LIMITS: ConversationBackfillLimits = {
  maxAncestors: 40,
  maxItems: 500,
  maxRequests: 1_000,
  maxPagesPerCollection: 50,
  maxDepth: 10,
  threadCooldownSeconds: 900,
  objectCooldownSeconds: 6 * 3600,
  maxConcurrentPasses: 4,
  fetchConcurrency: 4,
  maxPassesPerSourceHostPerMinute: 10,
};

/** What a pass remembers about a post it fetched, so later passes skip the request. */
export interface KnownPost {
  parent?: string;
  context?: string;
  /** `contextHistory` (FEP-f228 activities variant / FEP-171b container). */
  history?: string;
  replies?: string;
  /** sha256 of the post as last read, so an unchanged post isn't published again. */
  fp?: string;
  /** Read, but not passed on: this server's rules refused it. */
  refused?: true;
  /** Definitively refused or absent for this public discovery pass; not a verified ancestor. */
  negative?: true;
}

export type ObjectClaim =
  | { claimed: true; token: string; previous: KnownPost | null }
  | { claimed: false; known: KnownPost | null; pending: boolean };

export interface ConversationBackfillClaims {
  /** A token for the active crawl, or null when a cooldown or another worker owns it. */
  claimThread(threadKey: string, ttlSeconds: number): Promise<string | null>;
  /** Extends the active thread lease only while this worker is its owner. */
  renewThread(threadKey: string, token: string): Promise<boolean>;
  /** Finishes the matching lease; shortens the existing cooldown only for this owner on a transient failure. */
  finishThread(threadKey: string, token: string, retrySeconds?: number): Promise<boolean>;
  /** Reads/writes the bounded public discovery cursor only under the current thread lease. */
  readPublicContextFrontier(threadKey: string, token: string): Promise<{ owned: boolean; frontier: PublicContextFrontier | null }>;
  writePublicContextFrontier(threadKey: string, token: string, frontier: PublicContextFrontier | null): Promise<boolean>;
  /** Claims a short in-flight lease; forced root refresh may replace only a completed reading, never another lease. */
  claimObject(objectId: string, force?: boolean): Promise<ObjectClaim>;
  /** Extends the current lease before an origin-derived publication or withdrawal. */
  renewObject(objectId: string, token: string): Promise<boolean>;
  /** Stores a completed reading and releases only the matching current lease. */
  rememberObject(objectId: string, token: string, known: KnownPost, ttlSeconds: number): Promise<boolean>;
  /** Gives back only this claim after a transient failure, preserving the previous completed reading. */
  releaseObject(objectId: string, token: string): Promise<boolean>;
  /** What rememberObject kept for a post, without claiming it. */
  knownObject(objectId: string): Promise<KnownPost | null>;
}

export interface VerifiedOriginPost {
  objectId: string;
  object: Record<string, unknown>;
  authorUri: string;
  authorHost: string;
  visibility: "public" | "unlisted";
  counts: OriginEngagementCounts | null;
}

export type BackfillRoute = "seed" | "ancestor" | "root" | "context" | "history" | "replies" | "popular";

export interface ConversationBackfillSink {
  /**
   * Policy check on a verified post's author (domain block, subject rule,
   * spam). Return a short label to refuse, or null to accept.
   */
  screen(post: VerifiedOriginPost): Promise<string | null>;
  /** Hands a verified, accepted post downstream. */
  publish(post: VerifiedOriginPost, route: BackfillRoute, threadKey: string | null): Promise<void>;
  /** The post's own server says it was deleted (410, or a Tombstone). */
  gone?(objectId: string): Promise<void>;
}

export interface ConversationBackfillDeps {
  /** RemoteFetchService#fetch on an instance with its own per-domain budget. */
  fetch(request: RemoteFetchRequest): Promise<RemoteFetchResult>;
  claims: ConversationBackfillClaims;
  /** True for URLs this provider serves itself (never fetched here). */
  isLocalUrl(url: string): boolean;
  limits?: Partial<ConversationBackfillLimits>;
  onEvent?(event: ConversationBackfillEvent): void;
}

export type ConversationBackfillEvent =
  | { kind: "pass"; outcome: "done" | "truncated" | "incomplete" | "skipped-busy" | "skipped-source-rate" | "skipped-cooldown" | "no-thread" | "error"; detail?: string }
  | { kind: "post"; outcome: "published" | "unchanged" | "screened" | "rejected" | "fetch-failed" | "known"; route: BackfillRoute; reason?: string }
  | { kind: "route"; route: "context" | "history" | "replies" };

export interface ConversationBackfillTrigger {
  /**
   * A post that arrived through a verified delivery from its author. Used to
   * find its parent and its conversation; it is not published again here.
   */
  deliveredPost?: Record<string, unknown>;
  /** Only an address (an Announce of a URL, a thread a person opened): fetched first. */
  postId?: string;
  /**
   * Also crawl when the post is itself the first post of its thread. Off for
   * posts that just arrived: a new post has no conversation yet, and its
   * replies reach us as they are written (each reply then triggers a pass).
   * On when someone asks for the thread.
   */
  includeNewThreads?: boolean;
  /**
   * The server whose per-minute share this pass uses, when it is not the
   * post's own: for a quoted post, the server that delivered the quoting post,
   * so a sender can't spread its passes over hosts it chooses.
   */
  rateSource?: string;
  /** Leaves one pass free for replies: skipped when only one slot is left (quoted posts). */
  lowPriority?: boolean;
  /** Called when no pass could start now (busy, over source share, or transient seed failure), so it can be tried later. */
  onBusy?: () => void;
}

export interface ConversationBackfillResult {
  threadKey: string | null;
  published: number;
  screened: number;
  requests: number;
  routes: Array<"context" | "history" | "replies">;
  truncated: boolean;
  /** A transient fetch or publication failed; not a completeness guarantee. */
  incomplete: boolean;
  /** This attempt could not acquire the existing per-thread cooldown claim. */
  skippedCooldown: boolean;
  /** A validated bounded page frontier exists for the current public context. */
  continuationPending?: boolean;
  /** Wait at least this long on cooldown skip or retained continuation before another queued attempt. */
  cooldownRetrySeconds?: number;
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export type OriginPostRejection =
  | "not-object"
  | "unsupported-type"
  | "id-mismatch"
  | "missing-author"
  | "cross-origin-author"
  | "not-public";

/**
 * Checks that a fetched document is the public post asked for, served by its
 * own origin: same `id`, every author an https actor on the post's host,
 * addressed to as:Public (`to`: public, `cc`: unlisted).
 */
export function verifyOriginPost(
  requestedUrl: string,
  body: unknown,
): { ok: true; post: VerifiedOriginPost } | { ok: false; reason: OriginPostRejection } {
  if (!isRecord(body)) return { ok: false, reason: "not-object" };
  const types = ([] as unknown[]).concat(body["type"] ?? []);
  if (!types.some((type) => typeof type === "string" && CONVERSATION_POST_TYPES.has(type))) {
    return { ok: false, reason: "unsupported-type" };
  }
  if (body["id"] !== requestedUrl) return { ok: false, reason: "id-mismatch" };

  const objectHost = httpsHostOf(requestedUrl);
  if (!objectHost) return { ok: false, reason: "id-mismatch" };
  const authors = ([] as unknown[]).concat(body["attributedTo"] ?? []).map(refOf);
  if (authors.length === 0 || authors.some((author) => author === null)) return { ok: false, reason: "missing-author" };
  for (const author of authors as string[]) {
    if (httpsHostOf(author) !== objectHost) return { ok: false, reason: "cross-origin-author" };
  }

  const isIn = (key: string) =>
    ([] as unknown[]).concat(body[key] ?? []).some((entry) => typeof entry === "string" && AS_PUBLIC.has(entry));
  const visibility = isIn("to") ? "public" : isIn("cc") ? "unlisted" : null;
  if (!visibility) return { ok: false, reason: "not-public" };

  const authorUri = authors[0] as string;
  return {
    ok: true,
    post: {
      objectId: requestedUrl,
      object: body,
      authorUri,
      authorHost: new URL(authorUri).hostname.toLowerCase(),
      visibility,
      counts: readOriginEngagementCounts(body),
    },
  };
}

// ---------------------------------------------------------------------------
// Redis claims
// ---------------------------------------------------------------------------

/** Minimal ioredis surface. */
export interface ConversationBackfillRedis {
  get(key: string): Promise<string | null>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

// Legacy markers used the full six-hour cooldown even for crashed work.
// Honor an existing marker until it naturally expires during migration, but
// never write one in the new implementation or promote it to a verified root.
const PENDING = "?";
const OBJECT_LEASE_SECONDS = 120;
const THREAD_LEASE_SECONDS = 120;
const CLAIM_THREAD = `
if redis.call('EXISTS', KEYS[1], KEYS[2]) ~= 0 then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', tonumber(ARGV[2]))
redis.call('SET', KEYS[2], ARGV[1], 'EX', tonumber(ARGV[3]))
return 1
`;
const FINISH_THREAD = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[2]) > 0 then redis.call('SET', KEYS[1], '1', 'EX', tonumber(ARGV[2])) end
redis.call('DEL', KEYS[2])
return 1
`;
const READ_FRONTIER = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return {0, ''} end
return {1, redis.call('GET', KEYS[2]) or ''}
`;
const WRITE_FRONTIER = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then redis.call('DEL', KEYS[2])
else redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3])) end
return 1
`;
const CLAIM_POST = `
local old = redis.call('GET', KEYS[1]) or ''
if redis.call('EXISTS', KEYS[2]) == 1 or old == '?' then return {0, old, 1} end
if old ~= '' and ARGV[1] ~= '1' then return {0, old, 0} end
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[3]))
return {1, old, 0}
`;
const RENEW_LEASE = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
return 1
`;
const REMEMBER_POST = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
redis.call('DEL', KEYS[2])
return 1
`;
const RELEASE_POST = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`;
/** How soon a thread may be read again when a server it needed didn't answer. */
const INCOMPLETE_RETRY_SECONDS = 120;

/**
 * Claims in Redis, keyed by sha256 of the URL (no plain URLs in key names):
 * `ap:conv-backfill:v1:thread:<h>` and `ap:conv-backfill:v1:post:<h>`. A
 * post's value is what it points at, as JSON, once fetched.
 */
export class RedisConversationBackfillClaims implements ConversationBackfillClaims {
  constructor(private readonly redis: ConversationBackfillRedis) {}

  private key(kind: "thread" | "thread-lease" | "post" | "post-lease" | "public-context-frontier", url: string): string {
    return `ap:conv-backfill:v1:${kind}:${createHash("sha256").update(url).digest("hex")}`;
  }

  async claimThread(threadKey: string, ttlSeconds: number): Promise<string | null> {
    const token = randomUUID();
    return Number(await this.redis.eval(CLAIM_THREAD, 2, this.key("thread", threadKey), this.key("thread-lease", threadKey),
      token, ttlSeconds, THREAD_LEASE_SECONDS)) === 1 ? token : null;
  }

  async renewThread(threadKey: string, token: string): Promise<boolean> {
    return Number(await this.redis.eval(RENEW_LEASE, 1, this.key("thread-lease", threadKey), token, THREAD_LEASE_SECONDS)) === 1;
  }

  async finishThread(threadKey: string, token: string, retrySeconds = 0): Promise<boolean> {
    return Number(await this.redis.eval(FINISH_THREAD, 2, this.key("thread", threadKey), this.key("thread-lease", threadKey),
      token, retrySeconds)) === 1;
  }

  async readPublicContextFrontier(threadKey: string, token: string): Promise<{ owned: boolean; frontier: PublicContextFrontier | null }> {
    const answer = await this.redis.eval(READ_FRONTIER, 2, this.key("thread-lease", threadKey), this.key("public-context-frontier", threadKey), token);
    if (!Array.isArray(answer) || answer.length !== 2) throw new Error("invalid conversation frontier response");
    return { owned: Number(answer[0]) === 1, frontier: parsePublicContextFrontier(typeof answer[1] === "string" ? answer[1] : null) };
  }

  async writePublicContextFrontier(threadKey: string, token: string, frontier: PublicContextFrontier | null): Promise<boolean> {
    const raw = frontier === null ? "" : JSON.stringify(frontier);
    if (raw && !parsePublicContextFrontier(raw)) throw new Error("invalid public conversation frontier");
    return Number(await this.redis.eval(WRITE_FRONTIER, 2, this.key("thread-lease", threadKey), this.key("public-context-frontier", threadKey),
      token, raw, FRONTIER_TTL_SECONDS)) === 1;
  }

  async claimObject(objectId: string, force = false): Promise<ObjectClaim> {
    const token = randomUUID();
    const answer = await this.redis.eval(CLAIM_POST, 2, this.key("post", objectId), this.key("post-lease", objectId),
      force ? "1" : "0", token, OBJECT_LEASE_SECONDS);
    if (!Array.isArray(answer) || answer.length !== 3) throw new Error("invalid conversation object claim response");
    const known = parseKnown(typeof answer[1] === "string" ? answer[1] : null);
    const pending = Number(answer[2]) === 1;
    // A corrupt completed cache entry is not trusted as an ancestor. Recover
    // with one fenced forced read rather than waiting out its entire TTL.
    if (Number(answer[0]) !== 1 && !pending && !known && !force) return this.claimObject(objectId, true);
    return Number(answer[0]) === 1
      ? { claimed: true, token, previous: known }
      : { claimed: false, known, pending };
  }

  async knownObject(objectId: string): Promise<KnownPost | null> {
    return parseKnown(await this.redis.get(this.key("post", objectId)));
  }

  async renewObject(objectId: string, token: string): Promise<boolean> {
    return Number(await this.redis.eval(RENEW_LEASE, 1, this.key("post-lease", objectId), token, OBJECT_LEASE_SECONDS)) === 1;
  }

  async rememberObject(objectId: string, token: string, known: KnownPost, ttlSeconds: number): Promise<boolean> {
    return Number(await this.redis.eval(REMEMBER_POST, 2, this.key("post", objectId), this.key("post-lease", objectId),
      token, JSON.stringify(known), ttlSeconds)) === 1;
  }

  async releaseObject(objectId: string, token: string): Promise<boolean> {
    return Number(await this.redis.eval(RELEASE_POST, 1, this.key("post-lease", objectId), token)) === 1;
  }
}

function parseKnown(raw: string | null): KnownPost | null {
  if (!raw || raw === PENDING) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value)) return null;
    if (value["negative"] === true) return { negative: true };
    const known: KnownPost = {};
    for (const key of ["parent", "context", "history", "replies"] as const) {
      const entry = value[key];
      if (typeof entry === "string" && httpsHostOf(entry)) known[key] = entry;
    }
    if (typeof value["fp"] !== "string" || !/^[0-9a-f]{64}$/u.test(value["fp"])) return null;
    known.fp = value["fp"];
    if (value["refused"] === true) known.refused = true;
    return known;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface Pass {
  requests: number;
  items: number;
  seen: Set<string>;
  /** Definitively settled observations, not merely attempted IDs. */
  settled: Set<string>;
  /** Hosts that refused for rate limits in this pass: not asked again in it. */
  pausedHosts: Set<string>;
  /** Posts this pass read from their servers. */
  fetched: Set<string>;
  truncated: boolean;
  /** The first post or a list of the thread could not be read just now. */
  incomplete: boolean;
  /** A post fetch or publication failed transiently. Coverage only; does not change cooldown policy. */
  unresolvedPost: boolean;
  /** No further work or successful completion is authorized after losing the thread lease. */
  threadLeaseLost: boolean;
  continuationPending: boolean;
  published: number;
  screened: number;
  routes: Array<"context" | "history" | "replies">;
}

const newPass = (): Pass => ({
  requests: 0,
  items: 0,
  seen: new Set(),
  settled: new Set(),
  pausedHosts: new Set(),
  fetched: new Set(),
  truncated: false,
  incomplete: false,
  unresolvedPost: false,
  threadLeaseLost: false,
  continuationPending: false,
  published: 0,
  screened: 0,
  routes: [],
});

type FetchedPost =
  | { kind: "post"; post: VerifiedOriginPost; freshOrigin: boolean }
  | { kind: "known"; known: KnownPost | null }
  | { kind: "none" };

export class ConversationBackfillService {
  private readonly limits: ConversationBackfillLimits;
  private running = 0;

  constructor(private readonly deps: ConversationBackfillDeps) {
    this.limits = { ...DEFAULT_CONVERSATION_BACKFILL_LIMITS, ...definedOnly(deps.limits ?? {}) };
  }

  /**
   * Runs one backfill pass. Never throws; returns null when the pass was
   * skipped (busy, cooldown, nothing to do).
   */
  async trigger(input: ConversationBackfillTrigger, sink: ConversationBackfillSink): Promise<ConversationBackfillResult | null> {
    const free = this.limits.maxConcurrentPasses - this.running;
    if (free <= 0 || (input.lowPriority && free <= 1)) {
      this.emit({ kind: "pass", outcome: "skipped-busy" });
      input.onBusy?.();
      return null;
    }
    const sourceId = input.rateSource
      ?? (typeof input.deliveredPost?.["id"] === "string" ? (input.deliveredPost["id"] as string) : input.postId);
    const sourceHost = sourceId ? httpsHostOf(sourceId) : null;
    if (sourceHost && !this.takeSourceSlot(sourceHost)) {
      this.emit({ kind: "pass", outcome: "skipped-source-rate" });
      input.onBusy?.();
      return null;
    }
    this.running++;
    try {
      return await this.runPass(input, sink);
    } catch (error) {
      this.emit({ kind: "pass", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
      // Failed claims/receipt reads may recover; use the same bounded
      // recheck path as busy/transient seeds, not a second retry queue.
      try { input.onBusy?.(); } catch { /* retry notification is advisory */ }
      return null;
    } finally {
      this.running--;
    }
  }

  /**
   * One post by itself, without its thread. Never throws; false when it could not be read, was
   * refused, or was read by any pass within the object cooldown.
   */
  async readPost(postId: string, sink: ConversationBackfillSink): Promise<boolean> {
    if (this.deps.isLocalUrl(postId)) return false;
    const pass = newPass();
    try {
      await this.fetchPost(postId, "popular", pass, sink, null);
    } catch {
      return false;
    }
    return pass.published > 0;
  }

  /** Whether this address is on one of our own servers. */
  isLocal(url: string): boolean {
    return this.deps.isLocalUrl(url);
  }

  /** Whether a post was read and passed on recently, by whatever asked for it. */
  async passedOn(postId: string): Promise<boolean> {
    const known = await this.deps.claims.knownObject(postId).catch(() => null);
    return Boolean(known?.fp) && !known?.refused;
  }

  /** Passes started in the last minute, per sending server (in-process). */
  private readonly sourcePasses = new Map<string, number[]>();

  private takeSourceSlot(host: string): boolean {
    const now = Date.now();
    const recent = (this.sourcePasses.get(host) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= this.limits.maxPassesPerSourceHostPerMinute) {
      this.sourcePasses.set(host, recent);
      return false;
    }
    recent.push(now);
    this.sourcePasses.set(host, recent);
    if (this.sourcePasses.size > 10_000) {
      for (const [key, times] of this.sourcePasses) {
        if (times.every((at) => now - at >= 60_000)) this.sourcePasses.delete(key);
      }
    }
    return true;
  }

  private async runPass(input: ConversationBackfillTrigger, sink: ConversationBackfillSink): Promise<ConversationBackfillResult | null> {
    const pass = newPass();

    // The post that arrived (or the address we were given).
    let seed: KnownPost & { id: string };
    let seedIsLocal = false;
    let seedReplies: RepliesRef | null = null;
    let rootReplies: RepliesRef | null = null;
    let rootEvidence: VerifiedOriginPost | null = null;
    if (input.deliveredPost && typeof input.deliveredPost["id"] === "string") {
      const delivered = input.deliveredPost;
      seed = { id: delivered["id"] as string, ...pointersOf(delivered) };
      seedReplies = repliesRefOf(delivered);
      pass.seen.add(seed.id);
      pass.settled.add(seed.id);
    } else if (input.postId && httpsHostOf(input.postId)) {
      if (this.deps.isLocalUrl(input.postId)) {
        seedIsLocal = true;
        seed = { id: input.postId };
      } else {
        const fetched = await this.fetchPost(input.postId, "seed", pass, sink, null);
        if (fetched.kind === "none") {
          this.emit({ kind: "pass", outcome: pass.truncated ? "truncated" : pass.unresolvedPost ? "incomplete" : "no-thread" });
          if (pass.unresolvedPost && !pass.truncated) input.onBusy?.();
          return null;
        }
        seed = { id: input.postId, ...(fetched.kind === "post" ? pointersOf(fetched.post.object) : fetched.known ?? {}) };
        if (fetched.kind === "post") {
          seedReplies = repliesRefOf(fetched.post.object);
          if (fetched.freshOrigin) rootEvidence = fetched.post;
        }
        else if (fetched.known?.replies) seedReplies = { uri: fetched.known.replies };
      }
    } else {
      return null;
    }

    if (!seed.parent && !input.includeNewThreads) {
      this.emit({ kind: "pass", outcome: "no-thread" });
      return null;
    }

    // 1. Ancestors, up to the first post we can reach.
    let root: KnownPost & { id: string; local: boolean } = { ...seed, local: seedIsLocal };
    // The highest post on another server: under a first post of ours, each such branch is a thread of its own,
    // because the servers of its posts know nothing of the others.
    let branch = { id: seed.id, replies: seedReplies };
    // Every post read on the way up counts as seen, so listing it later doesn't lead to the answers under it:
    // their collections are kept to be read too.
    const onTheWay: RepliesRef[] = seedReplies ? [seedReplies] : [];
    let parent = seed.parent;
    let level = 0;
    for (; parent && level < this.limits.maxAncestors; level++) {
      if (pass.seen.has(parent)) break; // a loop in inReplyTo
      if (this.deps.isLocalUrl(parent)) {
        root = { id: parent, local: true };
        rootEvidence = null;
        break;
      }
      const fetched = await this.fetchPost(parent, "ancestor", pass, sink, null);
      if (fetched.kind === "none") break; // private, gone or blocked: the context may still have the thread
      const pointers = fetched.kind === "post" ? pointersOf(fetched.post.object) : fetched.known ?? {};
      root = { id: parent, local: false, ...pointers };
      rootEvidence = fetched.kind === "post" && fetched.freshOrigin ? fetched.post : null;
      rootReplies = fetched.kind === "post" ? repliesRefOf(fetched.post.object) : null;
      branch = { id: parent, replies: rootReplies ?? (pointers.replies ? { uri: pointers.replies } : null) };
      if (branch.replies) onTheWay.unshift(branch.replies);
      parent = pointers.parent;
    }
    if (level === this.limits.maxAncestors && parent && !pass.seen.has(parent)) {
      pass.truncated = true;
    }

    // 2. One pass per thread per cooldown. The thread is named by its first
    // post's verified id (never by a context address a server states, which
    // another thread's server could claim too).
    const contextUri = root.context ?? seed.context;
    const threadKey = root.id;
    const cooldownKey = root.local ? branch.id : threadKey;
    const threadToken = await this.deps.claims.claimThread(cooldownKey, this.limits.threadCooldownSeconds);
    if (!threadToken) {
      this.emit({ kind: "pass", outcome: "skipped-cooldown" });
      return this.result(pass, threadKey, true);
    }
    let renewal: Promise<void> | null = null;
    const heartbeat = setInterval(() => {
      if (renewal || pass.threadLeaseLost) return;
      renewal = this.deps.claims.renewThread(cooldownKey, threadToken)
        .then(current => { if (!current) { pass.threadLeaseLost = true; pass.incomplete = true; } })
        .catch(() => { pass.threadLeaseLost = true; pass.incomplete = true; })
        .finally(() => { renewal = null; });
    }, THREAD_LEASE_SECONDS * 1000 / 3);
    heartbeat.unref?.();

    try {
      // The first post again, fresh, for its counts and its collections
      // (skipped when this pass already fetched it).
      let rootPointers: KnownPost = root;
      if (!root.local && !(root.id === seed.id && input.deliveredPost) && !pass.fetched.has(root.id)) {
        const fresh = await this.fetchPost(root.id, "root", pass, sink, threadKey, { force: true });
        if (fresh.kind === "post") {
          rootPointers = pointersOf(fresh.post.object);
          rootEvidence = fresh.freshOrigin ? fresh.post : null;
          rootReplies = repliesRefOf(fresh.post.object);
        }
      } else if (root.id === seed.id) {
        rootReplies = seedReplies;
      }

      let found = 0;
      // 2a/2b. The conversation's context collection.
      // When a fresh root explicitly stops naming its old collection,
      // never let a cached root/seed pointer revive that former frontier.
      const removedRootContext = !!rootEvidence && !!root.context && !rootPointers.context;
      const contextCollection = rootPointers.context ?? (removedRootContext ? undefined : contextUri);
      const frontierOwner = !root.local && rootEvidence?.visibility === "public" && rootEvidence.objectId === threadKey
        && !rootPointers.parent && !rootPointers.history && !!contextCollection && rootPointers.context === contextCollection
        && samePublicOrigin(threadKey, contextCollection) ? { root: rootEvidence, token: threadToken } : undefined;
      if (!frontierOwner && !root.local && rootEvidence?.objectId === threadKey
        && (root.context || rootPointers.context) && !await this.deps.claims.writePublicContextFrontier(threadKey, threadToken, null)) {
        pass.threadLeaseLost = true; pass.incomplete = true;
      }
      if (contextCollection && !this.deps.isLocalUrl(contextCollection) && !pass.threadLeaseLost) {
        found = await this.crawlContext(contextCollection, rootPointers, pass, sink, threadKey, frontierOwner);
      } else if (rootPointers.history && !pass.threadLeaseLost) {
        found = await this.crawlHistory(rootPointers.history, pass, sink, threadKey);
      }

      // 2c. Fallback: the replies collections, from the first post we can read.
      if (found === 0) {
        const top = root.local ? null : rootReplies ?? (rootPointers.replies ? { uri: rootPointers.replies } : null);
        const start = [...(top ? [top] : []), ...onTheWay].filter((ref) => !this.deps.isLocalUrl(ref.uri));
        if (start.length > 0) {
          pass.routes.push("replies");
          this.emit({ kind: "route", route: "replies" });
          await this.crawlReplies(start, pass, sink, threadKey);
        }
      }

    } finally {
      clearInterval(heartbeat);
      await renewal;
      // Never shorten a successor's cooldown after our lease expired. The
      // fixed cooldown remains even when a process crashes; #635 defers
      // recovered queue work until it can actually run.
      if (!pass.threadLeaseLost) {
        const finished = await this.deps.claims.finishThread(cooldownKey, threadToken,
          pass.incomplete ? INCOMPLETE_RETRY_SECONDS : undefined).catch(() => false);
        if (!finished) { pass.threadLeaseLost = true; pass.incomplete = true; }
      }
    }
    // Finishing the attempt is not the same as exhausting every discoverable page.
    this.emit({ kind: "pass", outcome: pass.truncated ? "truncated" : (pass.incomplete || pass.unresolvedPost) ? "incomplete" : "done" });
    return this.result(pass, threadKey);
  }

  /**
   * Reads a context collection. Posts listed in it are fetched from their own
   * servers. When it lists activities (or points at an activity history),
   * the posts those activities carry are fetched instead. Returns how many
   * posts it listed besides the first, so a context that is empty, unreadable
   * or knows only the first post falls back to replies.
   */
  private async crawlContext(
    contextUri: string,
    root: KnownPost,
    pass: Pass,
    sink: ConversationBackfillSink,
    threadKey: string,
    frontierOwner?: { root: VerifiedOriginPost; token: string },
  ): Promise<number> {
    // A saved frontier is consulted only when the current root was verified
    // freshly at its own origin and explicitly names this public collection.
    const read = await this.readDocument(contextUri, pass, Boolean(frontierOwner));
    const doc = read.kind === "document" ? read.doc : null;
    let legacyFirst: {uri: string; doc: Record<string, unknown>} | undefined;
    if (frontierOwner && read.kind === "retry") {
      const saved = await this.deps.claims.readPublicContextFrontier(threadKey, frontierOwner.token);
      if (!saved.owned) { pass.threadLeaseLost = true; pass.incomplete = true; return 0; }
      if (saved.frontier) {
        // Don't restart a validated prefix or mix other routes into it
        // solely because the collection temporarily could not answer.
        pass.incomplete = true; pass.continuationPending = true; return 1;
      }
    }
    if (frontierOwner && read.kind === "unavailable") {
      pass.incomplete = true;
      if (!await this.deps.claims.writePublicContextFrontier(threadKey, frontierOwner.token, null)) {
        pass.threadLeaseLost = true; return 0;
      }
    }
    if (doc && frontierOwner) {
      const first = publicContextFirstPage(contextUri, doc, frontierOwner.root.authorUri);
      if (first) {
        const progressed = await this.crawlPublicContextPages(contextUri, first, doc["updated"], frontierOwner, pass, sink, threadKey);
        if (typeof progressed === "number") return progressed;
        legacyFirst = { uri: first, doc: progressed.legacyFirst };
      }
      // Abandon any older cursor if this freshly verified collection is
      // now an ordinary non-paged or activity list. This atomic delete
      // never updates another worker's frontier.
      if (!await this.deps.claims.writePublicContextFrontier(threadKey, frontierOwner.token, null)) {
        pass.threadLeaseLost = true; pass.incomplete = true; return 0;
      }
    }
    if (!doc || !looksLikeCollection(doc)) {
      // Not a collection: an activity history may still be advertised.
      const historyUri = (doc && extractHistoryCollectionUri(doc)) ?? root.history;
      return historyUri ? this.crawlHistory(historyUri, pass, sink, threadKey) : 0;
    }

    const refs = await this.collectItems(contextUri, doc, pass, legacyFirst);
    const postIds = refs.flatMap((ref) => (ref.kind === "post" || ref.kind === "uri" ? [ref.id] : []));
    const carried = refs.flatMap((ref) => (ref.kind === "activity" ? [ref.objectId] : []));
    if (postIds.length === 0 && carried.length === 0) {
      const historyUri = extractHistoryCollectionUri(doc) ?? root.history;
      return historyUri ? this.crawlHistory(historyUri, pass, sink, threadKey) : 0;
    }
    const route: BackfillRoute = postIds.length >= carried.length ? "context" : "history";
    pass.routes.push(route);
    this.emit({ kind: "route", route });
    await this.fetchPosts([...postIds, ...carried], route, pass, sink, threadKey);
    return [...postIds, ...carried].filter((id) => id !== threadKey).length;
  }

  /**
   * Advance page by page, retaining a checkpoint only for completely settled
   * pages. A page is fetched afresh after restart; no retained body, tokens,
   * or claimed membership authority. The original cap remains per pass.
   */
  private async crawlPublicContextPages(
    context: string, first: string, revision: unknown, owner: { root: VerifiedOriginPost; token: string },
    pass: Pass, sink: ConversationBackfillSink, threadKey: string,
  ): Promise<number | { legacyFirst: Record<string, unknown> }> {
    const scope = frontierHash(stableStringify([threadKey, owner.root.authorUri, owner.root.object["attributedTo"],
      owner.root.object["to"], owner.root.object["cc"], context, first,
      typeof revision === "string" && revision.length <= 128 ? revision : null]));
    const saved = await this.deps.claims.readPublicContextFrontier(threadKey, owner.token);
    if (!saved.owned) { pass.threadLeaseLost = true; pass.incomplete = true; return 0; }
    let next: string | null = first;
    let visited: string[] = [];
    let headDigest: string | null = null;
    const write = async (state: PublicContextFrontier | null): Promise<boolean> => {
      if (pass.threadLeaseLost) return false;
      if (await this.deps.claims.writePublicContextFrontier(threadKey, owner.token, state)) {
        pass.continuationPending = state !== null;
        return true;
      }
      pass.threadLeaseLost = true; pass.incomplete = true;
      return false;
    };
    const prior = saved.frontier;
    let firstDoc: Record<string, unknown> | null = null;
    if (prior && prior.scope === scope && samePublicOrigin(context, prior.anchorPage)
      && samePublicOrigin(context, prior.nextPage) && prior.visited.length < MAX_FRONTIER_PAGES) {
      const firstRead = await this.readDocument(first, pass, true);
      // A temporary failure retains the checkpoint; a definitively missing
      // or invalid page cannot authorize continuing past that page.
      if (firstRead.kind === "retry") { pass.incomplete = true; pass.continuationPending = true; return 1; }
      if (firstRead.kind === "unavailable") {
        pass.incomplete = true; await write(null); return 0;
      }
      firstDoc = firstRead.doc;
      const head = readPublicContextPage(context, first, firstDoc);
      if (head?.digest === prior.headDigest) {
        const anchorRead = prior.anchorPage === first ? firstRead : await this.readDocument(prior.anchorPage, pass, true);
        if (anchorRead.kind === "retry") { pass.incomplete = true; pass.continuationPending = true; return 1; }
        const anchor = anchorRead.kind === "document" ? readPublicContextPage(context, prior.anchorPage, anchorRead.doc) : null;
        const valid = !!anchor && anchor.digest === prior.anchorDigest
          && (prior.pendingFirst ? prior.anchorPage === first && prior.nextPage === first : anchor.next === prior.nextPage);
        if (valid) {
          next = prior.nextPage; visited = [...prior.visited]; headDigest = prior.headDigest;
          pass.continuationPending = true;
        } else if (!await write(null)) return 0;
      } else if (!await write(null)) return 0;
    } else if (prior && !await write(null)) return 0;

    let found = visited.length ? 1 : 0; // prior pages may already contain replies
    const initialPages = visited.length;
    for (let pages = 0; next && pages < this.limits.maxPagesPerCollection; pages++) {
      if (this.exhausted(pass)) { pass.truncated = true; break; }
      const url: string = next;
      if (visited.length >= MAX_FRONTIER_PAGES || visited.includes(frontierHash(url)) || this.deps.isLocalUrl(url)) {
        // Stop rather than follow cycles or the unbounded remote list.
        pass.truncated = true;
        await write(null);
        return found || 1;
      }
      const read = url === first && firstDoc ? {kind: "document" as const, doc: firstDoc} : await this.readDocument(url, pass, true);
      if (read.kind === "retry") { pass.incomplete = true; return found || 1; }
      if (read.kind === "unavailable") {
        // A permanently unavailable next page is a truncated discovery,
        // not an empty authoritative list. Do not spend retry budget
        // blindly returning to the same broken cursor.
        pass.incomplete = true; pass.truncated = true;
        await write(null);
        return found || 1;
      }
      const pageDoc = read.doc;
      const page = readPublicContextPage(context, url, pageDoc);
      if (!page) {
        // A format outside the narrow qualified route may use the legacy
        // compatibility path only before any page in this pass was consumed.
        if (visited.length === 0 && initialPages === 0 && looksLikeCollection(pageDoc)
          && (pageDoc["id"] === undefined || pageDoc["id"] === url)
          && (pageDoc["partOf"] === undefined || refOf(pageDoc["partOf"]) === context)
          && (pageDoc["next"] === undefined || (() => {
            const following = extractNextUri(pageDoc, "next");
            return !!following && following !== url && following !== context && samePublicOrigin(context, following);
          })())) {
          // Legacy post/activity pages may omit explicit IDs or exceed the
          // narrow cursor size. Preserve the original bounded traversal,
          // reusing this same freshly fetched first page, without creating
          // a frontier or treating mismatched identity as membership proof.
          return {legacyFirst:pageDoc};
        }
        pass.incomplete = true;
        await write(null);
        return found;
      }
      if (pages === 0) { pass.routes.push("context"); this.emit({ kind: "route", route: "context" }); }
      headDigest ??= page.digest;
      found += page.ids.filter(id => id !== threadKey).length;
      await this.fetchPosts(page.ids, "context", pass, sink, threadKey);
      // 'seen' by itself is not success: a pending/transient/failed
      // publication sets unresolvedPost. Budget exhaustion can leave items
      // unattempted. Re-read this same page instead of skipping either.
      if (pass.unresolvedPost || pass.threadLeaseLost || page.ids.some(id => !pass.settled.has(id) && !this.deps.isLocalUrl(id))) {
        if (!pass.truncated || pass.unresolvedPost) pass.incomplete = true;
        // A first page can consume the whole item budget before all its
        // members settle. Keep a validated *partial* first-page checkpoint
        // only after actual member progress; it must be re-read, not skipped.
        if (!visited.length && url === first && headDigest && !pass.threadLeaseLost
          && page.ids.some(id => id !== threadKey && pass.settled.has(id) && !this.deps.isLocalUrl(id))) {
          await write({ v:1, scope, headDigest, anchorPage:url, anchorDigest:page.digest, nextPage:url, visited:[], pendingFirst:true });
        }
        return found || 1;
      }
      visited.push(frontierHash(url));
      next = page.next;
      if (!next) { await write(null); return found; }
      if (visited.length >= MAX_FRONTIER_PAGES || visited.includes(frontierHash(next))) {
        pass.truncated = true; await write(null); return found || 1;
      }
      if (!await write({ v: 1, scope, headDigest, anchorPage: url, anchorDigest: page.digest, nextPage: next, visited })) return found || 1;
    }
    if (next) pass.truncated = true;
    return found || 1;
  }

  private async crawlHistory(historyUri: string, pass: Pass, sink: ConversationBackfillSink, threadKey: string): Promise<number> {
    if (this.deps.isLocalUrl(historyUri)) return 0;
    const doc = await this.fetchDocument(historyUri, pass);
    if (!doc || !looksLikeCollection(doc)) return 0;
    const refs = await this.collectItems(historyUri, doc, pass);
    const ids: string[] = [];
    for (const ref of refs) {
      if (ref.kind === "activity") ids.push(ref.objectId);
      else if (ref.kind === "post") ids.push(ref.id);
      else {
        // A bare activity address: read the activity for the post it carries.
        if (this.deps.isLocalUrl(ref.id)) continue;
        const activity = await this.fetchDocument(ref.id, pass);
        const carried = activity ? carriedPostId(activity) : null;
        if (carried) ids.push(carried);
      }
    }
    if (ids.length === 0) return 0;
    pass.routes.push("history");
    this.emit({ kind: "route", route: "history" });
    await this.fetchPosts(ids, "history", pass, sink, threadKey);
    return ids.filter((id) => id !== threadKey).length;
  }

  /**
   * Breadth-first through `replies` collections, a level at a time. A
   * collection the post's own server embedded in the post (Mastodon embeds
   * the first page) is read as it is; one given by address is fetched.
   */
  private async crawlReplies(start: RepliesRef[], pass: Pass, sink: ConversationBackfillSink, threadKey: string): Promise<void> {
    let level = start;
    const crawled = new Set<string>();
    for (let depth = 0; depth <= this.limits.maxDepth && level.length > 0; depth++) {
      const next: RepliesRef[] = [];
      for (const ref of level) {
        if (this.exhausted(pass)) return;
        const collectionUri = ref.uri;
        if (crawled.has(collectionUri) || this.deps.isLocalUrl(collectionUri)) continue;
        crawled.add(collectionUri);
        const doc = ref.embedded ?? (await this.fetchDocument(collectionUri, pass));
        if (!doc || !looksLikeCollection(doc)) continue;
        const refs = await this.collectItems(collectionUri, doc, pass);
        const ids = refs.flatMap((item) => (item.kind === "activity" ? [item.objectId] : [item.id]));
        const results = await this.fetchPosts(ids, "replies", pass, sink, threadKey);
        for (const result of results) {
          const replies =
            result.kind === "post"
              ? repliesRefOf(result.post.object)
              : result.kind === "known" && result.known?.replies
                ? { uri: result.known.replies }
                : null;
          if (replies) next.push(replies);
        }
      }
      if (depth === this.limits.maxDepth && next.length > 0) pass.truncated = true;
      level = next;
    }
  }

  /** Fetches posts a few at a time, in listing order, within the pass budget. */
  private async fetchPosts(
    ids: string[],
    route: BackfillRoute,
    pass: Pass,
    sink: ConversationBackfillSink,
    threadKey: string,
  ): Promise<FetchedPost[]> {
    const unique = [...new Set(ids)].filter((id) => !pass.seen.has(id) && !this.deps.isLocalUrl(id));
    const results: FetchedPost[] = [];
    let index = 0;
    const worker = async () => {
      while (index < unique.length) {
        if (this.exhausted(pass)) return;
        const id = unique[index++]!;
        try {
          results.push(await this.fetchPost(id, route, pass, sink, threadKey));
        } catch {
          // one post's failure (a store or publish error) never stops the others
          pass.unresolvedPost = true;
          results.push({ kind: "none" });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.limits.fetchConcurrency) }, worker));
    return results;
  }

  /**
   * Fetches one post from its own server, verifies and screens it, and
   * publishes it when accepted. A post fetched recently by any pass is not
   * fetched again (unless `force`): what it pointed at is reused.
   */
  private async fetchPost(
    id: string,
    route: BackfillRoute,
    pass: Pass,
    sink: ConversationBackfillSink,
    threadKey: string | null,
    options: { force?: boolean } = {},
  ): Promise<FetchedPost> {
    if (!httpsHostOf(id)) return { kind: "none" };
    pass.seen.add(id);
    const ttl = this.limits.objectCooldownSeconds;
    const claim = await this.deps.claims.claimObject(id, options.force === true);
    if (!claim.claimed) {
      this.emit({ kind: "post", outcome: "known", route });
      if (claim.pending && (!claim.known || options.force)) {
        pass.unresolvedPost = true;
        if (route === "root") pass.incomplete = true;
      }
      if (!claim.pending && claim.known) pass.settled.add(id);
      // Pending or definitively rejected is not a verified ancestor/root.
      return claim.known && !claim.known.negative ? { kind: "known", known: claim.known } : { kind: "none" };
    }
    const lost = () => {
      pass.unresolvedPost = true;
      if (route === "root") pass.incomplete = true;
    };
    const release = async (): Promise<boolean> => {
      const released = await this.deps.claims.releaseObject(id, claim.token).catch(() => false);
      if (!released) lost();
      return released;
    };
    const remember = async (known: KnownPost): Promise<boolean> => {
      const kept = await this.deps.claims.rememberObject(id, claim.token, known, ttl).catch(() => false);
      if (!kept) lost();
      return kept;
    };
    const renew = async (): Promise<boolean> => {
      const current = await this.deps.claims.renewObject(id, claim.token).catch(() => false);
      if (!current) lost();
      return current;
    };
    const isSameOrigin = (finalUrl: string | undefined): boolean => {
      const requestedHost = httpsHostOf(id);
      return !!requestedHost && typeof finalUrl === "string" && httpsHostOf(finalUrl) === requestedHost;
    };
    const settleGone = async (finalUrl: string | undefined): Promise<void> => {
      if (!isSameOrigin(finalUrl) || pass.threadLeaseLost || !await renew() || pass.threadLeaseLost) {
        lost();
        await release();
        this.emit({ kind: "post", outcome: "fetch-failed", route, reason: "gone-origin-or-lease-unverified" });
        return;
      }
      try {
        await sink.gone?.(id);
      } catch {
        // Do not cache a six-hour negative after losing the withdrawal
        // receipt. Preserve any preceding known post and retry within the
        // existing bounded policy; downstream IDs are stable on replay.
        lost();
        await release();
        this.emit({ kind: "post", outcome: "fetch-failed", route, reason: "gone-publish-failed" });
        return;
      }
      if (await remember({ negative: true })) pass.settled.add(id);
      this.emit({ kind: "post", outcome: "rejected", route, reason: "gone" });
    };
    const previousFp = claim.previous?.fp;
    if (this.exhausted(pass) || pass.pausedHosts.has(hostOf(id))) {
      await release();
      if (!pass.threadLeaseLost) pass.truncated = true;
      if (route === "root" && pass.pausedHosts.has(hostOf(id))) pass.incomplete = true;
      return { kind: "none" };
    }

    pass.items++;
    pass.requests++;
    let fetched: RemoteFetchResult;
    try {
      fetched = await this.deps.fetch({ url: id, ...(options.force ? { bypassCache: true } : {}) });
    } catch {
      fetched = { ok: false, status: 0, reason: "network" };
    }
    if (pass.threadLeaseLost) {
      await release();
      return { kind: "none" };
    }
    if (!fetched.ok) {
      const transient = isTransient(fetched);
      if (fetched.reason === "rate-limited") pass.pausedHosts.add(hostOf(id));
      if (transient) {
        pass.unresolvedPost = true;
        await release();
      }
      if (transient && route === "root") pass.incomplete = true;
      if (!transient) {
        if (fetched.reason === "remote-status" && fetched.status === 410) {
          // A redirect target must not withdraw another origin's post. A
          // failed downstream publication is not a completed observation.
          await settleGone(fetched.finalUrl);
          return { kind: "none" };
        } else {
          if (await remember({ negative: true })) pass.settled.add(id);
        }
      }
      this.emit({ kind: "post", outcome: "fetch-failed", route, reason: fetched.reason });
      return { kind: "none" };
    }

    if (isTombstone(fetched.body, id)) {
      await settleGone(fetched.finalUrl);
      return { kind: "none" };
    }
    if (!isSameOrigin(fetched.finalUrl)) {
      // A mismatched origin is not a verified negative or successful read.
      lost();
      await release();
      this.emit({ kind: "post", outcome: "rejected", route, reason: "origin-mismatch" });
      return { kind: "none" };
    }
    const verdict = verifyOriginPost(id, fetched.body);
    if (!verdict.ok) {
      if (await remember({ negative: true })) pass.settled.add(id);
      this.emit({ kind: "post", outcome: "rejected", route, reason: verdict.reason });
      return { kind: "none" };
    }
    const post = verdict.post;
    const freshOrigin = !fetched.cached && samePublicOrigin(id, fetched.finalUrl);
    pass.fetched.add(id);
    const fp = fingerprintOf(post.object);
    if (previousFp === fp && !claim.previous?.refused) {
      // Read again (the first post, for its counts) and unchanged: nothing new to publish.
      if (!await release()) return { kind: "none" };
      pass.settled.add(id);
      this.emit({ kind: "post", outcome: "unchanged", route });
      return { kind: "post", post, freshOrigin };
    }

    let refusal: string | null;
    try {
      refusal = await sink.screen(post);
    } catch (error) {
      await release();
      lost();
      throw error;
    }
    if (refusal) {
      if (!await remember({ ...pointersOf(post.object), fp, refused: true })) return { kind: "none" };
      pass.settled.add(id);
      pass.screened++;
      this.emit({ kind: "post", outcome: "screened", route, reason: refusal });
      // Not published, but its replies are still followed.
      return { kind: "post", post, freshOrigin };
    }
    // A slow worker cannot publish a fetched object after its lease was lost.
    // The existing stable origin-fetched Create ID still makes replay
    // idempotent if publication succeeds but the completion receipt is lost.
    if (pass.threadLeaseLost) {
      await release();
      return { kind: "none" };
    }
    if (!await renew()) return { kind: "none" };
    if (pass.threadLeaseLost) {
      await release();
      return { kind: "none" };
    }
    try {
      await sink.publish(post, route, threadKey);
    } catch (error) {
      // Not kept as read, so a later pass tries it again.
      await release();
      this.emit({ kind: "post", outcome: "fetch-failed", route, reason: "publish-failed" });
      throw error;
    }
    if (await remember({ ...pointersOf(post.object), fp })) pass.settled.add(id);
    pass.published++;
    this.emit({ kind: "post", outcome: "published", route });
    return { kind: "post", post, freshOrigin };
  }

  /** Item references of a collection: its own items, then `first`/`next` pages. */
  private async collectItems(collectionUri: string, doc: Record<string, unknown>, pass: Pass, prefetchedFirst?: {uri: string; doc: Record<string, unknown>}): Promise<ItemRef[]> {
    const refs: ItemRef[] = [...itemRefsOf(doc)];
    const visited = new Set<string>([collectionUri]);
    let nextUri = extractNextUri(doc, "first") ?? extractNextUri(doc, "next");
    // `first` may be an embedded page (Mastodon embeds the first page of replies).
    const embeddedFirst = isRecord(doc["first"]) ? (doc["first"] as Record<string, unknown>) : null;
    if (embeddedFirst && (Array.isArray(embeddedFirst["orderedItems"]) || Array.isArray(embeddedFirst["items"]))) {
      refs.push(...itemRefsOf(embeddedFirst));
      nextUri = extractNextUri(embeddedFirst, "next");
    }
    for (let pages = 0; nextUri && pages < this.limits.maxPagesPerCollection; pages++) {
      if (visited.has(nextUri) || this.deps.isLocalUrl(nextUri)) break;
      visited.add(nextUri);
      const page = prefetchedFirst && prefetchedFirst.uri === nextUri ? prefetchedFirst.doc : await this.fetchDocument(nextUri, pass);
      if (!page) break;
      refs.push(...itemRefsOf(page));
      nextUri = extractNextUri(page, "next");
      if (pages + 1 === this.limits.maxPagesPerCollection && nextUri) pass.truncated = true;
    }
    return refs;
  }

  private async fetchDocument(url: string, pass: Pass, freshOrigin = false): Promise<Record<string, unknown> | null> {
    const result = await this.readDocument(url, pass, freshOrigin);
    return result.kind === "document" ? result.doc : null;
  }

  private async readDocument(url: string, pass: Pass, freshOrigin = false): Promise<
    {kind: "document"; doc: Record<string, unknown>} | {kind: "retry"} | {kind: "unavailable"}
  > {
    if (!httpsHostOf(url)) return {kind:"unavailable"};
    if (this.exhausted(pass) || pass.pausedHosts.has(hostOf(url))) {
      if (pass.pausedHosts.has(hostOf(url))) pass.incomplete = true;
      return {kind:"retry"};
    }
    pass.requests++;
    let fetched: RemoteFetchResult;
    try {
      fetched = await this.deps.fetch({ url, ...(freshOrigin ? { bypassCache: true } : {}) });
    } catch {
      pass.incomplete = true;
      return {kind:"retry"};
    }
    if (!fetched.ok) {
      const transient = isTransient(fetched);
      if (transient) pass.incomplete = true;
      if (fetched.reason === "rate-limited") pass.pausedHosts.add(hostOf(url));
      return {kind:transient ? "retry" : "unavailable"};
    }
    if (freshOrigin && (fetched.cached || !samePublicOrigin(url, fetched.finalUrl))) {
      pass.incomplete = true;
      return {kind:"unavailable"};
    }
    if (pass.threadLeaseLost) return {kind:"retry"};
    return isRecord(fetched.body) ? {kind:"document",doc:fetched.body} : {kind:"unavailable"};
  }

  private exhausted(pass: Pass): boolean {
    if (pass.threadLeaseLost) return true;
    if (pass.requests >= this.limits.maxRequests || pass.items >= this.limits.maxItems) {
      pass.truncated = true;
      return true;
    }
    return false;
  }

  private result(pass: Pass, threadKey: string | null, skippedCooldown = false): ConversationBackfillResult {
    return {
      threadKey,
      published: pass.published,
      screened: pass.screened,
      requests: pass.requests,
      routes: pass.routes,
      truncated: pass.truncated,
      incomplete: pass.incomplete || pass.unresolvedPost,
      skippedCooldown,
      ...(pass.continuationPending && !pass.threadLeaseLost ? { continuationPending: true,
        cooldownRetrySeconds: pass.incomplete ? INCOMPLETE_RETRY_SECONDS : this.limits.threadCooldownSeconds } : {}),
      ...(skippedCooldown ? { cooldownRetrySeconds: this.limits.threadCooldownSeconds } : {}),
    };
  }

  private emit(event: ConversationBackfillEvent): void {
    try {
      this.deps.onEvent?.(event);
    } catch {
      // metrics must never break a pass
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** `uri`: a bare address, a post in a posts collection or an activity in a history. */
interface RepliesRef {
  uri: string;
  /** The collection as the post's own server embedded it, when it did. */
  embedded?: Record<string, unknown>;
}

function repliesRefOf(object: Record<string, unknown>): RepliesRef | null {
  const uri = extractRepliesUri(object);
  if (!uri || !httpsHostOf(uri)) return null;
  const value = object["replies"];
  return isRecord(value) && looksLikeCollection(value) ? { uri, embedded: value } : { uri };
}

type ItemRef = { kind: "uri"; id: string } | { kind: "post"; id: string } | { kind: "activity"; objectId: string };

/**
 * What a collection's items point at. Only addresses are taken: an inline
 * post is fetched again from its own `id`. Activities (Create, Update, and
 * FEP-171b `Add` wrapping one) give the address of the post they carry.
 */
function itemRefsOf(doc: Record<string, unknown>): ItemRef[] {
  const raw = doc["orderedItems"] ?? doc["items"];
  if (!Array.isArray(raw)) return [];
  const refs: ItemRef[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (httpsHostOf(item)) refs.push({ kind: "uri", id: item });
      continue;
    }
    if (!isRecord(item)) continue;
    const type = typeof item["type"] === "string" ? item["type"] : "";
    if (CARRIER_ACTIVITY_TYPES.has(type)) {
      const carried = carriedPostId(item);
      if (carried) refs.push({ kind: "activity", objectId: carried });
      continue;
    }
    if (CONVERSATION_POST_TYPES.has(type) || type === "") {
      const id = item["id"];
      if (typeof id === "string" && httpsHostOf(id)) refs.push({ kind: "post", id });
    }
  }
  return refs;
}

/** The post a Create/Update carries, or the one an Add of a Create/Update carries. */
function carriedPostId(activity: Record<string, unknown>, depth = 0): string | null {
  const object = activity["object"];
  // Add{object: "<activity URI>"} names an activity, not a post.
  if (typeof object === "string") return activity["type"] !== "Add" && httpsHostOf(object) ? object : null;
  if (!isRecord(object)) return null;
  const type = typeof object["type"] === "string" ? object["type"] : "";
  if (CARRIER_ACTIVITY_TYPES.has(type) && depth === 0) return carriedPostId(object, 1);
  if (!CONVERSATION_POST_TYPES.has(type)) return null;
  const id = object["id"];
  return typeof id === "string" && httpsHostOf(id) ? id : null;
}

const isTransient = ({ reason, status }: { reason: string; status: number }): boolean =>
  TRANSIENT_REFUSALS.has(reason) || (reason === "remote-status" && (status >= 500 || status === 429));

/** What a server leaves where a post was deleted. */
export const isTombstone = (body: unknown, id: string): boolean => isRecord(body) && body["type"] === "Tombstone" && body["id"] === id;

function fingerprintOf(object: Record<string, unknown>): string {
  return createHash("sha256").update(stableStringify(object)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function pointersOf(object: Record<string, unknown>): KnownPost {
  const known: KnownPost = {};
  const parent = extractInReplyToUri(object);
  const context = extractContextCollectionUri(object);
  const replies = extractRepliesUri(object);
  const history = extractContextHistoryUri(object);
  if (parent && httpsHostOf(parent)) known.parent = parent;
  if (history && httpsHostOf(history)) known.history = history;
  if (context && httpsHostOf(context)) known.context = context;
  if (replies && httpsHostOf(replies)) known.replies = replies;
  return known;
}

function httpsHostOf(value: string): string | null {
  if (value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

function hostOf(value: string): string {
  return httpsHostOf(value) ?? "";
}

function refOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value["id"] === "string") return value["id"];
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null)) as Partial<T>;
}
