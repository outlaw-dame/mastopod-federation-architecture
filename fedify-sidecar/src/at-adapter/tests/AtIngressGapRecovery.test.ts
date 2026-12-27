import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { AtIngressGapRecovery, type AtGapRecoveryRedis } from "../ingress/AtIngressGapRecovery.js";

const REDIS_URL = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379";
const A = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const B = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const C = "did:plc:cccccccccccccccccccccccc";

describe("AtIngressGapRecovery", () => {
  let redis: Redis;
  beforeAll(async () => {
    // A database of its own: the sweep scans key prefixes other tests use.
    redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, db: 11 });
    await redis.connect();
    await redis.flushdb();
  });
  afterAll(async () => {
    await redis.flushdb();
    await redis.quit();
  });

  it("checks every followed or pinned repo once, and counts what it recovered", async () => {
    await redis.sadd(`at:ingress:relevance:followed:${A}`, "follow-1");
    await redis.sadd(`at:ingress:relevance:followed:${B}`, "follow-2");
    await redis.set(`at:ingress:allowlist:did:${B}`, "1");
    await redis.set(`at:ingress:allowlist:did:${C}`, "1");
    await redis.set("at:ingress:relevance:followed:not-a-did", "1");
    const asked: string[] = [];
    const recovery = new AtIngressGapRecovery({
      redis: redis as unknown as AtGapRecoveryRedis,
      recoverRepo: async (did) => {
        asked.push(did);
        return did === A ? "recovered" : did === C ? "failed" : "current";
      },
    });
    const counts = await recovery.sweep("wss://relay.example");
    expect(counts).toEqual({ checked: 3, recovered: 1, failed: 1 });
    expect(asked.sort()).toEqual([A, B, C]);
    expect(await redis.get("at:ingress:gap-recovery:lock")).toBeNull();
  });

  it("leaves the sweep to the replica that holds the lock", async () => {
    await redis.set("at:ingress:gap-recovery:lock", "other-replica", "EX", 60);
    const recovery = new AtIngressGapRecovery({ redis: redis as unknown as AtGapRecoveryRedis, recoverRepo: async () => "current" });
    expect(await recovery.sweep("wss://relay.example")).toBeNull();
    expect(await redis.get("at:ingress:gap-recovery:lock")).toBe("other-replica");
    await redis.del("at:ingress:gap-recovery:lock");
  });

  it("sweeps again for a second relay switch, also while a sweep runs here or on another replica", async () => {
    const sources: string[] = [];
    const recovery = new AtIngressGapRecovery({
      redis: redis as unknown as AtGapRecoveryRedis,
      recoverRepo: async (_did, source) => { sources.push(source); return "current"; },
      lockRetryMs: 10,
    });
    recovery.require("first");
    recovery.require("second");
    await recovery.idle();
    expect(new Set(sources)).toEqual(new Set(["first", "second"]));
    sources.length = 0;
    await redis.set("at:ingress:gap-recovery:lock", "another replica");
    recovery.require("third");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(sources).toEqual([]);
    await redis.del("at:ingress:gap-recovery:lock");
    await recovery.idle();
    expect(new Set(sources)).toEqual(new Set(["third"]));
  });

  it("runs one sweep for a burst of gap reports", async () => {
    let sweeps = 0;
    const recovery = new AtIngressGapRecovery({
      redis: redis as unknown as AtGapRecoveryRedis,
      recoverRepo: async () => { sweeps += 1; return "current"; },
      quietPeriodMs: 60_000,
    });
    recovery.trigger("wss://a.example");
    recovery.trigger("wss://b.example");
    await recovery.idle();
    recovery.trigger("wss://c.example");
    await recovery.idle();
    // three repos from the first test, checked once
    expect(sweeps).toBe(3);
  });
});
