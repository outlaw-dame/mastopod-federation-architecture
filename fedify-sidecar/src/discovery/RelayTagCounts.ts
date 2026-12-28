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
 * The languages those posts declare are counted the same way per tag, so a
 * reader can be shown trends in their own first.
 *
 * The commits are not verified here (the relays check signatures); a count is
 * only ever used to rank trends.
 */
import { normalizeHashtag } from "../utils/hashtags.js";
import { languageCodes, mainLanguages } from "./Languages.js";
import { PeopleCounts, type PeopleCountsRedis } from "./PeopleCounts.js";

const WINDOW_MS = 6 * 60 * 60 * 1000;
/** The window under way and the four before it: the last 24 to 30 hours. */
const RECENT_WINDOWS = 5;
const BASELINE_WINDOWS = 28;
const WINDOWS_PER_DAY = 4;
const HLL_TTL_SECONDS = 36 * 60 * 60;
const COUNTS_TTL_SECONDS = 9 * 24 * 60 * 60;
const MIN_PEOPLE = 5;
/** Up to this many people a day can use a tag without any window counting it, so a usual level below it says only "few". */
export const UNCOUNTED_PEOPLE = (MIN_PEOPLE - 1) * WINDOWS_PER_DAY;
const MAX_TAGS = 2000;
/** Tags held in memory below MIN_PEOPLE; the oldest go first. */
const MAX_WAITING = 50_000;
const MAX_TAGS_PER_POST = 10;
const MAX_LANGS_PER_POST = 3;
const MAX_SCAN_BYTES = 256 * 1024;
const FLUSH_MS = 10_000;
const LANGS_FLUSH_MS = 60_000;

export type RelayTagCountsRedis = PeopleCountsRedis;

export interface RelayTagCount {
  tag: string;
  /** Different people in the last day. */
  people: number;
  /** Different people on a usual day of the week before; null while there is less than a day to compare with. */
  usual: number | null;
  /** The languages most of them post it in; empty when not known. */
  langs?: string[];
}

// CBOR text keys: "tag" (a hashtag facet's value) and "tags" (a post's record-level tags).
const TAG_KEY = Buffer.from([0x63, 0x74, 0x61, 0x67]);
const TAGS_KEY = Buffer.from([0x64, 0x74, 0x61, 0x67, 0x73]);
/** "langs": the languages the author declared. */
const LANGS_KEY = Buffer.from([0x65, 0x6c, 0x61, 0x6e, 0x67, 0x73]);

/** The field Bridgy writes into the ATProto records it makes from fediverse posts. */
const BRIDGED_KEY = Buffer.from("bridgyOriginalUrl");

/** Whether raw commit blocks hold a post Bridgy copied from the fediverse. */
export function isBridgedCopy(blocks: Uint8Array): boolean {
  return Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES)).includes(BRIDGED_KEY);
}

export function textAt(bytes: Buffer, at: number): { value: string; end: number } | null {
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

/** The texts of the arrays under a key. The lexicon allows at most 8 tags and 3 languages. */
function* textsIn(bytes: Buffer, key: Buffer): Generator<string> {
  for (let i = bytes.indexOf(key); i >= 0; i = bytes.indexOf(key, i + key.length)) {
    const header = bytes[i + key.length] ?? 0;
    if (header < 0x81 || header > 0x88) continue;
    let at = i + key.length + 1;
    for (let n = header - 0x80; n > 0; n--) {
      const text = textAt(bytes, at);
      if (!text) break;
      yield text.value;
      at = text.end;
    }
  }
}

/** The languages declared in raw commit blocks. Exported for tests. */
export function languagesInBlocks(blocks: Uint8Array): string[] {
  const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES));
  const found: string[] = [];
  for (const value of textsIn(bytes, LANGS_KEY)) if (found.push(value) >= MAX_LANGS_PER_POST) break;
  return languageCodes(found);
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
  for (const value of textsIn(bytes, TAGS_KEY)) {
    if (found.size >= MAX_TAGS_PER_POST) break;
    add(value);
  }
  return [...found].slice(0, MAX_TAGS_PER_POST);
}

export class RelayTagCounts {
  private readonly counts: PeopleCounts;
  /** People per language and tag ("en eclipse"). */
  private readonly langCounts: PeopleCounts;
  private readonly now: () => number;

  constructor(redis: RelayTagCountsRedis, options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {
    this.now = options.now ?? Date.now;
    const settings = { windowMs: WINDOW_MS, minPeople: MIN_PEOPLE, maxKeys: MAX_TAGS, maxWaiting: MAX_WAITING, peopleTtlSeconds: HLL_TTL_SECONDS };
    this.counts = new PeopleCounts(redis, {
      ...settings,
      prefix: "discovery:relay-tags:v1",
      countsTtlSeconds: COUNTS_TTL_SECONDS,
      flushMs: FLUSH_MS,
      label: "relay hashtag counts",
    }, options);
    this.langCounts = new PeopleCounts(redis, {
      ...settings,
      prefix: "discovery:relay-tag-langs:v1",
      countsTtlSeconds: HLL_TTL_SECONDS,
      flushMs: LANGS_FLUSH_MS,
      label: "relay hashtag languages",
    }, options);
  }

  start(): void {
    this.counts.start();
    this.langCounts.start();
  }

  stop(): void {
    this.counts.stop();
    this.langCounts.stop();
  }

  async flush(): Promise<void> {
    await Promise.all([this.counts.flush(), this.langCounts.flush()]);
  }

  /** Counts a new post's hashtags for its author. Memory only; never throws. */
  observe(did: string, blocks: unknown): void {
    if (!(blocks instanceof Uint8Array)) return;
    const tags = hashtagsInBlocks(blocks);
    // Bridgy's copy of a fediverse post: its author is already counted on the fediverse.
    if (!tags.length || isBridgedCopy(blocks)) return;
    const langs = languagesInBlocks(blocks);
    for (const tag of tags) {
      this.counts.add(tag, did);
      for (const lang of langs) this.langCounts.add(`${lang} ${tag}`, did);
    }
  }

  /** The tags furthest above their usual level, and those most people used, up to `limit` of each. Empty before any relay is read. */
  async top(limit: number): Promise<RelayTagCount[]> {
    const current = this.counts.window();
    const read = (window: number) => this.counts.read(window);
    const recentWindows = Array.from({ length: RECENT_WINDOWS }, (_, i) => current - i);
    const recent = await Promise.all(recentWindows.map(read));
    const sums = new Map<string, number>();
    for (const counts of recent) for (const [tag, people] of counts) sums.set(tag, (sums.get(tag) ?? 0) + people);
    if (!sums.size) return [];
    const earlier = (await Promise.all(Array.from({ length: BASELINE_WINDOWS }, (_, i) => read(current - RECENT_WINDOWS - i))))
      .filter((counts) => counts.size > 0);
    // The window under way has only had part of its time.
    const windowsSoFar = RECENT_WINDOWS - 1 + (this.now() % WINDOW_MS) / WINDOW_MS;
    const usualOf = (tag: string) => earlier.length < WINDOWS_PER_DAY
      ? null
      // Per window, times the windows the recent count covers, so the two compare like with like.
      : (earlier.reduce((sum, counts) => sum + (counts.get(tag) ?? 0), 0) / earlier.length) * windowsSoFar;
    const all = [...sums].map(([tag, sum]) => ({ tag, sum, usual: usualOf(tag) }));
    const most = [...all].sort((a, b) => b.sum - a.sum).slice(0, limit);
    // By how far a tag is above its usual level as well as by size, so a small tag that jumps is not cut off.
    const furthest = all
      .sort((a, b) => (b.sum - (b.usual ?? 0)) / Math.sqrt((b.usual ?? 0) + 1) - (a.sum - (a.usual ?? 0)) / Math.sqrt((a.usual ?? 0) + 1))
      .slice(0, limit);
    const chosen = new Set([...furthest, ...most]);
    const langs = new Map<string, [string, number][]>();
    for (const counts of await Promise.all(recentWindows.map((window) => this.langCounts.read(window)))) {
      for (const [key, people] of counts) {
        const [lang, tag] = [key.slice(0, key.indexOf(" ")), key.slice(key.indexOf(" ") + 1)];
        langs.set(tag, [...(langs.get(tag) ?? []), [lang, people]]);
      }
    }
    return Promise.all([...chosen].map(async ({ tag, sum, usual }) => {
      const people = await this.counts.people(tag, recentWindows);
      // Someone who posts in several windows is one person in the day; the usual level is brought to the same terms.
      return { tag, people, usual: usual === null ? null : usual * (sum > 0 ? Math.min(1, people / sum) : 1), langs: mainLanguages(langs.get(tag) ?? []) };
    }));
  }
}
