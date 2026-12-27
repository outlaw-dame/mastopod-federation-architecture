/**
 * Which ATProto feeds people are taking to now: those who like one, counted in every relay we read, together with the
 * accounts on our own Pods that follow one, in Paper or any other app. Someone who does both counts once. It is what
 * "trending" means on the Feeds page: feeds that gain people faster than they usually do, not those liked most ever.
 *
 * Only the number of different people per feed and window is kept (PeopleCounts); nothing about who liked what is
 * stored in readable form. Runs where RelayPostCounts does; AT_INGRESS_FEED_COUNTS=false turns it off.
 */
import { PeopleCounts, type PeopleCountsRedis } from "./PeopleCounts.js";
import { textAt } from "./RelayTagCounts.js";

const WINDOW_MS = 12 * 60 * 60 * 1000;
/** The window under way and the one before it: the last 12 to 24 hours. */
const RECENT_WINDOWS = 2;
const BASELINE_WINDOWS = 14;
/** Liking a feed is rare next to liking a post, so two people already count. */
const MIN_PEOPLE = 2;
const MAX_FEEDS = 2000;
const MAX_WAITING = 20_000;
const TTL_SECONDS = 9 * 24 * 60 * 60;
const FLUSH_MS = 60_000;
const MAX_SCAN_BYTES = 64 * 1024;
const MAX_SUBJECTS = 10;

export const FEED_URI = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.:%-]{1,253}))\/app\.bsky\.feed\.generator\/([a-zA-Z0-9._:~-]{1,512})$/u;
// CBOR text key "uri".
const URI_KEY = Buffer.from([0x63, 0x75, 0x72, 0x69]);

export interface RisingFeed {
  uri: string;
  /** Different people who liked it, or followed it here, in the last day. */
  people: number;
  /** Different people on a usual day of the week before; null while there is nothing to compare with. */
  usual: number | null;
}

/** The feeds liked in raw commit blocks, read without decoding them. Exported for tests. */
export function feedsInBlocks(blocks: Uint8Array): string[] {
  const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES));
  const found = new Set<string>();
  for (let i = bytes.indexOf(URI_KEY); i >= 0 && found.size < MAX_SUBJECTS; i = bytes.indexOf(URI_KEY, i + URI_KEY.length)) {
    const text = textAt(bytes, i + URI_KEY.length);
    if (text && FEED_URI.test(text.value)) found.add(text.value);
  }
  return [...found];
}

export function hasLikeCreateOp(ops: unknown): boolean {
  return Array.isArray(ops) && ops.some((op) => {
    const { action, path } = (op ?? {}) as { action?: unknown; path?: unknown };
    return action === "create" && typeof path === "string" && path.startsWith("app.bsky.feed.like/");
  });
}

export class RelayFeedCounts {
  private readonly counts: PeopleCounts;

  constructor(redis: PeopleCountsRedis, options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {
    this.counts = new PeopleCounts(redis, {
      prefix: "discovery:relay-feeds:v1",
      windowMs: WINDOW_MS,
      minPeople: MIN_PEOPLE,
      maxKeys: MAX_FEEDS,
      maxWaiting: MAX_WAITING,
      peopleTtlSeconds: TTL_SECONDS,
      countsTtlSeconds: TTL_SECONDS,
      flushMs: FLUSH_MS,
      label: "relay feed counts",
    }, options);
  }

  start(): void {
    this.counts.start();
  }

  stop(): void {
    this.counts.stop();
  }

  flush(): Promise<void> {
    return this.counts.flush();
  }

  /** Counts who liked which feed in one commit. Memory only; never throws. */
  observe(did: string, blocks: unknown): void {
    if (!(blocks instanceof Uint8Array)) return;
    for (const uri of feedsInBlocks(blocks)) {
      // Liking your own feed doesn't make it trend.
      if (!uri.startsWith(`at://${did}/`)) this.counts.add(uri, did);
    }
  }

  /** Counts an account of ours that now follows a feed. Which feeds someone follows is private: only the number is kept. */
  followed(did: string, uri: string): void {
    if (FEED_URI.test(uri) && !uri.startsWith(`at://${did}/`)) this.counts.add(uri, did);
  }

  /** The feeds furthest above their usual level, best first. Empty before any relay is read. */
  async rising(limit: number): Promise<RisingFeed[]> {
    const current = this.counts.window();
    const recentWindows = Array.from({ length: RECENT_WINDOWS }, (_, i) => current - i);
    const recent = await Promise.all(recentWindows.map((window) => this.counts.read(window)));
    const feeds = new Set(recent.flatMap((counts) => [...counts.keys()]));
    if (!feeds.size) return [];
    const earlier = (await Promise.all(Array.from({ length: BASELINE_WINDOWS }, (_, i) => this.counts.read(current - RECENT_WINDOWS - i))))
      .filter((counts) => counts.size > 0);
    const ranked = [...feeds].map((uri) => {
      const sum = recent.reduce((total, counts) => total + (counts.get(uri) ?? 0), 0);
      const usual = earlier.length < RECENT_WINDOWS
        ? null
        : (earlier.reduce((total, counts) => total + (counts.get(uri) ?? 0), 0) / earlier.length) * RECENT_WINDOWS;
      return { uri, usual, score: (sum - (usual ?? 0)) / Math.sqrt((usual ?? 0) + 1) };
    }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
    return Promise.all(ranked.map(async ({ uri, usual }) => ({ uri, usual, people: await this.counts.people(uri, recentWindows) })));
  }
}
