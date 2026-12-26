/**
 * Where to find recent ATProto posts with a hashtag: the addresses of the newest
 * few the relays sent, so a tag that trends can be opened to real posts without
 * asking an outside search service (TagPosts reads them when needed).
 *
 * Addresses only, no content. Bounded: a tag's addresses are written once
 * MIN_POSTS different authors used it while it was held in memory, at most
 * PER_TAG a tag, for at most MAX_TAGS tags in six hours, and are gone TTL_SECONDS
 * after its last post. A post deleted since is simply not there when it is read.
 */
import { hashtagsInBlocks, isBridgedCopy } from "./RelayTagCounts.js";

const PER_TAG = 12;
const MIN_POSTS = 5;
const MAX_TAGS = 2000;
/** Tags held in memory; those unused the longest go first. */
const MAX_HELD = 20_000;
const WINDOW_MS = 6 * 60 * 60 * 1000;
const TTL_SECONDS = 12 * 60 * 60;
const FLUSH_MS = 30_000;
const POST_PATH = /^app\.bsky\.feed\.post\/[a-zA-Z0-9._:~-]{1,512}$/u;

export interface RelayTagPostsRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
}

/** Adds addresses under the time they were seen, and keeps the newest. KEYS: the tag. ARGV: how many, seconds, then time and address in turn. */
const KEEP = `
for i = 3, #ARGV, 2 do redis.call('ZADD', KEYS[1], ARGV[i], ARGV[i + 1]) end
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -(tonumber(ARGV[1]) + 1))
redis.call('EXPIRE', KEYS[1], ARGV[2])
return 1
`;

/** The addresses of the posts a commit creates. */
function createdPosts(did: string, ops: unknown): string[] {
  return (Array.isArray(ops) ? ops : []).flatMap((op) => {
    const { action, path } = (op ?? {}) as { action?: unknown; path?: unknown };
    return action === "create" && typeof path === "string" && POST_PATH.test(path) ? [`at://${did}/${path}`] : [];
  });
}

interface Held { posts: Map<string, { uri: string; at: number }>; changed: boolean }

export class RelayTagPosts {
  private readonly held = new Map<string, Held>();
  private window = -1;
  private written = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly redis: RelayTagPostsRedis, private readonly options: {
    /** What posts are kept by instead of their hashtags (the pages they link to), and the name it has in Valkey. */
    by?: { prefix: string; minPosts: number; maxKeys: number; keysOf(blocks: Uint8Array): string[] };
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Remembers a new post under its hashtags. Memory only; never throws. */
  observe(did: string, blocks: unknown, ops: unknown): void {
    if (!(blocks instanceof Uint8Array)) return;
    const posts = createdPosts(did, ops);
    // With several posts in one commit it isn't known which has the tag. Bridgy's copies are found on the fediverse.
    if (posts.length !== 1) return;
    const tags = (this.options.by?.keysOf ?? hashtagsInBlocks)(blocks);
    if (!tags.length || isBridgedCopy(blocks)) return;
    const at = (this.options.now ?? Date.now)();
    for (const tag of tags) {
      const held = this.held.get(tag) ?? { posts: new Map(), changed: false };
      // Moved to the end: the tags unused the longest are dropped first. One post an author, the newest.
      this.held.delete(tag);
      this.held.set(tag, held);
      held.posts.delete(did);
      held.posts.set(did, { uri: posts[0]!, at });
      if (held.posts.size > PER_TAG) held.posts.delete(held.posts.keys().next().value!);
      held.changed = true;
    }
    while (this.held.size > MAX_HELD) this.held.delete(this.held.keys().next().value!);
  }

  /** Writes the tags used since the last flush. A failed write is dropped. */
  async flush(): Promise<void> {
    const window = Math.floor((this.options.now ?? Date.now)() / WINDOW_MS);
    if (window !== this.window) {
      this.window = window;
      this.written = new Set();
    }
    const ready = [...this.held].filter(([tag, held]) => held.changed && held.posts.size >= (this.options.by?.minPosts ?? MIN_POSTS)
      && (this.written.has(tag) || (this.written.size < (this.options.by?.maxKeys ?? MAX_TAGS) && Boolean(this.written.add(tag)))));
    try {
      for (let start = 0; start < ready.length; start += 100) {
        await Promise.all(ready.slice(start, start + 100).map(([tag, held]) => {
          held.changed = false;
          const entries = [...held.posts.values()].flatMap(({ uri, at }) => [at, uri]);
          return this.redis.eval(KEEP, 1, this.key(tag), PER_TAG, TTL_SECONDS, ...entries);
        }));
      }
    } catch (error) {
      this.options.logger?.warn("relay hashtag posts: write failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Addresses of the newest posts with a hashtag (lower case, without #). */
  newest(tag: string, limit: number): Promise<string[]> {
    return this.redis.zrevrange(this.key(tag), 0, limit - 1);
  }

  private key(tag: string): string {
    return `${this.options.by?.prefix ?? "discovery:relay-tag-posts:v1"}:${tag}`;
  }
}
