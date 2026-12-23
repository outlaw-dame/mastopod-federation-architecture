/**
 * How many different people use each hashtag on ATProto, counted from every
 * relay we read.
 *
 * Only posts somebody here has a use for are verified and stored, so the post
 * index can't say what the whole network talks about. The relay stream can:
 * each new post is looked at once, in memory, for its hashtags, and only the
 * number of different authors per tag is kept, as a HyperLogLog. No post and
 * no list of authors is stored, and the same post from several relays, or many
 * posts by one author, count one person.
 *
 * Bounded: a tag reaches Valkey once MIN_PEOPLE people used it in a six-hour
 * window, at most MAX_TAGS tags a window; the HyperLogLogs last a day and a
 * half, and the plain counts, which give each tag its usual level, eight days.
 *
 * The commits are not verified here (the relays check signatures); a count is
 * only ever used to rank trends.
 */
import { normalizeHashtag } from "../utils/hashtags.js";

const WINDOW_MS = 6 * 60 * 60 * 1000;
/** The window under way and the four before it: the last 24 to 30 hours. */
const RECENT_WINDOWS = 5;
const BASELINE_WINDOWS = 28;
const WINDOWS_PER_DAY = 4;
const HLL_TTL_SECONDS = 36 * 60 * 60;
const COUNTS_TTL_SECONDS = 9 * 24 * 60 * 60;
const MIN_PEOPLE = 5;
const MAX_TAGS = 2000;
/** Tags held in memory below MIN_PEOPLE; the oldest go first. */
const MAX_WAITING = 50_000;
const MAX_TAGS_PER_POST = 10;
const MAX_SCAN_BYTES = 256 * 1024;
const FLUSH_MS = 10_000;

const countsKey = (window: number) => `discovery:relay-tags:v1:counts:${window}`;
const peopleKey = (window: number, tag: string) => `discovery:relay-tags:v1:people:${window}:${tag}`;

export interface RelayTagCountsRedis {
  pfadd(key: string, ...members: string[]): Promise<number>;
  pfcount(...keys: string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  zadd(key: string, ...args: (string | number)[]): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number, withScores: "WITHSCORES"): Promise<string[]>;
}

export interface RelayTagCount {
  tag: string;
  /** Different people in the last day. */
  people: number;
  /** Different people on a usual day of the week before; null while there is less than a day to compare with. */
  usual: number | null;
}

// CBOR text keys: "tag" (a hashtag facet's value) and "tags" (a post's record-level tags).
const TAG_KEY = Buffer.from([0x63, 0x74, 0x61, 0x67]);
const TAGS_KEY = Buffer.from([0x64, 0x74, 0x61, 0x67, 0x73]);

function textAt(bytes: Buffer, at: number): { value: string; end: number } | null {
  const header = bytes[at];
  if (header === undefined) return null;
  let start = at + 1;
  let length: number;
  if (header >= 0x60 && header <= 0x77) length = header - 0x60;
  else if (header === 0x78 && at + 1 < bytes.length) { length = bytes[at + 1]!; start = at + 2; }
  else if (header === 0x79 && at + 2 < bytes.length) { length = bytes.readUInt16BE(at + 1); start = at + 3; }
  else return null;
  if (length > 640 || start + length > bytes.length) return null;
  return { value: bytes.toString("utf8", start, start + length), end: start + length };
}

/** The hashtags in raw commit blocks, lower case without "#", read without decoding the blocks. Exported for tests. */
export function hashtagsInBlocks(blocks: Uint8Array): string[] {
  const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES));
  const found = new Set<string>();
  const add = (value: string) => {
    const tag = normalizeHashtag(value, { allowMissingHash: true });
    if (tag && [...tag].length <= 64) found.add(tag);
  };
  for (let i = bytes.indexOf(TAG_KEY); i >= 0 && found.size < MAX_TAGS_PER_POST; i = bytes.indexOf(TAG_KEY, i + TAG_KEY.length)) {
    const text = textAt(bytes, i + TAG_KEY.length);
    if (text) add(text.value);
  }
  for (let i = bytes.indexOf(TAGS_KEY); i >= 0 && found.size < MAX_TAGS_PER_POST; i = bytes.indexOf(TAGS_KEY, i + TAGS_KEY.length)) {
    const header = bytes[i + TAGS_KEY.length] ?? 0;
    // The lexicon allows at most 8 tags.
    if (header < 0x81 || header > 0x88) continue;
    let at = i + TAGS_KEY.length + 1;
    for (let n = header - 0x80; n > 0; n--) {
      const text = textAt(bytes, at);
      if (!text) break;
      add(text.value);
      at = text.end;
    }
  }
  return [...found].slice(0, MAX_TAGS_PER_POST);
}

export class RelayTagCounts {
  private window = -1;
  private waiting = new Map<string, Set<string>>();
  private counted = new Set<string>();
  private pending = new Map<string, Set<string>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(private readonly redis: RelayTagCountsRedis, private readonly options: {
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

  /** Counts a new post's hashtags for its author. Memory only; never throws. */
  observe(did: string, blocks: unknown): void {
    if (!(blocks instanceof Uint8Array)) return;
    const window = Math.floor(this.now() / WINDOW_MS);
    if (window !== this.window) {
      // What the last window still had to write goes out under its own key.
      if (this.window >= 0) void this.flush();
      this.window = window;
      this.waiting = new Map();
      this.counted = new Set();
      this.pending = new Map();
    }
    for (const tag of hashtagsInBlocks(blocks)) {
      if (this.counted.has(tag)) {
        const people = this.pending.get(tag);
        if (people) people.add(did);
        else this.pending.set(tag, new Set([did]));
        continue;
      }
      const people = this.waiting.get(tag);
      if (!people) {
        if (this.waiting.size >= MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value!);
        this.waiting.set(tag, new Set([did]));
        continue;
      }
      people.add(did);
      if (people.size >= MIN_PEOPLE && this.counted.size < MAX_TAGS) {
        this.waiting.delete(tag);
        this.counted.add(tag);
        this.pending.set(tag, people);
      } else if (people.size > MIN_PEOPLE) {
        // No room for more tags this window: don't let the set grow.
        people.delete(did);
      }
    }
  }

  /** Writes what was counted since the last flush. A failed write is dropped: these are estimates. */
  async flush(): Promise<void> {
    const window = this.window;
    const batch = this.pending;
    this.pending = new Map();
    const before = this.flushing;
    const run = (async () => {
      await before;
      try {
        const scores: (string | number)[] = [];
        const entries = [...batch];
        for (let start = 0; start < entries.length; start += 100) {
          await Promise.all(entries.slice(start, start + 100).map(async ([tag, people]) => {
            const key = peopleKey(window, tag);
            await this.redis.pfadd(key, ...people);
            const [count] = await Promise.all([this.redis.pfcount(key), this.redis.expire(key, HLL_TTL_SECONDS)]);
            scores.push(count, tag);
          }));
        }
        if (scores.length) {
          await this.redis.zadd(countsKey(window), ...scores);
          await this.redis.expire(countsKey(window), COUNTS_TTL_SECONDS);
        }
      } catch (error) {
        this.options.logger?.warn("relay hashtag counts: write failed", { error: error instanceof Error ? error.message : String(error) });
      }
    })();
    this.flushing = run;
    await run;
    if (this.flushing === run) this.flushing = null;
  }

  /** The tags most people used in the last day, with their usual level. Empty before any relay is read. */
  async top(limit: number): Promise<RelayTagCount[]> {
    const current = Math.floor(this.now() / WINDOW_MS);
    const read = async (window: number) => {
      const flat = await this.redis.zrevrange(countsKey(window), 0, MAX_TAGS - 1, "WITHSCORES");
      const counts = new Map<string, number>();
      for (let i = 0; i + 1 < flat.length; i += 2) counts.set(flat[i]!, Number(flat[i + 1]) || 0);
      return counts;
    };
    const recentWindows = Array.from({ length: RECENT_WINDOWS }, (_, i) => current - i);
    const recent = await Promise.all(recentWindows.map(read));
    const sums = new Map<string, number>();
    for (const counts of recent) for (const [tag, people] of counts) sums.set(tag, (sums.get(tag) ?? 0) + people);
    if (!sums.size) return [];
    const earlier = (await Promise.all(Array.from({ length: BASELINE_WINDOWS }, (_, i) => read(current - RECENT_WINDOWS - i))))
      .filter((counts) => counts.size > 0);
    const usualOf = (tag: string) => earlier.length < WINDOWS_PER_DAY
      ? null
      // Per window, times the windows the recent count covers, so the two compare like with like.
      : (earlier.reduce((sum, counts) => sum + (counts.get(tag) ?? 0), 0) / earlier.length) * RECENT_WINDOWS;
    // Chosen by how far a tag is above its usual level as well as by size, so a small tag that jumps is not cut off.
    const chosen = [...sums]
      .map(([tag, sum]) => ({ tag, sum, usual: usualOf(tag) }))
      .sort((a, b) => (b.sum - (b.usual ?? 0)) / Math.sqrt((b.usual ?? 0) + 1) - (a.sum - (a.usual ?? 0)) / Math.sqrt((a.usual ?? 0) + 1))
      .slice(0, limit);
    return Promise.all(chosen.map(async ({ tag, sum, usual }) => {
      const people = await this.redis.pfcount(...recentWindows.map((window) => peopleKey(window, tag)));
      // Someone who posts in several windows is one person in the day; the usual level is brought to the same terms.
      return { tag, people, usual: usual === null ? null : usual * (sum > 0 ? Math.min(1, people / sum) : 1) };
    }));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
