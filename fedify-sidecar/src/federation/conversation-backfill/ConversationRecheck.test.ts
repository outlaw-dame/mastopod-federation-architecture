import { describe, expect, it, vi } from "vitest";
import { ConversationRecheck, recheckCooldown } from "./ConversationRecheck.js";
import {measureScheduledConversationBudget} from "../../interop/ap/conversationBackfillBudgetEvidence.js";

/** Stand-in for the scheduler scripts, over maps; real Valkey is covered separately. */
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
        const separator = member.indexOf(" ");
        const key = member.slice(separator + 1);
        const soon = member.slice(0, separator).includes("s") ? "s" : "";
        for (let i = 1; i <= 3; i++) if (zset(queue).has(`${i}${soon} ${key}`) || zset(queue).has(`${i}l${soon} ${key}`)) return 0;
        if (zset(queue).size >= Number(backlog)) return -2;
        const count = Number(strings.get(rate) ?? "0") + 1;
        strings.set(rate, String(count));
        if (count > Number(perMinute)) return -1;
        strings.set(seen, "1");
        zset(queue).set(member, Number(due));
        return 1;
      }
      if (script.includes("ZRANGEBYSCORE")) {
        const [queue, now, expires, cap] = args as [string, number, number, number];
        const due = [...zset(queue)].filter(([, score]) => score <= Number(now)).sort((a, b) => a[1] - b[1])[0];
        if (!due) return [];
        const [member] = due;
        const space = member.indexOf(" ");
        const prefix = member.slice(0, space);
        const id = member.slice(space + 1);
        const tries = Number.parseInt(prefix, 10) + (prefix.includes("l") ? 1 : 0);
        const soon = prefix.includes("s") ? "s" : "";
        zset(queue).delete(member);
        if (!tries || tries > Number(cap)) return ["discarded"];
        for (let i = 1; i <= cap; i++) {
          const other = `${i}l${soon} ${id}`;
          if (other !== member && (zset(queue).get(other) ?? 0) > now) return ["discarded"];
        }
        const leased = `${tries}l${soon} ${id}`;
        zset(queue).set(leased, Number(expires));
        return [leased, String(expires)];
      }
      const [queue, member, expiry, now, next, retryAt] = args as [string, string, number, number, string | number, number | undefined];
      const score = zset(queue).get(member);
      if (score === undefined || score !== Number(expiry) || score <= Number(now)) return 0;
      if (script.includes("'NX'")) {
        zset(queue).delete(member);
        if (next && !zset(queue).has(String(next))) zset(queue).set(String(next), Number(retryAt));
      } else zset(queue).set(member, Number(next));
      return 1;
    }),
  };
}

describe("conversation recheck", () => {
  it("automatically completes the 1,000-member frontier without wasting a cooldown attempt",async()=>{
    const redis=fakeRedis();
    const evidence=await measureScheduledConversationBudget(redis);
    expect(evidence).toEqual({scheduled:true,counts:[500,999,1000],polls:[0,1,0,1],premature:0,invocations:2,duplicates:0,retainedFrontiers:0,grade:"A"});
    expect(redis.zsets.get("conversation-recheck:v2:due:ap")?.size).toBe(0);
  });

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

  it("recovers a leased post after replica loss and fences the stale retry", async () => {
    let now = 0;
    const redis = fakeRedis();
    const a = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    const b = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    let finish!: (value: null) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    a.register("ap", async () => { began(); return new Promise<null>(resolve => { finish = resolve; }); });
    const other = vi.fn(async () => 1);
    b.register("ap", other);
    const id = "https://x.example/recover";
    await a.schedule("ap", id);
    now = 2000;
    const running = a.pollOnce();
    await started;
    expect(await b.pollOnce()).toBe(0);
    expect(redis.zsets.get("conversation-recheck:v2:due:ap")?.size).toBe(1);
    now += 121_000;
    expect(await b.pollOnce()).toBe(1);
    expect(other).toHaveBeenCalledWith(id);
    finish(null);
    await running;
    expect(redis.zsets.get("conversation-recheck:v2:due:ap")?.size).toBe(0);
    expect(await b.pollOnce()).toBe(0);
  });

  it("defers a recovered cooldown-skipped job past the 900-second claim before its final attempt", async () => {
    let now = 0;
    const redis = fakeRedis();
    const a = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    const b = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    let finish!: (value: null) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    a.register("ap", async () => { began(); return new Promise<null>(resolve => { finish = resolve; }); });
    let completed = 0;
    b.register("ap", async () => {
      if (now < 902_000) return recheckCooldown(900);
      completed++;
      return true;
    });
    await a.schedule("ap", "https://x.example/cooldown-recovery");
    now = 2000;
    const running = a.pollOnce();
    await started;
    now += 121_000;
    expect(await b.pollOnce()).toBe(1); // attempt 2 encounters the abandoned claim
    finish(null);
    await running;
    now += 600_000;
    expect(await b.pollOnce()).toBe(0); // do not spend attempt 3 at t=723s
    expect(completed).toBe(0);
    now += 300_001;
    expect(await b.pollOnce()).toBe(1);
    expect(completed).toBe(1);
    expect(redis.zsets.get("conversation-recheck:v2:due:ap")?.size).toBe(0);
  });

  it("bounds recovery after recurrent worker loss", async () => {
    let now = 0;
    const redis = fakeRedis();
    const recheck = new ConversationRecheck(redis, { delaySeconds: 1, now: () => now });
    const queue = "conversation-recheck:v2:due:ap";
    const id = "https://x.example/recover";
    await redis.zadd(queue, 1, `3l ${id}`);
    recheck.register("ap", vi.fn(async () => 1));
    now = 2000;
    expect(await recheck.pollOnce()).toBe(1);
    expect(redis.zsets.get(queue)?.size).toBe(0);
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
