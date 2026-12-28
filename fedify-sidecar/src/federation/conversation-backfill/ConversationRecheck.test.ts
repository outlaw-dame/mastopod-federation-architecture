import { describe, expect, it, vi } from "vitest";
import { ConversationRecheck } from "./ConversationRecheck.js";

/** Stand-in for Valkey: the two Lua scripts and ZADD, over maps. */
function fakeRedis() {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Map<string, number>>();
  const zset = (key: string) => {
    if (!zsets.has(key)) zsets.set(key, new Map());
    return zsets.get(key)!;
  };
  return {
    zsets,
    zadd: vi.fn(async (key: string, score: number, member: string) => { zset(key).set(member, score); return 1; }),
    eval: vi.fn(async (script: string, _numKeys: number, ...args: (string | number)[]) => {
      if (script.includes("ZCARD")) {
        const [queue, seen, rate, due, member, perMinute, backlog] = args as [string, string, string, number, string, number, number];
        if (strings.has(seen)) return 0;
        if (zset(queue).size >= Number(backlog)) return -2;
        const count = Number(strings.get(rate) ?? "0") + 1;
        strings.set(rate, String(count));
        if (count > Number(perMinute)) return -1;
        strings.set(seen, "1");
        zset(queue).set(member, Number(due));
        return 1;
      }
      const [queue, now, batch] = args as [string, number, number];
      const due = [...zset(queue)].filter(([, score]) => score <= Number(now)).sort((a, b) => a[1] - b[1]).slice(0, Number(batch)).map(([m]) => m);
      for (const m of due) zset(queue).delete(m);
      return due;
    }),
  };
}

describe("conversation recheck", () => {
  it("looks again once, after the delay, through the protocol's backfill", async () => {
    let now = 1_000_000;
    const recheck = new ConversationRecheck(fakeRedis(), { delaySeconds: 3600, now: () => now });
    const ap = vi.fn(async () => 1);
    const at = vi.fn(async () => 1);
    recheck.register("ap", ap);
    recheck.register("at", at);

    expect(await recheck.schedule("ap", "https://masto.example/notes/1")).toBe(true);
    expect(await recheck.schedule("ap", "https://masto.example/notes/1")).toBe(false);
    expect(await recheck.schedule("at", "at://did:plc:abc/app.bsky.feed.post/1")).toBe(true);

    expect(await recheck.pollOnce()).toBe(0);
    now += 3600 * 1000;
    expect(await recheck.pollOnce()).toBe(2);
    expect(ap).toHaveBeenCalledWith("https://masto.example/notes/1");
    expect(at).toHaveBeenCalledWith("at://did:plc:abc/app.bsky.feed.post/1");
    expect(await recheck.pollOnce()).toBe(0);
  });

  it("caps posts a minute and the queue's size, without marking refused posts as seen", async () => {
    const recheck = new ConversationRecheck(fakeRedis(), { maxPerMinute: 2, maxBacklog: 10, now: () => 0 });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await recheck.schedule("ap", `https://masto.example/notes/${i}`));
    expect(results).toEqual([true, true, false, false]);

    let now = 0;
    const small = new ConversationRecheck(fakeRedis(), { maxPerMinute: 100, maxBacklog: 2, now: () => now });
    expect(await small.schedule("ap", "https://x.example/1")).toBe(true);
    expect(await small.schedule("ap", "https://x.example/2")).toBe(true);
    expect(await small.schedule("ap", "https://x.example/3")).toBe(false);
    now = 61_000;
    expect(await small.schedule("ap", "https://x.example/3")).toBe(false);
  });

  it("leaves a protocol's queue alone on a replica with no backfill for it", async () => {
    let now = 0;
    const redis = fakeRedis();
    const recheck = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    recheck.register("ap", vi.fn(async () => 1));
    await recheck.schedule("at", "at://did:plc:abc/app.bsky.feed.post/1");
    now = 5000;
    expect(await recheck.pollOnce()).toBe(0);
    expect(redis.zsets.get("conversation-recheck:v2:due:at")?.size).toBe(1);
  });

  it("a look after a busy moment takes neither the later look nor its place", async () => {
    let now = 0;
    const recheck = new ConversationRecheck(fakeRedis(), { delaySeconds: 3600, soonSeconds: 120, maxPerMinute: 1, now: () => now });
    const looks = vi.fn(async () => 1);
    recheck.register("ap", looks);
    expect(await recheck.scheduleSoon("ap", "https://x.example/0")).toBe(true);
    expect(await recheck.schedule("ap", "https://x.example/1")).toBe(true);
    now = 60_000;
    expect(await recheck.scheduleSoon("ap", "https://x.example/1")).toBe(true);
    now = 200_000;
    expect(await recheck.pollOnce()).toBe(2);
    now = 3_600_000;
    expect(await recheck.pollOnce()).toBe(1);
    expect(looks).toHaveBeenLastCalledWith("https://x.example/1");
  });

  it("puts a post back when the backfill was busy, at most three tries in all", async () => {
    let now = 0;
    const redis = fakeRedis();
    const recheck = new ConversationRecheck(redis, { delaySeconds: 1, retryDelaySeconds: 1, now: () => now });
    const busy = vi.fn(async () => null);
    recheck.register("ap", busy);
    await recheck.schedule("ap", "https://x.example/1");
    for (let i = 0; i < 5; i++) { now += 2000; await recheck.pollOnce(); }
    expect(busy).toHaveBeenCalledTimes(3);
    expect(redis.zsets.get("conversation-recheck:v2:due:ap")?.size).toBe(0);
  });

  it("never throws, and a failing backfill doesn't stop the others", async () => {
    let now = 0;
    const redis = fakeRedis();
    const recheck = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    const handler = vi.fn(async (id: string) => { if (id.endsWith("1")) throw new Error("boom"); return 1; });
    recheck.register("ap", handler);
    await recheck.schedule("ap", "https://x.example/1");
    await recheck.schedule("ap", "https://x.example/2");
    now = 5000;
    expect(await recheck.pollOnce()).toBe(2);
    expect(handler).toHaveBeenCalledTimes(2);
    redis.eval.mockRejectedValueOnce(new Error("down"));
    expect(await recheck.schedule("ap", "https://x.example/3")).toBe(false);
  });
});
