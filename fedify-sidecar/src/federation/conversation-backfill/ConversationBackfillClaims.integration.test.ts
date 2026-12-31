import { createHash, randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { frontierHash, type PublicContextFrontier } from "./PublicContextFrontier.js";
import { RedisConversationBackfillClaims, type ConversationBackfillRedis } from "./ConversationBackfillService.js";

const url = process.env["CONVERSATION_RECHECK_REDIS_URL"];
const hash = (id: string) => createHash("sha256").update(id).digest("hex");

describe.skipIf(!url)("conversation object claims on real Valkey", () => {
  it("recovers expired in-flight work, fences stale mutation, and retains a completed reading on failed force refresh", async () => {
    const redis = new Redis(url!);
    const prefix = `test:conversation-object-claims:${randomUUID()}:`;
    const keys = new Set<string>();
    const name = (key: string) => { const qualified = prefix + key; keys.add(qualified); return qualified; };
    const adapter = {
      get: (key: string) => redis.get(name(key)),
      eval: (script: string, n: number, ...args: (string | number)[]) => redis.eval(script, n, ...args.slice(0, n).map(key => name(String(key))), ...args.slice(n)),
    } as ConversationBackfillRedis;
    const a = new RedisConversationBackfillClaims(adapter);
    const b = new RedisConversationBackfillClaims(adapter);
    const id = "https://fixture.example/1";
    try {
      const first = await a.claimObject(id);
      expect(first.claimed).toBe(true);
      if (!first.claimed) throw new Error("missing first lease");
      expect(await b.claimObject(id)).toEqual({ claimed: false, known: null, pending: true });
      expect(await b.claimObject(id, true)).toEqual({ claimed: false, known: null, pending: true });
      // Advance actual Valkey expiry without waiting two minutes; the lease
      // TTL, not the six-hour completed-object cooldown, controls recovery.
      const leaseKey = name(`ap:conv-backfill:v1:post-lease:${hash(id)}`);
      const initialTtl = await redis.pttl(leaseKey);
      expect(initialTtl).toBeGreaterThan(0);
      expect(initialTtl).toBeLessThanOrEqual(120_000);
      await redis.pexpire(leaseKey, 1);
      await vi.waitFor(async () => expect(await redis.exists(leaseKey)).toBe(0));
      const second = await b.claimObject(id);
      expect(second.claimed).toBe(true);
      if (!second.claimed) throw new Error("lease not recovered");
      expect(second.token).not.toBe(first.token);
      expect(await a.renewObject(id, first.token)).toBe(false);
      expect(await a.rememberObject(id, first.token, { negative: true }, 21600)).toBe(false);
      expect(await a.releaseObject(id, first.token)).toBe(false);
      expect(await b.renewObject(id, second.token)).toBe(true);
      const reading = { context: id + "/context", fp: "a".repeat(64) };
      expect(await b.rememberObject(id, second.token, reading, 21600)).toBe(true);
      const knownKey = name(`ap:conv-backfill:v1:post:${hash(id)}`);
      expect(await redis.ttl(knownKey)).toBeGreaterThan(21_500);
      expect(await a.claimObject(id)).toEqual({ claimed: false, known: reading, pending: false });
      const force = await a.claimObject(id, true);
      expect(force.claimed).toBe(true);
      if (!force.claimed) throw new Error("forced claim unavailable");
      expect(force.previous).toEqual(reading);
      expect(await b.claimObject(id, true)).toEqual({ claimed: false, known: reading, pending: true });
      expect(await a.releaseObject(id, force.token)).toBe(true);
      expect(await b.knownObject(id)).toEqual(reading);
      // A legacy marker is unknown rather than an authoritative negative.
      const legacy = "https://fixture.example/legacy";
      await redis.set(name(`ap:conv-backfill:v1:post:${hash(legacy)}`), "?", "EX", 60);
      expect(await a.claimObject(legacy, true)).toEqual({ claimed: false, known: null, pending: true });
      const absent = "https://fixture.example/absent";
      const negative = await a.claimObject(absent);
      if (!negative.claimed) throw new Error("negative claim unavailable");
      expect(await a.rememberObject(absent, negative.token, { negative: true }, 21600)).toBe(true);
      expect(await b.claimObject(absent)).toEqual({ claimed: false, known: { negative: true }, pending: false });
      const corrupt = "https://fixture.example/corrupt";
      // A syntactically valid pointer with no completed origin fingerprint
      // is not a verified reading and cannot suppress a new origin fetch.
      await redis.set(name(`ap:conv-backfill:v1:post:${hash(corrupt)}`), JSON.stringify({ context: corrupt + "/unsafe" }), "EX", 21600);
      expect(await a.knownObject(corrupt)).toBeNull();
      const recovered = await b.claimObject(corrupt);
      expect(recovered).toMatchObject({ claimed: true, previous: null });
      if (recovered.claimed) expect(await b.releaseObject(corrupt, recovered.token)).toBe(true);
    } finally {
      if (keys.size) await redis.del(...keys);
      await redis.quit();
    }
  });
  it("keeps an active thread exclusive past cooldown, and a stale finisher cannot shorten the next owner's cooldown", async () => {
    const redis = new Redis(url!);
    const prefix = `test:conversation-thread-claims:${randomUUID()}:`;
    const keys = new Set<string>();
    const name = (key: string) => { const qualified = prefix + key; keys.add(qualified); return qualified; };
    const adapter: ConversationBackfillRedis = {
      get: key => redis.get(name(key)),
      eval: (script, n, ...args) => redis.eval(script, n, ...args.slice(0, n).map(key => name(String(key))), ...args.slice(n)),
    };
    const a = new RedisConversationBackfillClaims(adapter);
    const b = new RedisConversationBackfillClaims(adapter);
    const id = "https://fixture.example/thread";
    const cooldown = name(`ap:conv-backfill:v1:thread:${hash(id)}`);
    const lease = name(`ap:conv-backfill:v1:thread-lease:${hash(id)}`);
    try {
      const first = await a.claimThread(id, 900);
      expect(first).not.toBeNull();
      expect(await b.claimThread(id, 900)).toBeNull();
      const page = id + "/context/1", nextPage = id + "/context/2";
      const frontier: PublicContextFrontier = { v:1, scope:frontierHash(id), headDigest:frontierHash("page1"),
        anchorPage:page, anchorDigest:frontierHash("page1"), nextPage, visited:[frontierHash(page)] };
      expect(await a.writePublicContextFrontier(id, first!, frontier)).toBe(true);
      const frontierKey = name(`ap:conv-backfill:v1:public-context-frontier:${hash(id)}`);
      expect(await redis.ttl(frontierKey)).toBeGreaterThan(21_500);
      expect(await b.readPublicContextFrontier(id, "wrong")).toEqual({owned:false,frontier:null});
      // Simulate elapsed cooldown while the active crawl is still renewed.
      await redis.pexpire(cooldown, 1);
      await vi.waitFor(async () => expect(await redis.exists(cooldown)).toBe(0));
      expect(await a.renewThread(id, first!)).toBe(true);
      expect(await b.claimThread(id, 900)).toBeNull();
      // Simulate process loss and actual lease expiry.
      await redis.pexpire(lease, 1);
      await vi.waitFor(async () => expect(await redis.exists(lease)).toBe(0));
      const second = await b.claimThread(id, 900);
      expect(second).not.toBeNull();
      expect(second).not.toBe(first);
      expect(await a.renewThread(id, first!)).toBe(false);
      expect(await a.finishThread(id, first!, 120)).toBe(false);
      expect(await a.writePublicContextFrontier(id, first!, null)).toBe(false);
      expect(await b.readPublicContextFrontier(id, second!)).toEqual({owned:true,frontier});
      expect(await b.writePublicContextFrontier(id, second!, null)).toBe(true);
      expect(await redis.exists(frontierKey)).toBe(0);
      expect(await redis.ttl(cooldown)).toBeGreaterThan(890);
      expect(await b.finishThread(id, second!, 120)).toBe(true);
      expect(await redis.exists(lease)).toBe(0);
      expect(await redis.ttl(cooldown)).toBeGreaterThan(110);
      expect(await redis.ttl(cooldown)).toBeLessThanOrEqual(120);
    } finally {
      if (keys.size) await redis.del(...keys);
      await redis.quit();
    }
  });
});
