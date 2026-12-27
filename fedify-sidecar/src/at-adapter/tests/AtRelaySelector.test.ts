import { afterEach, describe, expect, it, vi } from "vitest";
import type { AtFirehoseSource } from "../ingress/AtFirehoseConsumer.js";
import { AtIngressRuntime } from "../ingress/AtIngressRuntime.js";
import { WebSocketServer } from "ws";
import { DefaultAtFirehoseConsumer } from "../ingress/AtFirehoseConsumer.js";
import { InMemoryAtFirehoseCursorManager } from "../ingress/AtFirehoseCursorManager.js";
import { AtRelaySelector, RedisAtRelayStore } from "../ingress/AtRelaySelector.js";
import { externalSyncFenceKeys } from "../ingress/RedisAtFirehoseSourceFence.js";

const relay = (id: string): AtFirehoseSource => ({ id, url: `wss://${id}.example`, sourceType: "relay" });
const A = relay("a");
const B = relay("b");
const C = relay("c");

/** Relays that can be down, silent, or sending. */
function world(active: string | null = null) {
  const running = new Set<string>();
  const down = new Set<string>();
  const idle = new Map<string, number>();
  const state = { active, redisDown: false };
  const consumer = {
    start: vi.fn(async (source: AtFirehoseSource) => {
      if (down.has(source.id)) throw new Error("relay down");
      if (running.has(source.id)) throw new Error("already running");
      running.add(source.id);
    }),
    stop: vi.fn(async (id: string) => { running.delete(id); }),
    idleMs: (id: string) => idle.get(id) ?? 0,
  };
  const store = {
    getActive: vi.fn(async () => {
      if (state.redisDown) throw new Error("redis down");
      return state.active;
    }),
    setActive: vi.fn(async (id: string) => { state.active = id; }),
    forgetCursor: vi.fn(async (_id: string) => undefined),
  };
  const onSwitched = vi.fn();
  const selector = new AtRelaySelector({ relays: [A, B, C], consumer, store, onSwitched, checkIntervalMs: 3_600_000 });
  return { running, down, idle, state, consumer, store, onSwitched, selector };
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

describe("AtRelaySelector", () => {
  it("connects to the first relay only, from its own cursor", async () => {
    const w = world();
    stops.push(() => w.selector.stop());
    expect(await w.selector.start()).toBe(true);
    expect([...w.running]).toEqual(["a"]);
    expect(w.state.active).toBe("a");
    expect(w.store.forgetCursor).not.toHaveBeenCalled();
    expect(w.onSwitched).not.toHaveBeenCalled();
  });

  it("switches to the next relay when the one in use goes quiet, and stays there", async () => {
    const w = world();
    stops.push(() => w.selector.stop());
    await w.selector.start();
    w.idle.set("a", 59_000);
    await w.selector.check();
    expect([...w.running]).toEqual(["a"]);

    w.idle.set("a", 60_000);
    await w.selector.check();
    expect([...w.running]).toEqual(["b"]);
    expect(w.state.active).toBe("b");
    // B's own cursor may be days old: it starts at the newest frame.
    expect(w.store.forgetCursor.mock.calls).toEqual([["b"]]);
    expect(w.onSwitched).toHaveBeenCalledExactlyOnceWith(B);

    w.idle.set("a", 0);
    await w.selector.check();
    expect([...w.running]).toEqual(["b"]);
  });

  it("skips a backup that is down, and goes back when every relay is", async () => {
    const w = world();
    stops.push(() => w.selector.stop());
    await w.selector.start();
    w.idle.set("a", 90_000);
    w.down.add("b");
    await w.selector.check();
    expect([...w.running]).toEqual(["c"]);

    w.idle.set("c", 90_000);
    w.down.add("a");
    w.down.add("c");
    await w.selector.check();
    expect([...w.running]).toEqual([]);
    expect(w.state.active).toBe("c");

    w.down.clear();
    w.down.add("a");
    w.down.add("b");
    await w.selector.check();
    expect([...w.running]).toEqual(["c"]);
  });

  it("carries on with the remembered relay after a restart", async () => {
    const w = world("b");
    stops.push(() => w.selector.stop());
    await w.selector.start();
    expect([...w.running]).toEqual(["b"]);
    expect(w.store.forgetCursor).not.toHaveBeenCalled();
  });

  it("starts fresh when the remembered relay was taken out of the configuration", async () => {
    const w = world("gone");
    stops.push(() => w.selector.stop());
    await w.selector.start();
    expect([...w.running]).toEqual(["a"]);
    expect(w.store.forgetCursor).toHaveBeenCalledWith("a");
    expect(w.onSwitched).toHaveBeenCalledWith(A);
  });

  it("follows a switch made by another replica, keeping that relay's cursor", async () => {
    const w = world();
    stops.push(() => w.selector.stop());
    await w.selector.start();
    w.state.active = "c";
    await w.selector.check();
    expect([...w.running]).toEqual(["c"]);
    expect(w.store.forgetCursor).not.toHaveBeenCalled();
  });

  it("resumes the relay used last after our own network was out, instead of a backup without the gap", async () => {
    const w = world();
    stops.push(() => w.selector.stop());
    await w.selector.start();
    w.idle.set("a", 90_000);
    for (const id of ["a", "b", "c"]) w.down.add(id);
    await w.selector.check();
    expect([...w.running]).toEqual([]);
    w.down.clear();
    w.store.forgetCursor.mockClear();
    await w.selector.check();
    expect([...w.running]).toEqual(["a"]);
    expect(w.store.forgetCursor).not.toHaveBeenCalled();
    expect(w.onSwitched).not.toHaveBeenCalled();
  });

  it("keeps trying when Redis was out at startup", async () => {
    const w = world("b");
    stops.push(() => w.selector.stop());
    w.state.redisDown = true;
    expect(await w.selector.start()).toBe(false);
    w.state.redisDown = false;
    await w.selector.check();
    expect([...w.running]).toEqual(["b"]);
  });

  it("remembers the relay it ends up on after the remembered one was removed", async () => {
    const w = world("gone");
    stops.push(() => w.selector.stop());
    w.store.forgetCursor.mockRejectedValue(new Error("redis hiccup"));
    await w.selector.start();
    expect([...w.running]).toEqual(["a"]);
    expect(w.state.active).toBe("a");
  });

  it("does not switch while Redis is out", async () => {
    const w = world();
    stops.push(() => w.selector.stop());
    await w.selector.start();
    w.idle.set("a", 90_000);
    w.state.redisDown = true;
    await w.selector.check();
    expect([...w.running]).toEqual(["a"]);
  });

  it("leaves nothing running when stopped in the middle of a switch", async () => {
    const w = world();
    await w.selector.start();
    w.idle.set("a", 90_000);
    let release = () => undefined as void;
    w.store.forgetCursor.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(undefined); }));
    const switching = w.selector.check();
    await vi.waitFor(() => expect(w.store.forgetCursor).toHaveBeenCalled());
    const stopping = w.selector.stop();
    release();
    await Promise.all([switching, stopping]);
    expect([...w.running]).toEqual([]);
  });

  it("runs beside PDS sources, which are always connected", async () => {
    const w = world();
    const pds: AtFirehoseSource = { id: "pds", url: "wss://pds.example", sourceType: "pds" };
    const kafka = {
      connect: vi.fn(async () => undefined), subscribe: vi.fn(async () => undefined), run: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined), disconnect: vi.fn(async () => undefined),
    };
    const runtime = new AtIngressRuntime({
      config: { brokers: ["localhost:9092"], clientId: "t", consumerGroupId: "t", rawTopic: "at.firehose.raw.v1", sources: [A, B, C, pds] },
      firehoseConsumer: w.consumer,
      relaySelector: w.selector,
      verifier: { handleRawEvent: vi.fn(async () => true) } as never,
      consumerFactory: () => kafka,
    });
    await runtime.start();
    expect([...w.running].sort()).toEqual(["a", "pds"]);
    await runtime.stop();
    expect([...w.running]).toEqual([]);
  });

  it("fails startup when no source can be reached", async () => {
    const w = world();
    for (const id of ["a", "b", "c"]) w.down.add(id);
    const kafka = {
      connect: vi.fn(async () => undefined), subscribe: vi.fn(async () => undefined), run: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined), disconnect: vi.fn(async () => undefined),
    };
    const runtime = new AtIngressRuntime({
      config: { brokers: ["localhost:9092"], clientId: "t", consumerGroupId: "t", rawTopic: "at.firehose.raw.v1", sources: [A, B, C] },
      firehoseConsumer: w.consumer,
      relaySelector: w.selector,
      verifier: { handleRawEvent: vi.fn(async () => true) } as never,
      consumerFactory: () => kafka,
    });
    await expect(runtime.start()).rejects.toThrow(/relay/);
    expect(kafka.disconnect).toHaveBeenCalled();
  });
});

describe("RedisAtRelayStore", () => {
  it("forgets the fenced cursor and the one from before the fence, unless a replica reads the relay", async () => {
    let owned = false;
    const redis = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => "OK"),
      eval: vi.fn(async (_script: string, _count: number, ..._keys: (string | number)[]) => (owned ? 0 : 1)),
    };
    const store = new RedisAtRelayStore(redis);
    await store.forgetCursor("relay-1");
    const keys = externalSyncFenceKeys("relay-1");
    expect(redis.eval.mock.calls.map((call) => call.slice(2))).toEqual([
      [keys.owner, keys.hot, keys.committed],
      ["at:firehose:consumer:relay-1:cursor:hot"],
      ["at:firehose:consumer:relay-1:cursor:committed"],
    ]);
    redis.eval.mockClear();
    owned = true;
    await store.forgetCursor("relay-1");
    expect(redis.eval).toHaveBeenCalledTimes(1);
  });
});

describe("DefaultAtFirehoseConsumer.idleMs", () => {
  it("does not count a Redis outage, but does count replicas taking turns at a dead relay", async () => {
    const source: AtFirehoseSource = { id: "dead", url: "ws://127.0.0.1:1", sourceType: "relay" };
    let mode: "owned" | "standby" | "redis-down" = "standby";
    let cursor = 1;
    const fence = {
      tryAcquire: vi.fn(async () => {
        if (mode === "redis-down") throw new Error("redis down");
        return mode === "owned" ? { token: "t" } : null;
      }),
      renew: vi.fn(async () => true), release: vi.fn(async () => undefined), getResumeCursor: vi.fn(async () => cursor),
      markAcknowledged: vi.fn(async () => undefined), commit: vi.fn(async () => undefined),
    };
    vi.spyOn(Math, "random").mockReturnValue(0);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    stops.push(async () => { vi.restoreAllMocks(); });
    const consumer = new DefaultAtFirehoseConsumer(
      {} as never, new InMemoryAtFirehoseCursorManager(), { publish: vi.fn() } as never, undefined, fence,
    );
    stops.push(() => consumer.stop("dead"));
    await consumer.start(source);
    const turn = async (next: typeof mode) => {
      mode = next;
      const seen = fence.tryAcquire.mock.calls.length;
      await vi.waitFor(() => expect(fence.tryAcquire.mock.calls.length).toBeGreaterThan(seen + 1), { timeout: 3_000 });
    };
    await turn("owned");
    const first = consumer.idleMs("dead");
    await turn("standby");
    expect(consumer.idleMs("dead")).toBe(0);
    await turn("owned");
    expect(consumer.idleMs("dead")).toBeGreaterThan(first + 700);
    cursor = 2;
    await turn("standby");
    await turn("owned");
    expect(consumer.idleMs("dead")).toBeLessThan(700);
    await turn("redis-down");
    expect(consumer.idleMs("dead")).toBeLessThan(400);
  }, 15_000);

  it("counts from the last usable frame, and not while another replica reads the source or the broker fails", async () => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const source: AtFirehoseSource = { id: "r", url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`, sourceType: "relay" };
    let owned = false;
    const fence = {
      tryAcquire: vi.fn(async () => (owned ? { token: "t" } : null)), renew: vi.fn(async () => true),
      release: vi.fn(async () => undefined), getResumeCursor: vi.fn(async () => null),
      markAcknowledged: vi.fn(async () => undefined), commit: vi.fn(async () => undefined),
    };
    const decoder = {
      decodeHeader: (frame: Uint8Array) => {
        if (frame[0] === 0) throw new Error("error frame");
        return { seq: frame[0]!, eventType: "#commit", did: "did:plc:x" };
      },
      decodeFull: () => null,
    };
    const publish = vi.fn(async () => undefined);
    const consumer = new DefaultAtFirehoseConsumer(
      decoder as never, new InMemoryAtFirehoseCursorManager(), { publish } as never, undefined, fence,
    );
    stops.push(async () => {
      await consumer.stop("r");
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    expect(consumer.idleMs("r")).toBe(Number.POSITIVE_INFINITY);
    await consumer.start(source);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(consumer.idleMs("r")).toBe(0);

    const connected = new Promise<import("ws").WebSocket>((resolve) => server.once("connection", (socket) => resolve(socket)));
    owned = true;
    const socket = await connected;
    await new Promise((resolve) => setTimeout(resolve, 150));
    const quiet = consumer.idleMs("r");
    expect(quiet).toBeGreaterThanOrEqual(100);
    socket.send(Buffer.from([5]));
    await vi.waitFor(() => expect(consumer.idleMs("r")).toBeLessThan(quiet), { interval: 5 });

    // A repeated old frame, then an error frame that ends the connection.
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.send(Buffer.from([4]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(consumer.idleMs("r")).toBeGreaterThanOrEqual(100);
    const again = new Promise<import("ws").WebSocket>((resolve) => server.once("connection", (next) => resolve(next)));
    socket.send(Buffer.from([0]));
    const second = await again;
    const before = consumer.idleMs("r");
    expect(before).toBeGreaterThanOrEqual(120);

    // Our broker failing is not the relay's fault.
    publish.mockRejectedValueOnce(new Error("broker down"));
    second.send(Buffer.from([6]));
    await vi.waitFor(() => expect(consumer.idleMs("r")).toBeLessThan(before), { interval: 5 });
  });
});
