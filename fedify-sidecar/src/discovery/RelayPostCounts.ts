/**
 * Which ATProto posts are popular now, counted from the likes, reposts, replies
 * and quotes in every relay we read, so no outside service decides what is popular.
 *
 * Each is looked at once, in memory, for the post it is about; a person counts
 * once however they reacted. This only finds candidates: how much replies may
 * add to a post's place is up to PopularPosts. Only the number of different people per post is kept (PeopleCounts). Nothing
 * about who reacted to what is stored in readable form.
 *
 * A post is counted once MIN_PEOPLE people reached it within the few minutes
 * its place in memory lasts, so what gets through is what is spreading.
 * AT_INGRESS_POST_COUNTS=false turns it off.
 */
import { PeopleCounts, type PeopleCountsRedis } from "./PeopleCounts.js";
import { textAt } from "./RelayTagCounts.js";

const WINDOW_MS = 2 * 60 * 60 * 1000;
/** The window under way and the eleven before it: the last 22 to 24 hours. */
const RECENT_WINDOWS = 12;
const MIN_PEOPLE = 25;
const MAX_POSTS = 1000;
const MAX_WAITING = 30_000;
const TTL_SECONDS = 26 * 60 * 60;
const FLUSH_MS = 30_000;
const MAX_SCAN_BYTES = 64 * 1024;
const MAX_SUBJECTS = 10;

/** A new post counts for the posts it answers or quotes; most do neither. */
const ENGAGEMENTS = ["app.bsky.feed.like/", "app.bsky.feed.repost/", "app.bsky.feed.post/"];
const POST_URI = /^at:\/\/did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.:%-]{1,253})\/app\.bsky\.feed\.post\/([a-zA-Z0-9._:~-]{1,512})$/u;
// CBOR text key "uri".
const URI_KEY = Buffer.from([0x63, 0x75, 0x72, 0x69]);
const TID = /^[2-7a-j][2-7a-z]{12}$/u;
const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

export interface PopularRelayPost {
  uri: string;
  /** Different people who liked, reposted, answered or quoted it in the last day. */
  people: number;
}

/** The posts liked, reposted, answered (with the start of the thread) or quoted in raw commit blocks, read without decoding them. Exported for tests. */
export function subjectsInBlocks(blocks: Uint8Array): string[] {
  const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES));
  const found = new Set<string>();
  for (let i = bytes.indexOf(URI_KEY); i >= 0 && found.size < MAX_SUBJECTS; i = bytes.indexOf(URI_KEY, i + URI_KEY.length)) {
    const text = textAt(bytes, i + URI_KEY.length);
    if (text && POST_URI.test(text.value)) found.add(text.value);
  }
  return [...found];
}

/** When a post was written, from its record key; null for a key that is not a timestamp. Exported for tests. */
export function writtenAt(uri: string): number | null {
  const rkey = uri.slice(uri.lastIndexOf("/") + 1);
  if (!TID.test(rkey)) return null;
  let value = 0n;
  for (const char of rkey) value = (value << 5n) | BigInt(TID_ALPHABET.indexOf(char));
  return Number((value >> 10n) / 1000n);
}

export function hasEngagementCreateOp(ops: unknown): boolean {
  return Array.isArray(ops) && ops.some((op) => {
    const { action, path } = (op ?? {}) as { action?: unknown; path?: unknown };
    return action === "create" && typeof path === "string" && ENGAGEMENTS.some((collection) => path.startsWith(collection));
  });
}

export class RelayPostCounts {
  private readonly counts: PeopleCounts;

  constructor(redis: PeopleCountsRedis, private readonly options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {
    this.counts = new PeopleCounts(redis, {
      prefix: "discovery:relay-posts:v1",
      windowMs: WINDOW_MS,
      minPeople: MIN_PEOPLE,
      maxKeys: MAX_POSTS,
      maxWaiting: MAX_WAITING,
      peopleTtlSeconds: TTL_SECONDS,
      countsTtlSeconds: TTL_SECONDS,
      flushMs: FLUSH_MS,
      label: "relay post counts",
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

  /** Counts who reacted to what in one commit. Memory only; never throws. */
  observe(did: string, blocks: unknown): void {
    if (!(blocks instanceof Uint8Array)) return;
    for (const uri of subjectsInBlocks(blocks)) {
      // Liking your own post doesn't make it popular.
      if (!uri.startsWith(`at://${did}/`)) this.counts.add(uri, did);
    }
  }

  /** Posts written since a time, the most people first. Empty before any relay is read. */
  async top(limit: number, since: number): Promise<PopularRelayPost[]> {
    const current = this.counts.window();
    const windows = Array.from({ length: RECENT_WINDOWS }, (_, i) => current - i);
    const seen = new Map<string, { sum: number; windows: number[] }>();
    for (const [index, counts] of (await Promise.all(windows.map((window) => this.counts.read(window)))).entries()) {
      for (const [uri, people] of counts) {
        const at = writtenAt(uri);
        if (at === null || at < since || at > (this.options.now ?? Date.now)() + 5 * 60_000) continue;
        const entry = seen.get(uri) ?? { sum: 0, windows: [] };
        entry.sum += people;
        entry.windows.push(windows[index]!);
        seen.set(uri, entry);
      }
    }
    const chosen = [...seen].sort((a, b) => b[1].sum - a[1].sum).slice(0, limit);
    return Promise.all(chosen.map(async ([uri, entry]) => ({ uri, people: await this.counts.people(uri, entry.windows) })));
  }
}
