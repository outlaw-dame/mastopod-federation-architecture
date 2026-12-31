import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { ConversationRecheck, type ConversationRecheckRedis } from "./ConversationRecheck.js";

const url = process.env["CONVERSATION_RECHECK_REDIS_URL"];

describe.skipIf(!url)("conversation recheck on real Valkey", () => {
  it("keeps active work in the bounded queue, recovers it after expiry, fences a stale worker and bounds crash retries", async () => {
    const redis = new Redis(url!);
    const prefix = `test:conversation-recheck:${randomUUID()}:`;
    const keys = new Set<string>();
    const queue = prefix + "conversation-recheck:v2:due:ap";
    const adapter: ConversationRecheckRedis = {
      eval: async (script, numKeys, ...args) => {
        const names = args.slice(0, numKeys).map(key => prefix + String(key));
        for (const key of names) keys.add(key);
        return redis.eval(script, numKeys, ...names, ...args.slice(numKeys));
      },
    };
    let now = 1_000_000;
    const options = { now: () => now, soonSeconds: 1, delaySeconds: 1, retryDelaySeconds: 1, maxBacklog: 1 };
    const first = new ConversationRecheck(adapter, options);
    const second = new ConversationRecheck(adapter, options);
    let finish!: (value: null) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    first.register("ap", async () => { began(); return new Promise<null>(resolve => { finish = resolve; }); });
    const handled: string[] = [];
    second.register("ap", async (uri) => { handled.push(uri); return true; });
    const id = "https://example.test/conversation";
    let inFlight: Promise<number> | undefined;
    try {
      expect(await first.scheduleSoon("ap", id)).toBe(true);
      now += 2_000;
      inFlight = first.pollOnce();
      await started;
      const members = await redis.zrange(queue, 0, -1);
      expect(members).toEqual([`1ls ${id}`]);
      expect(await second.pollOnce()).toBe(0);
      // The seen marker is deliberately short for "soon": the leased item
      // itself must still prevent another admission or eviction.
      const seen = [...keys].find(key => key.includes("conversation-recheck:v1:seen:"));
      expect(seen).toBeDefined();
      await redis.del(seen!);
      expect(await second.scheduleSoon("ap", id)).toBe(false);
      expect(await second.schedule("ap", "https://example.test/unrelated")).toBe(false);
      now += 121_000;
      expect(await second.pollOnce()).toBe(1);
      expect(handled).toEqual([id]);
      expect(await redis.zcard(queue)).toBe(0);
      // Original worker comes back and tries to requeue; settlement now
      // owns neither the member nor its expiry and cannot create more work.
      finish(null);
      await inFlight;
      expect(await redis.zcard(queue)).toBe(0);
      expect(await second.pollOnce()).toBe(0);
      // A final-attempt worker loss must not keep retrying indefinitely.
      await redis.zadd(queue, now, `3ls ${id}`);
      expect(await second.pollOnce()).toBe(1);
      expect(handled).toEqual([id]);
      expect(await redis.zcard(queue)).toBe(0);
    } finally {
      finish?.(null);
      await inFlight;
      if (keys.size) await redis.del(...keys);
      await redis.quit();
    }
  });
});
