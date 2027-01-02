/**
 * Which Bluesky videos the same people like, for Clips: "people who liked this video also liked that one".
 *
 * Likes are public, and every relay we read sends them. Each is looked at once, in memory. What is kept of a video's likes
 * is a sample: the KEEP smallest of its likers' ids, each scrambled with a secret key into 32 bits. Two samples say how
 * many people two videos share, and hold no list of what someone liked, no account's id, and nothing of who reads Clips.
 * From them, every NEAR_MS, one process works out which videos are liked together; that is all anyone is given. Two videos
 * count only with MIN_SHARED of the same people in both samples. All of it is gone TTL_SECONDS after a
 * video's last like.
 *
 * Bounded: at most MAX_VIDEOS videos, those that MIN_LIKES people liked while they were held in memory and those Clips asks
 * about, whose likes count from then on. The newest and most liked stay: twice the likes make up for HEAT_MS of age.
 * Runs where RelayPostCounts does; AT_INGRESS_LIKED_TOGETHER=false turns it off.
 */
import { createHmac, randomBytes } from "node:crypto";
import { subjectsInBlocks, writtenAt } from "./RelayPostCounts.js";
import { hasLikeCreateOp } from "./RelayFeedCounts.js";

const PREFIX = "discovery:liked-together:v1";
const SALT_KEY = `${PREFIX}:salt`;
const VIDEOS_KEY = `${PREFIX}:videos`;
/** Counted from a video's last like. */
const TTL_SECONDS = 24 * 60 * 60;
const MAX_AGE_MS = 4 * 24 * 60 * 60_000;
const FLUSH_MS = 60_000;
const NEAR_MS = 10 * 60_000;
export const KEEP = 256;
const MIN_LIKES = 15;
/** likedTogether counts on less than 2048. */
const MAX_VIDEOS = 2000;
const HEAT_MS = 12 * 60 * 60_000;
/** Videos seen posted that few liked yet. */
const MAX_WAITING = 60_000;
const MIN_SHARED = 5;
/** Someone in this many samples likes nearly everything, which says nothing of any two. */
const MOST_LIKED = 60;
export const MOST_NEAR = 12;
export const MAX_ASKED = 100;
const AT_ONCE = 100;
const SPACE = 2 ** 32;
const MAX_SCAN_BYTES = 64 * 1024;
const VIDEO = Buffer.from("app.bsky.embed.video");
const POST = "app.bsky.feed.post/";

export interface LikedTogetherRedis {
  get(key: string): Promise<string | null>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  set(key: string, value: string, ex: "EX", seconds: number): Promise<unknown>;
  set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
  set(key: string, value: string, nx: "NX"): Promise<unknown>;
  zadd(key: string, ...args: (string | number)[]): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  zremrangebyrank(key: string, start: number, stop: number): Promise<unknown>;
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
}

/** A video liked by the same people, and how much: 1 when by exactly the same. */
export type Near = [uri: string, closeness: number];

/** The KEEP smallest, smallest first, each once. */
const smallest = (values: Iterable<number>) => Uint32Array.from(new Set(values)).sort().slice(0, KEEP);
const write = (sample: Uint32Array) => Buffer.from(sample.buffer, sample.byteOffset, sample.byteLength).toString("base64");
function read(value: string | null | undefined): Uint32Array {
  const bytes = Buffer.from(value ?? "", "base64");
  const sample = new Uint32Array(Math.min(KEEP, Math.floor(bytes.length / 4)));
  for (let i = 0; i < sample.length; i += 1) sample[i] = bytes.readUInt32LE(i * 4);
  return sample;
}

/** How much of all likers a sample is, and how many there are. */
function sizeOf(sample: Uint32Array): { part: number; people: number } {
  if (sample.length < KEEP) return { part: 1, people: sample.length };
  const part = (sample[KEEP - 1]! + 1) / SPACE;
  return { part, people: KEEP / part };
}

/** For each video those most liked by the same people, closest first. Exported for tests. */
export function likedTogether(videos: readonly { uri: string; sample: Uint32Array }[]): Map<string, Near[]> {
  const sizes = videos.map(({ sample }) => sizeOf(sample));
  const all = new Float64Array(videos.reduce((sum, { sample }) => sum + sample.length, 0));
  let end = 0;
  videos.forEach(({ sample }, video) => { for (const person of sample) all[end++] = person * 2048 + video; });
  all.sort();
  const count = videos.length;
  const shared = new Uint16Array(count * count);
  for (let from = 0; from < all.length;) {
    const person = Math.floor(all[from]! / 2048);
    let to = from + 1;
    while (to < all.length && Math.floor(all[to]! / 2048) === person) to += 1;
    if (to - from <= MOST_LIKED) {
      for (let a = from; a < to; a += 1) for (let b = a + 1; b < to; b += 1) shared[(all[a]! % 2048) * count + (all[b]! % 2048)]! += 1;
    }
    from = to;
  }
  const near = new Map<string, Near[]>(videos.map(({ uri }) => [uri, []]));
  for (let a = 0; a < count; a += 1) {
    for (let b = a + 1; b < count; b += 1) {
      const both = shared[a * count + b]!;
      if (both < MIN_SHARED) continue;
      // Both samples are whole up to the smaller part, so that is the part of the shared people seen.
      const people = both / Math.min(sizes[a]!.part, sizes[b]!.part);
      const closeness = Math.min(1, Math.round((people / Math.sqrt(sizes[a]!.people * sizes[b]!.people)) * 1000) / 1000);
      if (closeness <= 0) continue;
      near.get(videos[a]!.uri)!.push([videos[b]!.uri, closeness]);
      near.get(videos[b]!.uri)!.push([videos[a]!.uri, closeness]);
    }
  }
  for (const [uri, others] of near) near.set(uri, others.sort((a, b) => b[1] - a[1]).slice(0, MOST_NEAR));
  return near;
}

export class LikedTogether {
  private salt: string | null = null;
  /** Videos few liked so far. */
  private readonly waiting = new Map<string, Set<number> | null>();
  /** Videos with a kept sample, and the largest id that can still get into it. */
  private kept = new Map<string, number>();
  private pending = new Map<string, Set<number>>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly redis: LikedTogetherRedis, private readonly options: {
    now?: () => number;
    logger?: { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {}

  /** Call once before observe does anything. Never throws. */
  async start(): Promise<void> {
    if (this.timers.length) return;
    this.timers = [setInterval(() => void this.flush(), FLUSH_MS), setInterval(() => void this.compare(), NEAR_MS)];
    // Also soon after a start: a server started again more often than every NEAR_MS would never get to it.
    this.timers.push(setTimeout(() => void this.compare(), 2 * FLUSH_MS));
    for (const timer of this.timers) timer.unref?.();
    await this.flush();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  /** Looks at one commit for videos posted and posts liked. Memory only; never throws. */
  observe(did: string, blocks: unknown, ops: unknown): void {
    if (!this.salt || !(blocks instanceof Uint8Array) || !Array.isArray(ops)) return;
    if (hasLikeCreateOp(ops)) {
      let person: number | null = null;
      for (const uri of subjectsInBlocks(blocks)) {
        const most = this.kept.get(uri);
        // Most likes are of posts without a video.
        if ((most === undefined && !this.waiting.has(uri)) || uri.startsWith(`at://${did}/`)) continue;
        person ??= createHmac("sha256", this.salt).update(did).digest().readUInt32LE(0);
        if (most === undefined) this.wait(uri, person);
        else if (person <= most) this.add(uri, person);
      }
      return;
    }
    const bytes = Buffer.from(blocks.buffer, blocks.byteOffset, Math.min(blocks.byteLength, MAX_SCAN_BYTES));
    if (!bytes.includes(VIDEO)) return;
    for (const op of ops) {
      const { action, path } = (op ?? {}) as { action?: unknown; path?: unknown };
      if (action === "create" && typeof path === "string" && path.startsWith(POST)) this.posted(`at://${did}/${path}`);
    }
  }

  /** Which videos the same people like, for each of these that is known. The others are counted from now on: Clips shows only videos. */
  async of(uris: readonly string[]): Promise<{ uri: string; near: Near[] }[]> {
    if (!uris.length) return [];
    const found = await this.redis.mget(...uris.map((uri) => `${PREFIX}:near:${uri}`));
    const now = this.now();
    const unknown = uris.flatMap((uri, index) => {
      const at = found[index] ? null : writtenAt(uri);
      return at === null || at > now || at < now - MAX_AGE_MS ? [] : [Math.round(at + Math.log2(MIN_LIKES) * HEAT_MS), uri];
    });
    // Not waited for, and only new ones: one that is counted already keeps its place.
    if (unknown.length) void this.redis.zadd(VIDEOS_KEY, "NX", ...unknown).catch((error: unknown) => this.warn("noting videos", error));
    return uris.flatMap((uri, index) => (found[index] ? [{ uri, near: JSON.parse(found[index]!) as Near[] }] : []));
  }

  private posted(uri: string): void {
    if (this.kept.has(uri) || this.waiting.has(uri)) return;
    if (this.waiting.size >= MAX_WAITING) this.waiting.delete(this.waiting.keys().next().value!);
    this.waiting.set(uri, null);
  }

  private wait(uri: string, person: number): void {
    const people = this.waiting.get(uri) ?? new Set<number>();
    people.add(person);
    if (people.size < MIN_LIKES) {
      this.waiting.set(uri, people);
      return;
    }
    this.waiting.delete(uri);
    this.kept.set(uri, SPACE);
    this.pending.set(uri, people);
  }

  private add(uri: string, person: number): void {
    const people = this.pending.get(uri);
    if (people) people.add(person);
    else this.pending.set(uri, new Set([person]));
  }

  /** Writes what came since the last time, and looks which videos still count. A failed write is dropped: these are estimates. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      const batch = [...this.pending];
      this.pending = new Map();
      try {
        this.salt ??= await this.readSalt();
        for (let start = 0; start < batch.length; start += AT_ONCE) {
          const part = batch.slice(start, start + AT_ONCE);
          const before = await this.redis.mget(...part.map(([uri]) => this.sampleKey(uri)));
          const scores: (number | string)[] = [];
          await Promise.all(part.map(async ([uri, people], index) => {
            const sample = smallest([...read(before[index]), ...people]);
            if (this.kept.has(uri)) this.kept.set(uri, sample.length < KEEP ? SPACE : sample[KEEP - 1]!);
            scores.push(Math.round((writtenAt(uri) ?? 0) + Math.log2(sizeOf(sample).people) * HEAT_MS), uri);
            await this.redis.set(this.sampleKey(uri), write(sample), "EX", TTL_SECONDS);
          }));
          await this.redis.zadd(VIDEOS_KEY, ...scores);
        }
        await this.redis.zremrangebyscore(VIDEOS_KEY, "-inf", this.now() - MAX_AGE_MS);
        await this.redis.zremrangebyrank(VIDEOS_KEY, 0, -MAX_VIDEOS - 1);
        await this.redis.expire(VIDEOS_KEY, TTL_SECONDS);
        // Those of other processes, and of this one before it was started again, go on being counted too.
        const videos = await this.redis.zrevrange(VIDEOS_KEY, 0, MAX_VIDEOS - 1);
        const arrived = [...this.pending.keys()].filter((uri) => this.kept.has(uri));
        this.kept = new Map([...videos, ...arrived].map((uri) => [uri, this.kept.get(uri) ?? SPACE]));
      } catch (error) {
        this.warn("write", error);
      }
    });
    return this.flushing;
  }

  /** Works out which videos are liked together. One process does, at most every NEAR_MS. Never throws. */
  async compare(): Promise<void> {
    try {
      if (await this.redis.set(`${PREFIX}:compared`, "1", "EX", NEAR_MS / 1000 - 30, "NX") !== "OK") return;
      const uris = await this.redis.zrevrange(VIDEOS_KEY, 0, MAX_VIDEOS - 1);
      const videos: { uri: string; sample: Uint32Array }[] = [];
      for (let start = 0; start < uris.length; start += AT_ONCE) {
        const part = uris.slice(start, start + AT_ONCE);
        const samples = await this.redis.mget(...part.map((uri) => this.sampleKey(uri)));
        part.forEach((uri, index) => { if (samples[index]) videos.push({ uri, sample: read(samples[index]) }); });
      }
      const near = [...likedTogether(videos)].filter(([, others]) => others.length);
      for (let start = 0; start < near.length; start += AT_ONCE) {
        await Promise.all(near.slice(start, start + AT_ONCE).map(([uri, others]) => this.redis.set(`${PREFIX}:near:${uri}`, JSON.stringify(others), "EX", TTL_SECONDS)));
      }
      this.options.logger?.info?.("discovery: videos liked together compared", { videos: videos.length, withOthers: near.length, waiting: this.waiting.size });
    } catch (error) {
      this.warn("comparison", error);
    }
  }

  private async readSalt(): Promise<string> {
    await this.redis.set(SALT_KEY, randomBytes(32).toString("hex"), "NX");
    const salt = await this.redis.get(SALT_KEY);
    if (!salt) throw new Error("no key to scramble with");
    return salt;
  }

  private sampleKey(uri: string): string {
    return `${PREFIX}:sample:${uri}`;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private warn(what: string, error: unknown): void {
    this.options.logger?.warn(`discovery: liked together, ${what} failed`, { error: error instanceof Error ? error.message : String(error) });
  }
}
