import { describe, expect, it, vi } from "vitest";
import {
  Fep3ab2ReplayStore,
  buildReplayEventId,
  parseReplayEventId,
} from "../Fep3ab2ReplayStore.js";
import { Fep3ab2Dispatcher } from "../Fep3ab2Dispatcher.js";
import { Fep3ab2EventHub } from "../Fep3ab2EventHub.js";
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

describe("session-bound replay handoff", () => {
  function fixture() {
    const hub = new Fep3ab2EventHub();
    const send = vi.fn(() => true);
    const close = vi.fn();
    const cleanup = hub.registerConnection({
      sessionId: "session", principal: "https://example.com/alice",
      topics: ["feeds/public/unified"], expiresAt: new Date(Date.now() + 60_000).toISOString(),
      paused: true, send, close,
    });
    return { hub, send, close, cleanup };
  }
  it("deduplicates replayed frames at live handoff", () => {
    const { hub, send } = fixture();
    const topic = "feeds/public/unified";
    hub.publish({ topic, event: "canonical", data: { n: 1 }, id: "replay-1" });
    hub.publish({ topic, event: "canonical", data: { n: 2 }, id: "replay-2" });
    expect(hub.sendReplay("session", topic, "canonical", '{"n":1}', "replay-1")).toBe(true);
    hub.resumeSession("session", new Set(["replay-1"]));
    expect(send.mock.calls).toEqual([
      ["canonical", '{"n":1}', "replay-1"], ["canonical", '{"n":2}', "replay-2"],
    ]);
    hub.shutdown();
  });
  it("cancels historical and buffered delivery when subscriptions change during replay", () => {
    const { hub, send, close } = fixture();
    const topic = "feeds/public/unified";
    hub.publish({ topic, event: "canonical", data: { n: 1 } });
    hub.updateSessionTopics("session", ["feeds/public/local"]);
    expect(hub.sendReplay("session", topic, "canonical", "{}", "replay-1")).toBe(false);
    hub.resumeSession("session");
    expect(send).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith("replay_subscriptions_changed");
  });
  it("does not release history after revocation or expiry", () => {
    const { hub, send } = fixture();
    hub.closeSession("session", "revoked");
    expect(hub.sendReplay("session", "feeds/public/unified", "canonical", "{}", "replay-1")).toBe(false);
    hub.resumeSession("session");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("dispatcher continuity", () => {
  const topic = "feeds/public/unified";
  function setup() {
    const redis = new MemoryRedis();
    const store = new Fep3ab2ReplayStore(redis as any);
    const hub = new Fep3ab2EventHub();
    const send = vi.fn(() => true);
    const close = vi.fn();
    hub.registerConnection({ sessionId: "public", principal: "alice", topics: [topic],
      expiresAt: new Date(Date.now() + 60_000).toISOString(), send, close });
    return { redis, store, hub, send, close };
  }
  it("records an explicit gap even when the dropped event has no payload in Redis", async () => {
    const { store } = setup();
    const first = await store.append({ topic, event: "canonical", data: { n: 1 } });
    await store.markGap();
    await store.append({ topic, event: "canonical", data: { n: 3 } });
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
  });
  it("does not bypass persistence when Redis rejects an append and records discontinuity on recovery", async () => {
    const { store, hub, send, close } = setup();
    const first = await store.append({ topic, event: "canonical", data: { n: 1 } });
    const spy = vi.spyOn(store, "append").mockRejectedValueOnce(new Error("unavailable"));
    const dispatcher = new Fep3ab2Dispatcher(hub, store);
    dispatcher.publish({ topic, event: "canonical", data: { n: 2 } });
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith("replay_resync_required"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual(["feed", expect.stringContaining("publication_gap"), ""]);
    dispatcher.publish({ topic, event: "canonical", data: { n: 3 } });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => {
      await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
    });
  });
  it("keeps private live messages from overwriting the public cursor", () => {
    const { store, hub, send } = setup();
    hub.updateSessionTopics("public", [topic, "notifications"]);
    const dispatcher = new Fep3ab2Dispatcher(hub, store);
    dispatcher.publish({ topic: "notifications", event: "notification", principal: "alice", id: "private-id", data: { n: 1 } });
    expect(send).toHaveBeenCalledWith("notification", '{"n":1}', undefined);
    hub.shutdown();
  });
});

describe("publication discontinuity fencing", () => {
  const topic = "feeds/public/unified";
  const event = { topic, event: "canonical" as const, data: { n: 1 } };

  it("blocks local replay during an unfenced gap, even without a later publication", async () => {
    const store = new Fep3ab2ReplayStore(new MemoryRedis() as any);
    const first = await store.append(event);
    store.invalidateReplay();
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
    await store.markGap();
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
  });

  it("fences the old sequence on restart and allows new cursors after reconciliation", async () => {
    const redis = new MemoryRedis();
    const old = new Fep3ab2ReplayStore(redis as any);
    const cursor = await old.append(event);
    const restarted = new Fep3ab2ReplayStore(redis as any);
    await restarted.markGap();
    await expect(restarted.replayAfter(cursor!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
    const first = await restarted.append(event);
    const second = await restarted.append(event);
    expect(await restarted.replayAfter(first!.wireId, [topic])).toEqual([second]);
  });

  it("records the discontinuity immediately after the last append fails", async () => {
    const redis = new MemoryRedis();
    const store = new Fep3ab2ReplayStore(redis as any);
    const cursor = await store.append(event);
    const hub = new Fep3ab2EventHub();
    vi.spyOn(store, "append").mockRejectedValueOnce(new Error("temporary failure"));
    const mark = vi.spyOn(store, "markGap");
    const dispatcher = new Fep3ab2Dispatcher(hub, store);
    dispatcher.publish(event);
    await vi.waitFor(async () => {
      expect(mark).toHaveBeenCalledOnce();
      const restarted = new Fep3ab2ReplayStore(redis as any);
      await expect(restarted.replayAfter(cursor!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
    });
    hub.shutdown();
  });

  it("does not clear a newer discontinuity while an earlier fence is in progress", async () => {
    const redis = new MemoryRedis();
    const store = new Fep3ab2ReplayStore(redis as any);
    const first = await store.append(event);
    let release!: (value: number) => void;
    vi.spyOn(redis, "incr").mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const fence = store.markGap();
    store.invalidateReplay();
    release(2);
    await fence;
    await expect(store.replayAfter(first!.wireId, [topic])).rejects.toMatchObject({ reason: "retention_gap" });
  });
});
