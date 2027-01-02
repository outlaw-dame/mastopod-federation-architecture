import * as dagCbor from "@ipld/dag-cbor";
import { describe, expect, it, vi } from "vitest";
import { KEEP, LikedTogether, likedTogether, MOST_NEAR } from "./LikedTogether.js";

const ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";
const NOW = Date.UTC(2027, 0, 2, 12);
/** A record key made at a time. */
function rkey(at: number) {
  let value = BigInt(at) * 1000n << 10n;
  let key = "";
  for (let i = 0; i < 13; i += 1) { key = ALPHABET[Number(value & 31n)] + key; value >>= 5n; }
  return key;
}
const did = (n: number) => `did:plc:${n.toString(32).replace(/[0189]/g, (c) => "wxyz"["0189".indexOf(c)]!).padStart(24, "a")}`;
const AUTHOR = did(999_999);
const like = (uri: string) => ({ ops: [{ action: "create", path: "app.bsky.feed.like/3k" }], blocks: dagCbor.encode({ $type: "app.bsky.feed.like", subject: { uri, cid: "x" } }) });
const post = (key: string, embed?: unknown) => ({ ops: [{ action: "create", path: `app.bsky.feed.post/${key}` }], blocks: dagCbor.encode({ $type: "app.bsky.feed.post", text: "hi", ...(embed ? { embed } : {}) }) });

class Redis {
  values = new Map<string, string>();
  sets = new Map<string, Map<string, number>>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async mget(...keys: string[]) { return keys.map((key) => this.values.get(key) ?? null); }
  async set(key: string, value: string, ...rest: unknown[]) {
    if (rest.includes("NX") && this.values.has(key)) return null;
    this.values.set(key, value);
    return "OK";
  }
  async zadd(key: string, ...args: (string | number)[]) {
    const set = this.sets.get(key) ?? new Map<string, number>();
    const fresh = args[0] === "NX";
    const pairs = fresh ? args.slice(1) : args;
    for (let i = 0; i < pairs.length; i += 2) if (!fresh || !set.has(String(pairs[i + 1]))) set.set(String(pairs[i + 1]), Number(pairs[i]));
    this.sets.set(key, set);
  }
  /** What `EX` does, by the test's own clock. */
  lapse(key: string) { this.values.delete(key); }
  private ordered(key: string) { return [...this.sets.get(key) ?? []].sort((a, b) => a[1] - b[1]); }
  async zrevrange(key: string, start: number, stop: number) { return this.ordered(key).reverse().slice(start, stop + 1).map(([uri]) => uri); }
  async zremrangebyrank(key: string, start: number, stop: number) {
    const all = this.ordered(key);
    for (const [uri] of all.slice(start, all.length + stop + 1)) this.sets.get(key)!.delete(uri);
  }
  async zremrangebyscore(key: string, _min: unknown, max: number | string) { for (const [uri, score] of this.ordered(key)) if (score <= Number(max)) this.sets.get(key)!.delete(uri); }
  async expire() { return 1; }
}

describe("videos liked together", () => {
  /** People as numbers spread over the whole space, as scrambled ids are. */
  const sample = (people: number[]) => Uint32Array.from(people.map((n) => Math.imul(n + 1, 2654435761) >>> 0)).sort().slice(0, KEEP);
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  it("tells how much two videos share from samples, large and small ones alike", () => {
    const near = likedTogether([
      { uri: "a", sample: sample(range(0, 4000)) },
      { uri: "b", sample: sample(range(2000, 6000)) },
      { uri: "small", sample: sample(range(0, 100)) },
      { uri: "apart", sample: sample(range(50_000, 54_000)) },
    ]);
    const closeness = (one: string, other: string) => near.get(one)!.find(([uri]) => uri === other)?.[1];
    expect(closeness("a", "b")).toBeGreaterThan(0.35);
    expect(closeness("a", "b")).toBeLessThan(0.65);
    expect(closeness("b", "a")).toBe(closeness("a", "b"));
    expect(near.get("apart")).toEqual([]);
    expect(closeness("b", "small")).toBeUndefined();
  });

  it("says nothing when only a few people are shared, and leaves out who likes everything", () => {
    expect(likedTogether([{ uri: "a", sample: sample(range(0, 50)) }, { uri: "b", sample: sample(range(46, 90)) }]).get("a")).toEqual([]);
    const everything = range(0, 10);
    const all = likedTogether(range(0, 80).map((n) => ({ uri: `v${n}`, sample: sample([...everything, ...range(1000 * (n + 1), 1000 * (n + 1) + 40)]) })));
    expect([...all.values()].every((near) => near.length === 0)).toBe(true);
  });

  it("gives a few for each", () => {
    const near = likedTogether(range(0, 30).map((n) => ({ uri: `v${n}`, sample: sample(range(0, 60)) })));
    expect(near.get("v0")).toHaveLength(MOST_NEAR);
  });
});

describe("what is kept of likes", () => {
  const video = { $type: "app.bsky.embed.video", video: {} };
  const keys = [1, 2, 3].map((n) => rkey(NOW - n * 60_000));
  const uris = keys.map((key) => `at://${AUTHOR}/app.bsky.feed.post/${key}`);
  const start = async (redis: Redis) => { const one = new LikedTogether(redis, { now: () => NOW }); await one.start(); return one; };

  it("finds videos the same people liked, not pictures, and goes on after a restart", async () => {
    const redis = new Redis();
    const first = await start(redis);
    for (const [index, key] of keys.entries()) { const { blocks, ops } = post(key, index < 2 ? video : undefined); first.observe(AUTHOR, blocks, ops); }
    const all = (one: LikedTogether, from: number, to: number) => {
      for (let n = from; n < to; n += 1) for (const uri of uris) { const { blocks, ops } = like(uri); one.observe(did(n), blocks, ops); one.observe(did(n), blocks, ops); }
    };
    all(first, 0, 60);
    await first.flush();
    first.stop();
    const second = await start(redis);
    all(second, 60, 100);
    await second.flush();
    await second.compare();
    expect(await second.of(uris)).toEqual([{ uri: uris[0], near: [[uris[1], 1]] }, { uri: uris[1], near: [[uris[0], 1]] }]);
    second.stop();

    const stored = JSON.stringify([...redis.values, ...[...redis.sets].map(([key, set]) => [key, ...set.keys()])]);
    // Nobody who liked something is named, nor an unscrambled id.
    for (let n = 0; n < 100; n += 1) expect(stored).not.toContain(did(n));
  });

  it("doesn't count the author's own like, and compares once at a time", async () => {
    const redis = new Redis();
    const one = await start(redis);
    for (const key of keys.slice(0, 2)) { const { blocks, ops } = post(key, video); one.observe(AUTHOR, blocks, ops); }
    for (const uri of uris.slice(0, 2)) for (const n of [...Array.from({ length: 14 }, (_, i) => i), 999_999]) { const { blocks, ops } = like(uri); one.observe(did(n), blocks, ops); }
    await one.flush();
    expect(redis.sets.size).toBe(0);
    for (const uri of uris.slice(0, 2)) { const { blocks, ops } = like(uri); one.observe(did(500), blocks, ops); }
    await one.flush();
    await one.compare();
    expect((await one.of(uris)).length).toBe(2);
    redis.values.delete([...redis.values.keys()].find((key) => key.includes(":near:"))!);
    await one.compare();
    expect((await one.of(uris)).length).toBe(1);
    one.stop();
  });

  it("counts videos Clips asks about from then on, though they were posted before, and no old ones", async () => {
    const redis = new Redis();
    const one = await start(redis);
    const old = `at://${AUTHOR}/app.bsky.feed.post/${rkey(NOW - 5 * 24 * 60 * 60_000)}`;
    expect(await one.of([uris[0]!, uris[1]!, old, `at://${AUTHOR}/app.bsky.feed.post/self`])).toEqual([]);
    await one.flush();
    expect([...redis.sets.values()].flatMap((set) => [...set.keys()]).sort()).toEqual(uris.slice(0, 2).sort());
    for (let n = 0; n < 10; n += 1) for (const uri of [...uris, old]) { const { blocks, ops } = like(uri); one.observe(did(n), blocks, ops); }
    await one.flush();
    await one.compare();
    expect((await one.of([...uris, old])).map(({ uri }) => uri)).toEqual(uris.slice(0, 2));
    one.stop();
  });

  it("compares soon after a start, whenever it was started", async () => {
    vi.useFakeTimers();
    const info = vi.fn();
    const redis = new Redis();
    const one = new LikedTogether(redis, { now: () => NOW, logger: { info, warn: vi.fn() } });
    await one.start();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(info).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(info).toHaveBeenCalledTimes(1);
    // Once the last one is long enough ago, the next follows within two minutes.
    redis.lapse("discovery:liked-together:v1:compared");
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(info).toHaveBeenCalledTimes(2);
    one.stop();
    vi.useRealTimers();
  });
});
