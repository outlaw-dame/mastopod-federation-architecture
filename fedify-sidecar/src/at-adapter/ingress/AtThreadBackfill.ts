/**
 * ATProto conversation backfill: bring in the rest of a thread, each post
 * from its author's own PDS.
 *
 * When a verified reply arrives (from an account someone here follows, or one
 * that answers a local account), the posts around it are fetched:
 *
 *   1. its parent and the thread's first post (the reply's `reply.parent`
 *      and `reply.root` refs);
 *   2. the rest of the thread, found through an index, because in ATProto a
 *      reply lives only in its writer's repo and nothing in the first post
 *      points at it. The index is only a list of addresses:
 *        - a Constellation backlink index (`.reply.root.uri` links), when
 *          one is configured: every reply, blocked branches included;
 *        - otherwise an AppView's app.bsky.feed.getPostThread, unsigned (no
 *          viewer blocks apply), which also gives like/repost/reply/quote
 *          counts.
 *
 * Origin first: every post is then read from its author's PDS with
 * com.atproto.sync.getRecord and proven against the repo's signed commit.
 * What the index says a post contains is never used.
 *
 * Blocks apply per post: a PDS host blocked here is never contacted, so only
 * that author's posts are missing; the spam screen runs on each post as on
 * any verified commit; replies the first post's author hid (threadgate
 * `hiddenReplies`, read from that author's own repo) are left out. Per-user blocks and mutes are the viewer's,
 * applied where a timeline or thread is read.
 *
 * Counts: ATProto has no single origin for them (likes live in the likers'
 * repos), so they come from the index that aggregates them (the AppView).
 *
 * Cost bounds: one pass per thread per cooldown and a post fetched by any pass
 * is not fetched again for a while (Redis claims shared by replicas), posts
 * per pass capped, a few passes at once per process (extra ones skipped).
 */

import { createHash } from "node:crypto";
import type { AtIngressHttpClient } from "./AtIngressHttpClient.js";
import type { ProvenRecord } from "./ProductionAtCommitVerifier.js";

/** At most this many quoted posts are being read at once. */
const MAX_QUOTES_IN_FLIGHT = 8;
/** How soon a thread may be listed again when the index didn't answer. */
const UNREAD_RETRY_SECONDS = 120;
/** At most this many posts of a branch are asked about, one by one, for their answers. */
const MOST_BRANCH_READS = 60;

export const POST_COLLECTION = "app.bsky.feed.post";

export interface AtPostCounts {
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;
  quoteCount?: number;
}

export interface AtThreadListing {
  /** at-uris of the thread's posts the index knows, first post first. */
  posts: string[];
  /** Counts per at-uri, where the index gives them. */
  counts: Map<string, AtPostCounts>;
  /** Replies the first post's author hid. */
  hidden: Set<string>;
}

export interface AtThreadIndex {
  listThread(rootUri: string, maxPosts: number): Promise<AtThreadListing | null>;
  /** The answers under a reply, for an index whose thread listing only knows whole threads. */
  listBranch?(uri: string, maxPosts: number): Promise<AtThreadListing | null>;
  /** What a post answers (undefined when the index can't say, null when it answers nothing). */
  refsOf?(uri: string): Promise<{ parent: string; root: string } | null | undefined>;
}

export interface AtThreadBackfillClaims {
  claimThread(rootUri: string, ttlSeconds: number): Promise<boolean>;
  /** Lets the thread be listed again after this long: the index could not be read. */
  retryThreadIn(rootUri: string, seconds: number): Promise<void>;
  /** Claims a post; when read recently, gives back what was remembered about it. */
  claimPost(uri: string, ttlSeconds: number): Promise<{ claimed: boolean; remembered: string | null }>;
  /** Records what was published (record CID and counts), keeping the claim. */
  rememberPost(uri: string, value: string, ttlSeconds: number): Promise<void>;
  releasePost(uri: string): Promise<void>;
  /** What rememberPost kept for a post, without claiming it. */
  rememberedPost(uri: string): Promise<string | null>;
}

export const THREADGATE_COLLECTION = "app.bsky.feed.threadgate";

export type AtRecordFetchResult = ProvenRecord | { status: "failed"; reason: string; pdsHost?: string };

export interface AtThreadPost {
  did: string;
  rkey: string;
  uri: string;
  cid: string;
  rev: string;
  record: Record<string, unknown>;
  counts?: AtPostCounts;
}

export type AtThreadRoute = "parent" | "root" | "thread" | "quote" | "popular";

export interface AtThreadBackfillDeps {
  fetchRecord(did: string, collection: string, rkey: string): Promise<AtRecordFetchResult>;
  index?: AtThreadIndex;
  claims: AtThreadBackfillClaims;
  /** Hands a proven post downstream (spam-screened and published there). */
  publish(post: AtThreadPost, route: AtThreadRoute): Promise<void>;
  /** True for DIDs whose posts reach us anyway (local accounts). */
  isLocalDid?(did: string): Promise<boolean>;
  /** A thread could not be read because every pass was taken: it can be opened later. */
  onBusy?(uri: string): void;
  limits?: Partial<AtThreadBackfillLimits>;
  onEvent?(event: AtThreadBackfillEvent): void;
}

export interface AtThreadBackfillLimits {
  maxPosts: number;
  threadCooldownSeconds: number;
  postCooldownSeconds: number;
  maxConcurrentPasses: number;
  fetchConcurrency: number;
}

export const DEFAULT_AT_THREAD_BACKFILL_LIMITS: AtThreadBackfillLimits = {
  maxPosts: 300,
  threadCooldownSeconds: 900,
  postCooldownSeconds: 6 * 3600,
  maxConcurrentPasses: 4,
  fetchConcurrency: 4,
};

export type AtThreadBackfillEvent =
  | { kind: "pass"; outcome: "done" | "skipped-busy" | "skipped-cooldown" | "no-thread" | "error" }
  | { kind: "post"; outcome: "published" | "unchanged" | "absent" | "failed" | "known" | "hidden"; route: AtThreadRoute };

const AT_URI = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.:-]{1,253}))\/([a-zA-Z0-9.-]{1,317})\/([a-zA-Z0-9._:~-]{1,512})$/u;

export function parseAtUri(uri: unknown): { did: string; collection: string; rkey: string } | null {
  if (typeof uri !== "string" || uri.length > 1024) return null;
  const match = AT_URI.exec(uri);
  return match ? { did: match[1]!, collection: match[2]!, rkey: match[3]! } : null;
}

/** The at:// URI of the post a post quotes, if it quotes a post. */
export function quotedUriOf(record: Record<string, unknown> | null | undefined): string | null {
  const embed = record?.["embed"];
  if (!embed || typeof embed !== "object") return null;
  const type = (embed as Record<string, unknown>)["$type"];
  const holder = type === "app.bsky.embed.record"
    ? (embed as Record<string, unknown>)["record"]
    : type === "app.bsky.embed.recordWithMedia"
      ? ((embed as Record<string, unknown>)["record"] as Record<string, unknown> | undefined)?.["record"]
      : null;
  const uri = holder && typeof holder === "object" ? (holder as Record<string, unknown>)["uri"] : null;
  if (typeof uri !== "string") return null;
  const parsed = parseAtUri(uri);
  return parsed && parsed.collection === POST_COLLECTION ? uri : null;
}

/** The `reply.parent` and `reply.root` at-uris of a post record, when it is a reply. */
export function replyRefsOf(record: Record<string, unknown> | null | undefined): { parent: string; root: string } | null {
  const reply = record?.["reply"];
  if (!reply || typeof reply !== "object") return null;
  const parent = (reply as any).parent?.uri;
  const root = (reply as any).root?.uri;
  if (!parseAtUri(parent) || !parseAtUri(root)) return null;
  return { parent, root };
}

export class AtThreadBackfill {
  private readonly limits: AtThreadBackfillLimits;
  private running = 0;
  /** Quoted-post reads in flight; more are dropped (a quoted post is also read when someone opens it). */
  private quoting = 0;

  constructor(private readonly deps: AtThreadBackfillDeps) {
    this.limits = { ...DEFAULT_AT_THREAD_BACKFILL_LIMITS, ...definedOnly(deps.limits ?? {}) };
  }

  /** Starts from a verified reply. Never throws. */
  async triggerFromReply(reply: { did: string; rkey: string; record: Record<string, unknown> }): Promise<number | null> {
    const refs = replyRefsOf(reply.record);
    if (!refs) return null;
    if (this.running >= this.limits.maxConcurrentPasses) {
      this.emit({ kind: "pass", outcome: "skipped-busy" });
      this.deps.onBusy?.(`at://${reply.did}/${POST_COLLECTION}/${reply.rkey}`);
      return null;
    }
    this.running++;
    try {
      return await this.runPass(`at://${reply.did}/${POST_COLLECTION}/${reply.rkey}`, refs);
    } catch {
      this.emit({ kind: "pass", outcome: "error" });
      return null;
    } finally {
      this.running--;
    }
  }

  /**
   * A thread someone opened, or the second look at a post that came in some
   * time ago (see ConversationRecheck). The post may be the first or a reply:
   * then the posts above it, its thread and the answers under it are read.
   * Null when every pass is taken, or nothing tells which thread the post is
   * in just now: then it can be opened later. Never throws.
   */
  async open(uri: string): Promise<number | null> {
    const parsed = parseAtUri(uri);
    if (!parsed || parsed.collection !== POST_COLLECTION) return 0;
    if (this.running >= this.limits.maxConcurrentPasses) {
      this.emit({ kind: "pass", outcome: "skipped-busy" });
      return null;
    }
    this.running++;
    try {
      const read = await this.deps.fetchRecord(parsed.did, parsed.collection, parsed.rkey).catch(() => null);
      // Its author's server not answering doesn't make it a first post: the index names its thread, too.
      const refs = read?.status === "found" ? replyRefsOf(read.record)
        : read?.status === "absent" ? null
        : await this.deps.index?.refsOf?.(uri).catch(() => undefined);
      if (refs === undefined) {
        this.emit({ kind: "pass", outcome: "no-thread" });
        return null;
      }
      return await this.runPass(null, refs ?? { parent: uri, root: uri }, { uri, read });
    } catch {
      this.emit({ kind: "pass", outcome: "error" });
      return 0;
    } finally {
      this.running--;
    }
  }

  /**
   * The post a post quotes (app.bsky.embed.record, or recordWithMedia), read
   * once from its author's PDS: one step, its own quotes are not followed.
   */
  async fetchQuoted(record: Record<string, unknown> | null | undefined): Promise<boolean> {
    const uri = quotedUriOf(record);
    if (!uri) return false;
    if (this.quoting >= MAX_QUOTES_IN_FLIGHT) {
      this.emit({ kind: "pass", outcome: "skipped-busy" });
      return false;
    }
    this.quoting++;
    try {
      return await this.safely(() => this.fetchAndPublish(uri, "quote", undefined));
    } finally {
      this.quoting--;
    }
  }

  /** One post by itself (a popular one), read from its author's PDS; not again while it was read recently. */
  readPost(uri: string): Promise<boolean> {
    return this.safely(() => this.fetchAndPublish(uri, "popular", undefined));
  }

  /** Whether a post was read and passed on recently, by whatever asked for it. */
  passedOn(uri: string): Promise<boolean> {
    return this.safely(async () => (await this.deps.claims.rememberedPost(uri)) !== null);
  }

  private async runPass(
    selfUri: string | null,
    refs: { parent: string; root: string },
    opened?: { uri: string; read: AtRecordFetchResult | null },
  ): Promise<number> {
    const seen = new Set<string>(selfUri ? [selfUri] : []);
    let published = 0;
    let fetched = 0;

    // The thread's listing, once per cooldown (it also carries counts).
    let thread: AtThreadListing | null = null;
    let threadOutcome: "skipped-cooldown" | "no-thread" | null = null;
    const list = async (uri: string, branch = false): Promise<AtThreadListing | null> => {
      const index = this.deps.index!;
      const listing = await (branch && index.listBranch ? index.listBranch(uri, this.limits.maxPosts) : index.listThread(uri, this.limits.maxPosts)).catch(() => null);
      if (!listing) await this.deps.claims.retryThreadIn(uri, UNREAD_RETRY_SECONDS).catch(() => undefined);
      return listing;
    };
    if (!this.deps.index) {
      threadOutcome = "no-thread";
    } else if (!(await this.deps.claims.claimThread(refs.root, this.limits.threadCooldownSeconds))) {
      threadOutcome = "skipped-cooldown";
    } else {
      thread = await list(refs.root);
      if (!thread) threadOutcome = "no-thread";
    }
    // Those whose own listing was just read, with their counts: worth reading again.
    const fresh = new Set<string>(thread ? [refs.root] : []);
    // An index lists a long thread in part, so the answers under an opened reply are asked for by themselves.
    if (opened && opened.uri !== refs.root && this.deps.index
      && (await this.deps.claims.claimThread(opened.uri, this.limits.threadCooldownSeconds))) {
      const branch = await list(opened.uri, true);
      if (branch) {
        fresh.add(opened.uri);
        thread = {
          posts: [...new Set([...branch.posts, ...(thread?.posts ?? [])])],
          counts: new Map([...(thread?.counts ?? []), ...branch.counts]),
          hidden: new Set([...(thread?.hidden ?? []), ...branch.hidden]),
        };
      }
    }

    // Replies the first post's author hid, read from their own repo (the
    // threadgate shares the first post's rkey), whatever the index says.
    const hidden = new Set<string>(thread?.hidden ?? []);
    if (thread || opened) {
      for (const uri of await this.hiddenRepliesOf(refs.root)) hidden.add(uri);
    }

    // 1. The parent and the first post, from their authors' repos.
    const above: Array<[string, AtThreadRoute]> = [
      ...(refs.parent !== refs.root ? [[refs.parent, "parent"] as [string, AtThreadRoute]] : []),
      [refs.root, "root"],
      ...(opened && opened.uri !== refs.root ? [[opened.uri, "thread"] as [string, AtThreadRoute]] : []),
    ];
    for (const [uri, route] of above) {
      if (seen.has(uri)) continue;
      seen.add(uri);
      if (hidden.has(uri)) {
        this.emit({ kind: "post", outcome: "hidden", route });
        continue;
      }
      fetched++;
      // The first post is read again on each thread pass, for fresh counts.
      if (await this.safely(() => this.fetchAndPublish(uri, route, thread?.counts.get(uri),
        fresh.has(uri), uri === opened?.uri ? opened.read : null))) published++;
    }

    if (!thread) {
      this.emit({ kind: "pass", outcome: threadOutcome ?? "no-thread" });
      return published;
    }

    // 2. The rest of the thread.
    const listing = thread;
    const queue = listing.posts.filter((uri) => {
      if (seen.has(uri)) return false;
      seen.add(uri);
      if (hidden.has(uri)) {
        this.emit({ kind: "post", outcome: "hidden", route: "thread" });
        return false;
      }
      return parseAtUri(uri)?.collection === POST_COLLECTION;
    });
    let index = 0;
    const worker = async () => {
      while (index < queue.length && fetched < this.limits.maxPosts) {
        const uri = queue[index++]!;
        fetched++;
        if (await this.safely(() => this.fetchAndPublish(uri, "thread", listing.counts.get(uri)))) published++;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.limits.fetchConcurrency) }, worker));
    this.emit({ kind: "pass", outcome: "done" });
    return published;
  }

  /** One post's failure (a store or publish error) never stops the others. */
  private async safely(run: () => Promise<boolean>): Promise<boolean> {
    try {
      return await run();
    } catch {
      return false;
    }
  }

  private async hiddenRepliesOf(rootUri: string): Promise<string[]> {
    const root = parseAtUri(rootUri);
    if (!root) return [];
    const gate = await this.deps.fetchRecord(root.did, THREADGATE_COLLECTION, root.rkey).catch(() => null);
    if (!gate || gate.status !== "found") return [];
    const hiddenReplies = gate.record["hiddenReplies"];
    return Array.isArray(hiddenReplies) ? hiddenReplies.filter((entry): entry is string => typeof entry === "string").slice(0, 1_000) : [];
  }

  private async fetchAndPublish(uri: string, route: AtThreadRoute, counts: AtPostCounts | undefined, force = false, read: AtRecordFetchResult | null = null): Promise<boolean> {
    const parsed = parseAtUri(uri);
    if (!parsed || parsed.collection !== POST_COLLECTION) return false;
    if (this.deps.isLocalDid && (await this.deps.isLocalDid(parsed.did).catch(() => false))) return false;
    const claim = await this.deps.claims.claimPost(uri, this.limits.postCooldownSeconds);
    if (!claim.claimed && !force) {
      this.emit({ kind: "post", outcome: "known", route });
      return false;
    }
    // Only a claim this pass took is given back on failure.
    const release = async () => {
      if (claim.claimed) await this.deps.claims.releasePost(uri).catch(() => undefined);
    };
    const result = read ?? await this.deps.fetchRecord(parsed.did, parsed.collection, parsed.rkey);
    if (result.status === "failed") {
      await release();
      this.emit({ kind: "post", outcome: "failed", route });
      return false;
    }
    if (result.status === "absent") {
      this.emit({ kind: "post", outcome: "absent", route });
      return false;
    }
    // Read again for counts: publish only when the record or its counts moved.
    const remembered = JSON.stringify({ cid: result.cid, counts: counts ?? null });
    // Counts that aren't known now don't take back those that were.
    if (!claim.claimed && (claim.remembered === remembered || (!counts && claim.remembered?.startsWith(`{"cid":${JSON.stringify(result.cid)},`)))) {
      this.emit({ kind: "post", outcome: "unchanged", route });
      return false;
    }
    try {
      await this.deps.publish(
        { did: parsed.did, rkey: parsed.rkey, uri, cid: result.cid, rev: result.rev, record: result.record, ...(counts ? { counts } : {}) },
        route,
      );
    } catch (error) {
      await release();
      throw error;
    }
    await this.deps.claims.rememberPost(uri, remembered, this.limits.postCooldownSeconds).catch(() => undefined);
    this.emit({ kind: "post", outcome: "published", route });
    return true;
  }

  private emit(event: AtThreadBackfillEvent): void {
    try {
      this.deps.onEvent?.(event);
    } catch {
      // metrics never break a pass
    }
  }
}

// ---------------------------------------------------------------------------
// Thread indexes
// ---------------------------------------------------------------------------

/**
 * An AppView's app.bsky.feed.getPostThread, unsigned. Blocked branches come
 * back as #blockedPost without replies (the AppView's call, made between the
 * people involved, not by us); posts not found are skipped.
 */
export class AppViewThreadIndex implements AtThreadIndex {
  constructor(
    private readonly http: Pick<AtIngressHttpClient, "requestJson">,
    private readonly baseUrl: string,
    private readonly depth = 100,
  ) {}

  /** Only the addresses are taken from the AppView: which thread to read, not what the post says. */
  async refsOf(uri: string): Promise<{ parent: string; root: string } | null | undefined> {
    const url = new URL("/xrpc/app.bsky.feed.getPosts", this.baseUrl);
    url.searchParams.set("uris", uri);
    const body = await this.http.requestJson(url.toString(), { accept: "application/json", maxBytes: 256_000 });
    const post = Array.isArray(body["posts"]) ? body["posts"][0] : null;
    return isRecord(post) && isRecord(post["record"]) ? replyRefsOf(post["record"]) : undefined;
  }

  async listThread(rootUri: string, maxPosts: number): Promise<AtThreadListing | null> {
    const url = new URL("/xrpc/app.bsky.feed.getPostThread", this.baseUrl);
    url.searchParams.set("uri", rootUri);
    url.searchParams.set("depth", String(this.depth));
    url.searchParams.set("parentHeight", "0");
    const body = await this.http.requestJson(url.toString(), {
      accept: "application/json",
      maxBytes: 4_000_000,
      // Each reply is two levels below what it answers, and has some of its own.
      maxDepth: 2 * this.depth + 24,
      maxNodes: 400_000,
    });
    const thread = body["thread"];
    if (!isRecord(thread)) return null;
    const listing: AtThreadListing = { posts: [], counts: new Map(), hidden: new Set() };
    const gate = isRecord(body["threadgate"]) ? body["threadgate"] : isRecord(thread["threadgate"]) ? thread["threadgate"] : null;
    const hiddenReplies = gate && isRecord(gate["record"]) ? gate["record"]["hiddenReplies"] : null;
    if (Array.isArray(hiddenReplies)) {
      for (const uri of hiddenReplies) if (typeof uri === "string") listing.hidden.add(uri);
    }
    const queue: unknown[] = [thread];
    while (queue.length > 0 && listing.posts.length < maxPosts) {
      const node = queue.shift();
      if (!isRecord(node) || node["$type"] !== "app.bsky.feed.defs#threadViewPost") continue;
      const post = node["post"];
      if (isRecord(post) && typeof post["uri"] === "string" && parseAtUri(post["uri"])) {
        listing.posts.push(post["uri"]);
        const counts: AtPostCounts = {};
        for (const key of ["likeCount", "repostCount", "replyCount", "quoteCount"] as const) {
          const value = post[key];
          if (typeof value === "number" && Number.isInteger(value) && value >= 0) counts[key] = value;
        }
        if (Object.keys(counts).length > 0) listing.counts.set(post["uri"], counts);
      }
      if (Array.isArray(node["replies"])) queue.push(...node["replies"]);
    }
    return listing;
  }
}

/**
 * A Constellation backlink index: every post whose `reply.root.uri` is the
 * first post, from the whole network, blocked branches included. Counts are
 * not read here.
 */
export class ConstellationThreadIndex implements AtThreadIndex {
  constructor(
    private readonly http: Pick<AtIngressHttpClient, "requestJson">,
    private readonly baseUrl: string,
  ) {}

  listThread(rootUri: string, maxPosts: number): Promise<AtThreadListing | null> {
    return this.collect(rootUri, ".reply.root.uri", maxPosts);
  }

  /** Every answer names the thread's first post as its root, so a branch is walked down from parent to answer. */
  async listBranch(uri: string, maxPosts: number): Promise<AtThreadListing | null> {
    const posts = new Set([uri]);
    let asked = 0;
    for (const parent of posts) {
      if (posts.size >= maxPosts || asked++ >= MOST_BRANCH_READS) break;
      for (const answer of (await this.collect(parent, ".reply.parent.uri", maxPosts - posts.size + 1)).posts) posts.add(answer);
    }
    return { posts: [...posts], counts: new Map(), hidden: new Set() };
  }

  private async collect(target: string, path: string, maxPosts: number): Promise<AtThreadListing> {
    const listing: AtThreadListing = { posts: [target], counts: new Map(), hidden: new Set() };
    let cursor: string | null = null;
    for (let pages = 0; pages < 20 && listing.posts.length < maxPosts; pages++) {
      const url = new URL("/links", this.baseUrl);
      url.searchParams.set("target", target);
      url.searchParams.set("collection", POST_COLLECTION);
      url.searchParams.set("path", path);
      url.searchParams.set("limit", "100");
      if (cursor) url.searchParams.set("cursor", cursor);
      const body = await this.http.requestJson(url.toString(), { accept: "application/json", maxBytes: 1_000_000 });
      const records = body["linking_records"];
      if (!Array.isArray(records)) break;
      for (const entry of records) {
        if (!isRecord(entry)) continue;
        const uri = `at://${String(entry["did"])}/${String(entry["collection"])}/${String(entry["rkey"])}`;
        if (parseAtUri(uri)) listing.posts.push(uri);
        if (listing.posts.length >= maxPosts) break;
      }
      cursor = typeof body["cursor"] === "string" && body["cursor"].length > 0 ? body["cursor"] : null;
      if (!cursor) break;
    }
    return listing;
  }
}

// ---------------------------------------------------------------------------
// Redis claims
// ---------------------------------------------------------------------------

export interface AtThreadBackfillRedis {
  set(key: string, value: string, mode: "EX", ttlSeconds: number, nx: "NX"): Promise<string | null>;
  set(key: string, value: string, mode: "EX", ttlSeconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
}

export class RedisAtThreadBackfillClaims implements AtThreadBackfillClaims {
  constructor(private readonly redis: AtThreadBackfillRedis) {}

  private key(kind: "thread" | "post", uri: string): string {
    return `at:thread-backfill:v1:${kind}:${createHash("sha256").update(uri).digest("hex")}`;
  }

  async claimThread(rootUri: string, ttlSeconds: number): Promise<boolean> {
    return (await this.redis.set(this.key("thread", rootUri), "1", "EX", ttlSeconds, "NX")) === "OK";
  }

  async retryThreadIn(rootUri: string, seconds: number): Promise<void> {
    await this.redis.set(this.key("thread", rootUri), "1", "EX", seconds);
  }

  async claimPost(uri: string, ttlSeconds: number): Promise<{ claimed: boolean; remembered: string | null }> {
    const key = this.key("post", uri);
    if ((await this.redis.set(key, "1", "EX", ttlSeconds, "NX")) === "OK") return { claimed: true, remembered: null };
    return { claimed: false, remembered: await this.rememberedPost(uri) };
  }

  async rememberedPost(uri: string): Promise<string | null> {
    const value = await this.redis.get(this.key("post", uri));
    return value && value !== "1" ? value : null;
  }

  async rememberPost(uri: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(this.key("post", uri), value, "EX", ttlSeconds);
  }

  async releasePost(uri: string): Promise<void> {
    await this.redis.del(this.key("post", uri));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definedOnly<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== null)) as Partial<T>;
}
