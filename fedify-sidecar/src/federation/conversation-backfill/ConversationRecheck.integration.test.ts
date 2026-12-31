import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { ConversationRecheck, recheckCooldown, type ConversationRecheckRedis } from "./ConversationRecheck.js";
import { measureScheduledConversationBudget } from "../../interop/ap/conversationBackfillBudgetEvidence.js";

const url = process.env["CONVERSATION_RECHECK_REDIS_URL"];

describe.skipIf(!url)("conversation recheck on real Valkey", () => {
  it("automatically completes the 1,000-member public frontier on the existing Valkey recheck queue",async()=>{
    const redis=new Redis(url!);
    const prefix=`test:scheduled-context-frontier:${randomUUID()}:`;
    const keys=new Set<string>();
    const adapter:ConversationRecheckRedis={eval:async(script,n,...args)=>{
      const names=args.slice(0,n).map(key=>prefix+String(key));
      names.forEach(key=>keys.add(key));
      return redis.eval(script,n,...names,...args.slice(n));
    }};
    try{
      const evidence=await measureScheduledConversationBudget(adapter);
      expect(evidence).toEqual({scheduled:true,counts:[500,999,1000],polls:[0,1,0,1],premature:0,invocations:2,duplicates:0,retainedFrontiers:0,grade:"A"});
      expect(await redis.zcard(prefix+"conversation-recheck:v2:due:ap")).toBe(0);
    }finally{
      if(keys.size)await redis.del(...keys);
      await redis.quit();
    }
  });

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
    const options = { now: () => now, soonSeconds: 1, delaySeconds: 1, retryDelaySeconds: 600, maxBacklog: 1 };
    const first = new ConversationRecheck(adapter, options);
    const second = new ConversationRecheck(adapter, options);
    let finish!: (value: null) => void;
    let began!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    first.register("ap", async () => { began(); return new Promise<null>(resolve => { finish = resolve; }); });
    const handled: string[] = [];
    const cooldownUntil = now + 902_000; // abandoned 900s thread claim, starting after initial two seconds
    second.register("ap", async (uri) => {
      if (now < cooldownUntil) return recheckCooldown(900);
      handled.push(uri);
      return true;
    });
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
      expect(handled).toEqual([]);
      expect(await redis.zrange(queue, 0, -1)).toEqual([`3s ${id}`]);
      // Original worker comes back and tries to requeue; settlement now
      // owns neither the member nor its expiry and cannot create more work.
      finish(null);
      await inFlight;
      expect(await redis.zrange(queue, 0, -1)).toEqual([`3s ${id}`]);
      now += 600_000;
      expect(await second.pollOnce()).toBe(0); // old default retry was too early
      expect(handled).toEqual([]);
      now += 300_001;
      expect(await second.pollOnce()).toBe(1);
      expect(handled).toEqual([id]);
      expect(await redis.zcard(queue)).toBe(0);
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
