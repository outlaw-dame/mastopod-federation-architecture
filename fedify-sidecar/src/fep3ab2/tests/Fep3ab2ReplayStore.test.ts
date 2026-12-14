import { describe, expect, it } from "vitest";
import {
  Fep3ab2ReplayStore,
  buildReplayEventId,
  parseReplayEventId,
} from "../Fep3ab2ReplayStore.js";
import { MemoryRedis } from "./MemoryRedis.js";

describe("Fep3ab2ReplayStore", () => {
  it("stores and replays matching public events after a replay cursor", async () => {
    const redis = new MemoryRedis();
    const store = new Fep3ab2ReplayStore(redis as any, {
      prefix: "test-fep",
      ttlSec: 300,
      maxReplayEvents: 10,
      maxIndexSize: 100,
    });

    const first = await store.append({
      topic: "server.example/note/1",
      event: "activitypub",
      data: {
        topic: "server.example/note/1",
        payload: { id: "https://server.example/note/1", type: "Note" },
      },
    });
    const second = await store.append({
      topic: "server.example/note/2",
      event: "activitypub",
      data: {
        topic: "server.example/note/2",
        payload: { id: "https://server.example/note/2", type: "Note" },
      },
    });

    expect(first?.wireId).toBe(buildReplayEventId(first?.sequence ?? 0));
    expect(parseReplayEventId(first?.wireId)).toBe(first?.sequence);

    const replayed = await store.replayAfter(first?.wireId, ["server.example/note/#"]);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]?.sequence).toBe(second?.sequence);
    expect(replayed[0]?.topic).toBe("server.example/note/2");
  });

  it("skips private or non-replayable events", async () => {
    const redis = new MemoryRedis();
    const store = new Fep3ab2ReplayStore(redis as any, {
      prefix: "test-fep",
      ttlSec: 300,
    });

    const privateRecord = await store.append({
      topic: "feeds/personal",
      event: "feed",
      principal: "https://example.com/users/alice",
      data: {
        topic: "feeds/personal",
        reason: "created",
      },
    });

    expect(privateRecord).toBeNull();
    expect(await store.replayAfter(buildReplayEventId(1), ["feeds/personal"])).toEqual([]);
  });
});

describe("shared replay continuity", () => {
  const topic = "feeds/public/unified";
  const append = (store: Fep3ab2ReplayStore, n: number) => store.append({
    topic, event: "canonical", data: { n },
  });

  it("rejects malformed and unsafe cursor encodings", () => {
    for (const id of ["fep3ab2-replay-1junk", "fep3ab2-replay-01", "fep3ab2-replay-1.2",
      "fep3ab2-replay--1", "fep3ab2-replay-9007199254740992", " fep3ab2-replay-1"]) {
      expect(parseReplayEventId(id)).toBeNull();
    }
  });

  it("detects missing retained records instead of silently returning later content", async () => {
    const redis = new MemoryRedis();
    const store = new Fep3ab2ReplayStore(redis as any, { prefix: "gap" });
    const first = await append(store, 1);
    await append(store, 2);
    await append(store, 3);
    await redis.del("gap:replay:event:2");
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "record_missing" });
    await redis.zrem("gap:replay:index", "2");
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
  });

  it("rejects a replay that exceeds the delivery budget instead of returning a misleading prefix", async () => {
    const store = new Fep3ab2ReplayStore(new MemoryRedis() as any, { maxReplayEvents: 1 });
    const first = await append(store, 1);
    await append(store, 2);
    await append(store, 3);
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "replay_budget" });
  });

  it("reads a complete filtered window, including nonmatching sequence positions", async () => {
    const store = new Fep3ab2ReplayStore(new MemoryRedis() as any);
    const first = await append(store, 1);
    await store.append({ topic: "feeds/public/local", event: "activitypub", data: { n: 2 } });
    const last = await append(store, 3);
    expect(await store.replayAfter(first!.wireId, [topic])).toEqual([last]);
    expect(await store.replayAfter(last!.wireId, [topic])).toEqual([]);
    await expect(store.replayAfter(buildReplayEventId(999), [topic])).rejects.toMatchObject({ reason: "retention_gap" });
  });
});
