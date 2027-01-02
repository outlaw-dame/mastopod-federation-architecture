/**
 * Tells Memory which ATProto post and which ActivityPub post are one, for posts by our own accounts.
 *
 * An account here is one identity on both networks, so each of its public posts exists on both, and Memory gets both.
 * Neither is a copy of the other. Only this server knows that they are one post, and where it was written: Memory then
 * shows the first and leaves the second out where a feed holds both.
 *
 *  - Written to the Pod: the ATProto alias names the ActivityPub post it was made for.
 *  - Written in an ATProto app: the Pod gives it an ActivityPub id, kept as a PostLink.
 *
 * Pairs wait in a Redis set until Memory has answered for them, so none is lost while it can't be reached, and no post
 * waits for it. Saying a pair twice does no harm.
 *
 * On when posts are passed on to Memory (AtIngressToMemory), to the same server with the same secret.
 * MEMORY_SAME_POSTS=false turns it off.
 */
import type { AtAliasRecord, AtAliasStore } from "../../at-adapter/repo/AtAliasStore.js";
import type { MemoryApWebhookConfig } from "../../delivery/memory-ap-webhook-config.js";
import { httpId, type PostLink, type PostLinkStore } from "./PostLinkStore.js";

const POSTS = "app.bsky.feed.post";
const INGRESS_PATH = "/at/webhook/ingress";
/** An article's short Bluesky post is known by the article's id with this after it. */
const TEASER = "::teaser";
const BATCH = 100;
/** Memory's own limit for an address. */
const MAX_URI = 2048;
const TIMEOUT_MS = 10_000;
/** The pairs themselves are no good: sending them again won't help. */
const PERMANENT = new Set([400, 413, 422]);

export interface PostPair {
  /** The post where it was written. */
  first: string;
  second: string;
}

interface RedisLike {
  sadd(key: string, ...members: string[]): Promise<unknown>;
  srem(key: string, ...members: string[]): Promise<unknown>;
  srandmember(key: string, count: number): Promise<string[]>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
}

interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** Where to send pairs, or null when posts don't go to Memory or this is turned off. */
export function samePostsEndpoint(memoryAt: MemoryApWebhookConfig, env: NodeJS.ProcessEnv): { url: string; secret: string } | null {
  if (!memoryAt.enabled || /^(false|off|0|no)$/iu.test(env["MEMORY_SAME_POSTS"]?.trim() ?? "")) return null;
  if (!memoryAt.url.endsWith(INGRESS_PATH)) return null;
  return { url: `${memoryAt.url.slice(0, -INGRESS_PATH.length)}/at/webhook/same-posts`, secret: memoryAt.secret };
}

/** The pair an alias stands for: a live Bluesky post made for a post of the Pod's. */
export function pairOfAlias(alias: AtAliasRecord): PostPair | null {
  if (alias.deletedAt || alias.collection !== POSTS) return null;
  const id = httpId(alias.canonicalRefId);
  return id ? { first: id.endsWith(TEASER) ? id.slice(0, -TEASER.length) : id, second: alias.atUri } : null;
}

export class SamePostsToMemory {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private failing = false;

  constructor(private readonly deps: {
    redis: RedisLike;
    url: string;
    secret: string;
    logger: Logger;
    fetch?: typeof fetch;
    /** How long to gather pairs before sending, and to wait after a failure. */
    delayMs?: number;
    retryMs?: number;
    key?: string;
  }) {}

  private get key(): string {
    return this.deps.key ?? "memory:same-posts";
  }

  /** Never throws: a post must not fail because Memory can't be told about it. */
  readonly alias = async (alias: AtAliasRecord): Promise<void> => this.add(pairOfAlias(alias));

  readonly link = async (link: PostLink): Promise<void> => this.add({ first: link.atUri, second: link.activityPubObjectId });

  private async add(pair: PostPair | null): Promise<void> {
    if (!pair || pair.first.length > MAX_URI || pair.second.length > MAX_URI) return;
    try {
      await this.deps.redis.sadd(this.key, `${pair.first}\n${pair.second}`);
      if (!this.failing) this.schedule(this.deps.delayMs ?? 1_000);
    } catch (error) {
      this.deps.logger.warn("A post's address on the other network was not noted for Memory", { error: message(error) });
    }
  }

  /** Sends what was left waiting and, once, the pairs from before this existed. */
  async start(aliases: Pick<AtAliasStore, "listActive">, links: Pick<PostLinkStore, "byAtUri"> | null): Promise<void> {
    this.schedule(0);
    const done = `${this.key}:backfilled`;
    if (await this.deps.redis.get(done)) return;
    let pairs = 0;
    for (const alias of await aliases.listActive()) {
      if (this.stopped) return;
      if (alias.collection !== POSTS) continue;
      const written = httpId(alias.canonicalRefId) ? null : await links?.byAtUri(alias.atUri);
      const pair = written ? { first: written.atUri, second: written.activityPubObjectId } : pairOfAlias(alias);
      if (!pair) continue;
      await this.add(pair);
      pairs += 1;
    }
    await this.deps.redis.set(done, "1");
    this.deps.logger.info("Memory is told which earlier posts are one post on both networks", { pairs });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
  }

  private schedule(ms: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      // A pair added while a send runs is picked up by that send, or by the next.
      this.running = (this.running ?? Promise.resolve()).then(() => this.flush());
    }, ms);
    this.timer.unref();
  }

  /** Sends everything that waits. Public for tests. */
  async flush(): Promise<void> {
    try {
      while (!this.stopped) {
        const waiting = await this.deps.redis.srandmember(this.key, BATCH);
        if (waiting.length === 0) break;
        const refused = await this.send(waiting.map((entry) => {
          const [first = "", second = ""] = entry.split("\n");
          return { first, second };
        }));
        if (refused) this.deps.logger.warn("Memory refused pairs of posts; they are left out", { status: refused, pairs: waiting.length });
        await this.deps.redis.srem(this.key, ...waiting);
      }
      this.failing = false;
    } catch (error) {
      if (!this.failing) this.deps.logger.warn("Memory was not told which posts are one post; trying again", { error: message(error) });
      this.failing = true;
      this.schedule(this.deps.retryMs ?? 60_000);
    }
  }

  /** The status when Memory refused the pairs for good; throws when they should be sent again. */
  private async send(pairs: PostPair[]): Promise<number | null> {
    const response = await (this.deps.fetch ?? fetch)(this.deps.url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Bridge-Secret": this.deps.secret },
      body: JSON.stringify({ pairs }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return null;
    if (PERMANENT.has(response.status)) return response.status;
    throw new Error(`HTTP ${response.status}`);
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
