import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { RedisAtListBlockSubscriptionStore } from "../AtListBlockSubscriptionStore.js";
import { expectListBlockSubscriptionContract } from "./listBlockSubscriptionContract.js";

// Real Redis proof, opt-in locally and run in the Fast Checks workflow: no fake EVAL or simulated Lua semantics.
const run = process.env["AT_BLOCKS_REDIS_INTEGRATION"] === "1";
const redisUrl = process.env["REDIS_URL"] || "redis://127.0.0.1:6379";

const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const LIST = "at://did:plc:lister/app.bsky.graph.list/mod";
const OTHER = "at://did:plc:lister/app.bsky.graph.list/other";

describe.skipIf(!run)("RedisAtListBlockSubscriptionStore on real Redis", () => {
  let first: Redis;
  let second: Redis;
  const prefixes: string[] = [];
  const prefix = () => {
    const value = `{at:listblock:test-${randomUUID()}}:`;
    prefixes.push(value);
    return value;
  };

  beforeAll(async () => {
    const options = { maxRetriesPerRequest: 1, retryStrategy: () => null, connectTimeout: 2000 };
    first = new Redis(redisUrl, options);
    second = new Redis(redisUrl, options); // another replica's connection
    await Promise.all([first.ping(), second.ping()]);
  });

  afterAll(async () => {
    for (const value of prefixes) {
      const keys = await first.keys(`${value}*`);
      if (keys.length > 0) await first.del(...keys);
    }
    await Promise.all([first?.quit().catch(() => first.disconnect()), second?.quit().catch(() => second.disconnect())]);
  });

  it("keeps records, pairs and the indexes in step", async () => {
    await expectListBlockSubscriptionContract(new RedisAtListBlockSubscriptionStore(first, prefix()), {
      alice: ALICE,
      bob: BOB,
      list: LIST,
      other: OTHER,
    });
  });

  it("a record deleted while another record of the same subscription is written keeps the subscription indexed", async () => {
    const keys = prefix();
    // The deleting side's connection answers its pair-size question only after the other record is written,
    // so a read-then-write sequence would decide on a stale size.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const atPairSize = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const stalled = new Proxy(first, {
      get(target, property, receiver) {
        if (property === "scard") {
          return async (key: string) => {
            const size = await target.scard(key);
            if (key.includes("pair:")) {
              reached();
              await gate;
            }
            return size;
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Redis;
    const deleting = new RedisAtListBlockSubscriptionStore(stalled, keys);
    const writing = new RedisAtListBlockSubscriptionStore(second, keys);

    await writing.put(ALICE, "a", LIST);
    const removal = deleting.remove(ALICE, "a");
    await Promise.race([atPairSize, removal]);
    expect(await writing.put(ALICE, "b", LIST)).toBe(true);
    release();
    expect(await removal).toBe(LIST);

    expect(await writing.listsOf(ALICE)).toEqual([LIST]);
    expect(await writing.subscribersOf(LIST)).toEqual([ALICE]);
    expect(await writing.allLists()).toEqual([LIST]);
  });

  it("two connections deleting and writing records of one subscription in parallel always agree with the records", async () => {
    const keys = prefix();
    const a = new RedisAtListBlockSubscriptionStore(first, keys);
    const b = new RedisAtListBlockSubscriptionStore(second, keys);
    for (let round = 0; round < 100; round += 1) {
      await a.put(ALICE, "x", LIST);
      await b.remove(ALICE, "y");
      await Promise.all([a.remove(ALICE, "x"), b.put(ALICE, "y", LIST), b.put(BOB, "z", LIST), a.remove(BOB, "z")]);
      // "y" subscribes ALICE whatever the order; BOB's "z" is there or not, and the indexes say so.
      expect(await a.listsOf(ALICE)).toEqual([LIST]);
      const bobSubscribed = (await first.get(`${keys}rec:${BOB}|z`)) === LIST;
      expect((await a.subscribersOf(LIST)).sort()).toEqual(bobSubscribed ? [ALICE, BOB].sort() : [ALICE]);
      expect(await a.allLists()).toEqual([LIST]);
      await a.remove(BOB, "z");
    }
  });
});
