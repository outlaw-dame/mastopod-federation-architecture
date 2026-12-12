vi.mock("../logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { describe, expect, it, vi } from "vitest";
import { OutboxIntentDeduper, extractOutboxIntentId } from "../OutboxIntentDeduper.js";

describe("OutboxIntentDeduper", () => {
  it("checks completion without mutating the in-memory marker", async () => {
    let now = 1_000;
    const deduper = new OutboxIntentDeduper({
      prefix: "test",
      ttlSeconds: 60,
      now: () => now,
    });

    await expect(deduper.has("intent-1")).resolves.toBe(false);
    await expect(deduper.claim("intent-1")).resolves.toBe(true);
    await expect(deduper.has("intent-1")).resolves.toBe(true);
    await expect(deduper.claim("intent-1")).resolves.toBe(false);

    now += 61_000;
    await expect(deduper.has("intent-1")).resolves.toBe(false);
    await expect(deduper.claim("intent-1")).resolves.toBe(true);
  });

  it("uses GET for completion checks and SET NX EX for completion recording", async () => {
    const store = {
      get: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("1"),
      set: vi.fn().mockResolvedValue("OK"),
    };
    const deduper = new OutboxIntentDeduper({
      prefix: "search",
      ttlSeconds: 30,
      store,
    });

    await expect(deduper.has("intent-2")).resolves.toBe(false);
    await expect(deduper.claim("intent-2")).resolves.toBe(true);
    await expect(deduper.has("intent-2")).resolves.toBe(true);

    expect(store.get).toHaveBeenNthCalledWith(1, "search:intent-2");
    expect(store.set).toHaveBeenCalledWith("search:intent-2", "1", "EX", 30, "NX");
  });

  it("falls back to memory when a shared completion read is unavailable", async () => {
    const store = {
      get: vi.fn().mockRejectedValue(new Error("redis unavailable")),
      set: vi.fn().mockRejectedValue(new Error("redis unavailable")),
    };
    const deduper = new OutboxIntentDeduper({
      prefix: "search",
      ttlSeconds: 30,
      store,
    });

    await expect(deduper.has("intent-3")).resolves.toBe(false);
    await expect(deduper.claim("intent-3")).resolves.toBe(true);
    await expect(deduper.has("intent-3")).resolves.toBe(true);
  });
  it("evicts only optional local completion markers at the bounded entry budget", async () => {
    let now = 1000;
    const deduper = new OutboxIntentDeduper({prefix:"test",ttlSeconds:60,
      memoryMaxEntries:2,now:()=>now});
    await deduper.claim("a");
    await deduper.claim("b");
    expect(await deduper.has("a")).toBe(true);
    await deduper.claim("c");
    expect(await deduper.has("b")).toBe(false);
    expect(await deduper.has("a")).toBe(true);
    expect(await deduper.has("c")).toBe(true);
    now += 60000;
    expect(await deduper.has("a")).toBe(false);
    expect(await deduper.claim("a")).toBe(true);
  });

  it("bounds key weight and never aliases or retains oversized identifiers", async () => {
    const deduper = new OutboxIntentDeduper({prefix:"test",ttlSeconds:60,
      memoryMaxEntries:10,memoryMaxWeight:300});
    const a="a".repeat(50), b="b".repeat(50);
    expect(await deduper.claim(a)).toBe(true);
    expect(await deduper.claim(b)).toBe(true);
    expect(await deduper.has(a)).toBe(false);
    expect(await deduper.has(b)).toBe(true);
    const oversized="🌍".repeat(3000);
    expect(await deduper.claim(oversized)).toBe(true);
    expect(await deduper.has(oversized)).toBe(false);
    expect(await deduper.has(b)).toBe(true);
  });

  it("never lets a fallback marker override a confirmed shared miss after recovery", async () => {
    const store={get:vi.fn().mockRejectedValue(new Error("offline")),
      set:vi.fn().mockRejectedValue(new Error("offline"))};
    const deduper=new OutboxIntentDeduper({prefix:"test",ttlSeconds:60,store});
    expect(await deduper.claim("a")).toBe(true);
    expect(await deduper.has("a")).toBe(true);
    store.get.mockResolvedValueOnce(null);
    expect(await deduper.has("a")).toBe(false);
    expect(await deduper.has("a")).toBe(false);
    store.set.mockResolvedValueOnce("OK");
    expect(await deduper.claim("a")).toBe(true);
    expect(await deduper.has("a")).toBe(false);
  });

  it("bounds repeated outage work across many more distinct keys than the cache budget", async () => {
    const deduper=new OutboxIntentDeduper({prefix:"test",ttlSeconds:60,memoryMaxEntries:32});
    for(let i=0;i<10000;i++) expect(await deduper.claim("intent-"+i)).toBe(true);
    expect(await deduper.has("intent-0")).toBe(false);
    for(let i=9968;i<10000;i++) expect(await deduper.has("intent-"+i)).toBe(true);
  });

  it("rejects nonfinite or zero configuration rather than making unbounded caches", () => {
    for(const ttlSeconds of [NaN,Infinity,0,-1,1.5]) {
      expect(()=>new OutboxIntentDeduper({prefix:"test",ttlSeconds})).toThrow();
    }
    expect(()=>new OutboxIntentDeduper({prefix:"test",ttlSeconds:1,memoryMaxEntries:Infinity})).toThrow();
  });

});

describe("extractOutboxIntentId", () => {
  it("prefers Kafka headers over payload fields", () => {
    const extracted = extractOutboxIntentId(
      { outboxIntentId: "payload-intent" },
      { "outbox-intent-id": Buffer.from("header-intent", "utf8") },
    );
    expect(extracted).toBe("header-intent");
  });

  it("falls back to the JSON payload when headers are absent", () => {
    expect(extractOutboxIntentId({ outboxIntentId: "payload-intent" })).toBe("payload-intent");
  });
});
