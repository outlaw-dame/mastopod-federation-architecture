import { describe, expect, it, vi } from "vitest";
import { ConversationRecheck } from "./ConversationRecheck.js";

function fakeRedis() {
  const strings = new Map<string, string>();
  const zset = new Map<string, number>();
  return {
    zset,
    set: vi.fn(async (key: string, value: string, ..._args: unknown[]) => {
      if (strings.has(key)) return null;
      strings.set(key, value);
      return "OK";
    }),
    incr: vi.fn(async (key: string) => {
      const next = Number(strings.get(key) ?? "0") + 1;
      strings.set(key, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    zadd: vi.fn(async (_key: string, score: number, member: string) => { zset.set(member, score); return 1; }),
    eval: vi.fn(async (_script: string, _keys: number, _key: string, now: number, batch: number) => {
      const due = [...zset].filter(([, score]) => score <= now).sort((a, b) => a[1] - b[1]).slice(0, batch).map(([m]) => m);
      for (const m of due) zset.delete(m);
      return due;
    }),
  };
}

describe("conversation recheck", () => {
  it("looks again once, after the delay, through the protocol's backfill", async () => {
    let now = 1_000_000;
    const redis = fakeRedis();
    const recheck = new ConversationRecheck(redis, { delaySeconds: 3600, now: () => now });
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

  it("caps how many posts are scheduled a minute", async () => {
    const recheck = new ConversationRecheck(fakeRedis(), { maxPerMinute: 2, now: () => 0 });
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await recheck.schedule("ap", `https://masto.example/notes/${i}`));
    expect(results).toEqual([true, true, false, false]);
  });

  it("never throws, and a failing backfill doesn't stop the others", async () => {
    let now = 0;
    const redis = fakeRedis();
    const recheck = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    const handler = vi.fn(async (id: string) => { if (id.endsWith("1")) throw new Error("boom"); });
    recheck.register("ap", handler);
    await recheck.schedule("ap", "https://x.example/1");
    await recheck.schedule("ap", "https://x.example/2");
    now = 5000;
    expect(await recheck.pollOnce()).toBe(2);
    expect(handler).toHaveBeenCalledTimes(2);
    redis.set.mockRejectedValueOnce(new Error("down"));
    expect(await recheck.schedule("ap", "https://x.example/3")).toBe(false);
  });
});
