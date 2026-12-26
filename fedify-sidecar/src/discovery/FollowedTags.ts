/**
 * Every hashtag that someone on this provider follows, kept in Valkey.
 *
 * The Pod provider sends a person's whole followed-tag list whenever it changes
 * (PUT /internal/followed-tags). The sidecar only needs to know which tags have
 * at least one follower, so it keeps each follower as a hash of their WebID,
 * never the WebID itself: who follows what stays on their Pod.
 *
 * The tag set drives two things:
 *  - ActivityPub: a fedi.buzz tag relay is followed for each tag (relayUrlsForTags),
 *    so posts with that tag from across the fediverse reach us.
 *  - ATProto: posts from the relays we already read are matched against the set.
 */
import { createHash } from "node:crypto";
import { extractAtprotoTagsFromFacets, extractAtprotoTagsFromRecordTags } from "../utils/hashtags.js";

export const MAX_TAGS_PER_FOLLOWER = 2000;
/** fedi.buzz asks not to follow thousands of tags; the most followed come first. */
export const DEFAULT_MAX_TAG_RELAYS = 500;
/**
 * Letters, digits and _, with the marks many scripts write vowels with (Hindi, Thai) and, inside the tag, the dots and
 * joiner that Mastodon and the Pod allow. Up to 100 characters.
 */
export const TAG_PATTERN = /^[\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_\u00B7\u30FB\u200C]{0,98}[\p{L}\p{M}\p{N}_])?$/u;
const FOLLOWER_PATTERN = /^[a-f0-9]{64}$/;

const COUNTS_KEY = "followed-tags:v1:counts";
const followerKey = (follower: string) => `followed-tags:v1:follower:${follower}`;

export interface FollowedTagsRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
  zrevrangebyscore(key: string, max: string | number, min: string | number, ...args: (string | number)[]): Promise<string[]>;
}

/**
 * Replaces a follower's tag set and moves each tag's count by the difference,
 * in one step, so two updates for the same person can't count a tag twice.
 * KEYS[1] follower set, KEYS[2] counts; ARGV the new tags.
 */
const SET_FOLLOWER_TAGS = `
local old = redis.call('SMEMBERS', KEYS[1])
local wanted = {}
for _, tag in ipairs(ARGV) do wanted[tag] = true end
local had = {}
for _, tag in ipairs(old) do
  had[tag] = true
  if not wanted[tag] then redis.call('ZINCRBY', KEYS[2], -1, tag) end
end
for _, tag in ipairs(ARGV) do
  if not had[tag] then redis.call('ZINCRBY', KEYS[2], 1, tag) end
end
redis.call('DEL', KEYS[1])
if #ARGV > 0 then redis.call('SADD', KEYS[1], unpack(ARGV)) end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', 0)
return #ARGV
`;

/** A hashtag as the set keeps it: lower case, no #. Exported for tests. */
export function normalizeFollowedTag(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const tag = value.trim().replace(/^#+/u, "").normalize("NFKC").toLowerCase();
  return TAG_PATTERN.test(tag) ? tag : null;
}

/** The follower id the sidecar keeps for a WebID: its SHA-256, so the WebID itself is not stored. */
export function followerIdFor(webId: string): string {
  return createHash("sha256").update(webId.trim()).digest("hex");
}

/** fedi.buzz's relay actor for a tag. */
export function fediBuzzTagRelay(tag: string, base = "https://relay.fedi.buzz"): string {
  return `${base.replace(/\/+$/u, "")}/tag/${encodeURIComponent(tag)}`;
}

export class FollowedTags {
  private cache: { at: number; limit: number; tags: string[] } | null = null;

  constructor(private readonly redis: FollowedTagsRedis, private readonly options: { cacheMs?: number; now?: () => number } = {}) {}

  /**
   * Replaces one follower's tags with these. Each tag's follower count moves by
   * the difference, so sending the same list twice changes nothing.
   */
  async setFollowerTags(follower: string, tags: readonly unknown[]): Promise<{ tags: number }> {
    if (!FOLLOWER_PATTERN.test(follower)) throw new Error("follower must be a SHA-256 hex digest");
    const wanted = new Set<string>();
    for (const value of tags.slice(0, MAX_TAGS_PER_FOLLOWER)) {
      const tag = normalizeFollowedTag(value);
      if (tag) wanted.add(tag);
    }
    // unpack() is limited to a few thousand values; MAX_TAGS_PER_FOLLOWER stays well under it.
    await this.redis.eval(SET_FOLLOWER_TAGS, 2, followerKey(follower), COUNTS_KEY, ...wanted);
    this.cache = null;
    return { tags: wanted.size };
  }

  /** Tags with at least one follower, most followed first. */
  async tags(limit = DEFAULT_MAX_TAG_RELAYS): Promise<string[]> {
    if (!(limit > 0)) return [];
    const now = (this.options.now ?? Date.now)();
    // A cached read serves only a limit no larger than the one it was read with; a bigger ask reads again.
    if (this.cache && now - this.cache.at < (this.options.cacheMs ?? 30_000) && this.cache.limit >= limit) {
      return this.cache.tags.slice(0, limit);
    }
    const tags = await this.redis.zrevrangebyscore(COUNTS_KEY, "+inf", 1, "LIMIT", 0, limit);
    this.cache = { at: now, limit, tags };
    return tags;
  }
}

/**
 * An in-memory copy of the followed tags, refreshed every 30 seconds, for the
 * ATProto relay intake, which checks every new post and can't wait on Valkey.
 */
export class FollowedTagSnapshot {
  private current: ReadonlySet<string> = new Set();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly source: Pick<FollowedTags, "tags">,
    private readonly options: { limit?: number; refreshMs?: number; logger?: { warn(message: string, meta?: Record<string, unknown>): void } } = {},
  ) {}

  get tags(): ReadonlySet<string> {
    return this.current;
  }

  async refresh(): Promise<void> {
    try {
      this.current = new Set(await this.source.tags(this.options.limit ?? MAX_TAGS_PER_FOLLOWER));
    } catch (error) {
      this.options.logger?.warn("followed tags: refresh failed; keeping the last list", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.options.refreshMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

const HASH = 0x23;
const MAX_SCAN_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: false });

function isTagByte(byte: number): boolean {
  return (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === 0x5f || byte >= 0x80;
}

/**
 * Whether raw commit blocks may hold a post with one of these hashtags: any
 * "#word" in the bytes whose word, lower-cased, is in the set. A cheap first
 * look before anything is decoded or verified; the verified record is checked
 * exactly afterwards (recordHasFollowedTag), so a false yes only costs a check.
 */
export function blocksMayHaveFollowedTag(blocks: Uint8Array | null | undefined, tags: ReadonlySet<string>): boolean {
  if (!blocks || tags.size === 0) return false;
  const end = Math.min(blocks.length, MAX_SCAN_BYTES);
  for (let i = 0; i < end; i++) {
    if (blocks[i] !== HASH) continue;
    let j = i + 1;
    while (j < end && j - i <= 400 && isTagByte(blocks[j]!)) j++;
    if (j === i + 1) continue;
    const word = utf8.decode(blocks.subarray(i + 1, j)).normalize("NFKC").toLowerCase();
    if (tags.has(word)) return true;
    // A word may run into the next CBOR field (a header byte can be a letter); try its prefixes too.
    // Tags are at most 100 characters, so longer prefixes can't match.
    for (let k = Math.min(word.length - 1, 100); k > 0; k--) if (tags.has(word.slice(0, k))) return true;
    i = j - 1;
  }
  return recordTagsMayMatch(blocks, end, tags);
}

// The CBOR text key "tags" (a post's record-level tags, written without "#").
const TAGS_KEY = [0x64, 0x74, 0x61, 0x67, 0x73];

/**
 * Record-level tags carry no "#", so the scan above misses them. Where the bytes
 * hold the key "tags" followed by a short array of text strings, each string is
 * checked like a hashtag. The lexicon allows at most 8 tags; anything longer or
 * not shaped like that is skipped (the exact check after verification decides).
 */
function recordTagsMayMatch(blocks: Uint8Array, end: number, tags: ReadonlySet<string>): boolean {
  outer: for (let i = 0; i + TAGS_KEY.length < end; i++) {
    for (let k = 0; k < TAGS_KEY.length; k++) if (blocks[i + k] !== TAGS_KEY[k]) continue outer;
    let p = i + TAGS_KEY.length;
    const header = blocks[p]!;
    if (header < 0x81 || header > 0x88) continue;
    p++;
    for (let n = header - 0x80; n > 0 && p < end; n--) {
      const t = blocks[p]!;
      let len: number;
      if (t >= 0x60 && t <= 0x77) { len = t - 0x60; p += 1; }
      else if (t === 0x78 && p + 1 < end) { len = blocks[p + 1]!; p += 2; }
      else if (t === 0x79 && p + 2 < end) { len = (blocks[p + 1]! << 8) | blocks[p + 2]!; p += 3; }
      else break;
      if (len > 640 || p + len > end) break;
      const word = utf8.decode(blocks.subarray(p, p + len)).replace(/^#/u, "").normalize("NFKC").toLowerCase();
      if (tags.has(word)) return true;
      p += len;
    }
  }
  return false;
}

/** Whether a verified app.bsky.feed.post record is tagged (facets or tags) with one of these hashtags. */
export function recordHasFollowedTag(record: Record<string, unknown> | null | undefined, tags: ReadonlySet<string>): boolean {
  return followedTagsOf(record, tags).length > 0;
}

/** Those of these hashtags a verified post record is tagged with, without repeats. */
export function followedTagsOf(record: Record<string, unknown> | null | undefined, tags: ReadonlySet<string>): string[] {
  if (!record || tags.size === 0) return [];
  const own = [...extractAtprotoTagsFromFacets(record["facets"]), ...extractAtprotoTagsFromRecordTags(record["tags"])];
  return [...new Set(own.map((tag) => tag.toLowerCase()))].filter((tag) => tags.has(tag));
}
