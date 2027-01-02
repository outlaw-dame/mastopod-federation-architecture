import { afterEach, describe, expect, it, vi } from "vitest";
import type { Consumer, ConsumerRunConfig, EachBatchPayload } from "kafkajs";
import { followReader, forgetReaders, operatorAlertToPod, StreamReaderWatch, type OperatorAlert } from "./StreamReaderWatch.js";

const GROUP = "search-v1";
const TOPIC = "ap.firehose.v1";

/** A KafkaJS consumer whose events a test fires itself. */
function fakeConsumer() {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  let running: ConsumerRunConfig | undefined;
  const consumer = {
    events: { GROUP_JOIN: "join", END_BATCH_PROCESS: "end", DISCONNECT: "disconnect" },
    connect: vi.fn(async () => undefined),
    subscribe: vi.fn(async () => undefined),
    run: vi.fn(async (config: ConsumerRunConfig) => { running = config; }),
    on: (name: string, listener: (event: { payload: unknown }) => void) => { listeners.set(name, listener); return () => undefined; },
  } as unknown as Consumer;
  return {
    consumer,
    join: (partitions: number[]) => listeners.get("join")!({ payload: { memberAssignment: { [TOPIC]: partitions } } }),
    finished: (lastOffset: number, partition = 0) => listeners.get("end")!({ payload: { topic: TOPIC, partition, lastOffset: String(lastOffset) } }),
    /** Hands the reader's own code a batch, as KafkaJS does, and then says that it came back. */
    batch: async (first: number, last: number) => {
      await running!.eachBatch!({ batch: { topic: TOPIC, partition: 0, messages: [{ offset: String(first) }, { offset: String(last) }] }, resolveOffset: () => undefined } as unknown as EachBatchPayload);
      listeners.get("end")!({ payload: { topic: TOPIC, partition: 0, lastOffset: String(last) } });
    },
    disconnected: () => listeners.get("disconnect")!({ payload: null }),
  };
}

class FakeStore {
  readonly values = new Map<string, string>();
  async set(key: string, value: string, _mode: "EX", _seconds: number, condition: "NX" | "GET") {
    const before = this.values.get(key) ?? null;
    if (condition === "GET") {
      this.values.set(key, value);
      return before;
    }
    if (before !== null) return null;
    this.values.set(key, value);
    return "OK";
  }
  async get(key: string) { return this.values.get(key) ?? null; }
  async del(key: string) { return this.values.delete(key) ? 1 : 0; }
  async setex(key: string, _seconds: number, value: string) { this.values.set(key, value); return "OK"; }
}

/** Where the topic ends, what had arrived before the allowed delay, and the place the group saved. */
function setup(broker: { end: number; due: number; saved: number; members?: number; down?: boolean }, answer: () => Promise<boolean> = async () => true, store = new FakeStore()) {
  const alerts: OperatorAlert[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const onLag = vi.fn();
  const watch = new StreamReaderWatch({
    admin: () => ({
      connect: async () => { if (broker.down) throw new Error("no broker"); },
      disconnect: async () => undefined,
      describeGroups: async (ids: string[]) => ({ groups: ids.map((groupId) => ({ groupId, members: Array.from({ length: broker.members ?? 1 }) })) }),
      fetchOffsets: async ({ groupId }: { groupId: string }) => groupId === "gone" ? Promise.reject(new Error("no such topic")) : [{ topic: TOPIC, partitions: [{ partition: 0, offset: String(broker.saved), metadata: null }] }],
      fetchTopicOffsets: async () => [{ partition: 0, offset: String(broker.end), high: String(broker.end), low: "0" }],
      fetchTopicOffsetsByTimestamp: async () => [{ partition: 0, offset: String(broker.due) }],
    }) as never,
    store,
    alert: async (alert) => { const sent = await answer(); alerts.push(alert); return sent; },
    logger,
    onLag,
  });
  return { watch, alerts, logger, store, onLag, broker };
}

async function reading(groupId = GROUP) {
  const fake = fakeConsumer();
  followReader(groupId, fake.consumer);
  await fake.consumer.connect();
  await fake.consumer.subscribe({ topic: TOPIC });
  fake.join([0]);
  return fake;
}

describe("StreamReaderWatch", () => {
  afterEach(forgetReaders);

  it("says nothing of a reader that keeps up, and counts what waits", async () => {
    await reading();
    const { watch, alerts, onLag } = setup({ end: 120, due: 100, saved: 110 });
    await watch.check();
    await watch.check();
    expect(alerts).toEqual([]);
    expect(onLag).toHaveBeenLastCalledWith({ group: GROUP, topic: TOPIC, partition: "0" }, 10);
  });

  it("tells once about a reader that is behind at two checks in a row", async () => {
    await reading();
    const { watch, alerts, logger } = setup({ end: 5_000, due: 4_000, saved: 1_000 });
    await watch.check();
    expect(alerts).toEqual([]);
    await watch.check();
    await watch.check();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.lines[0]).toBe(`${GROUP} has not read messages on ${TOPIC} that are over 15 minutes old. 4,000 are waiting.`);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  it("doesn't count messages of a quiet topic that were read and not saved yet", async () => {
    const fake = await reading();
    fake.finished(1_009);
    const { watch, alerts } = setup({ end: 1_010, due: 1_010, saved: 1_000 });
    await watch.check();
    await watch.check();
    expect(alerts).toEqual([]);
  });

  it("goes by what a reader finished with, not by the batches it was handed", async () => {
    const fake = await reading();
    let finished = 1;
    await fake.consumer.run({ eachBatchAutoResolve: false, eachBatch: async ({ batch, resolveOffset }) => {
      for (const message of batch.messages.slice(0, finished)) resolveOffset(message.offset);
    } });
    const { watch, alerts } = setup({ end: 1_010, due: 1_010, saved: 1_000 });
    await fake.batch(1_000, 1_009);
    await watch.check();
    await watch.check();
    expect(alerts).toHaveLength(1);
    finished = 2;
    await fake.batch(1_001, 1_009);
    await watch.check();
    expect(alerts.at(-1)!.lines).toEqual([`${GROUP} is reading again.`]);
  });

  it("leaves a partition to the other sidecar that holds it, and looks at it once nobody does", async () => {
    const fake = await reading();
    fake.disconnected();
    const { watch, alerts, broker } = setup({ end: 50, due: 50, saved: 10, members: 1 });
    await watch.check();
    await watch.check();
    expect(alerts).toEqual([]);
    broker.members = 0;
    await watch.check();
    await watch.check();
    expect(alerts).toHaveLength(1);
  });

  it("doesn't count what a topic held before a reader that saved nothing was first seen", async () => {
    await reading();
    const { watch, alerts, broker } = setup({ end: 900, due: 900, saved: -1 });
    await watch.check();
    await watch.check();
    expect(alerts).toEqual([]);
    broker.end = broker.due = 905;
    await watch.check();
    await watch.check();
    expect(alerts).toHaveLength(1);
  });

  it("tells when a reader could not start", async () => {
    const { consumer } = fakeConsumer();
    followReader(GROUP, consumer);
    await consumer.connect();
    const { watch, alerts } = setup({ end: 0, due: 0, saved: 0 });
    await watch.check();
    await watch.check();
    expect(alerts[0]!.lines[0]).toBe(`${GROUP} could not start reading.`);
  });

  it("says when a reported reader reads again, and not twice", async () => {
    await reading();
    const { watch, alerts, broker } = setup({ end: 5_000, due: 4_000, saved: 1_000 });
    await watch.check();
    await watch.check();
    broker.saved = 5_000;
    await watch.check();
    await watch.check();
    expect(alerts.map((alert) => alert.title)).toEqual(["A service stopped reading from Redpanda", "Redpanda's readers are working again"]);
    expect(alerts[1]!.lines).toEqual([`${GROUP} is reading again.`]);
  });

  it("has one sidecar say that a reader recovered when several see it at once", async () => {
    await reading();
    const store = new FakeStore();
    const first = setup({ end: 5_000, due: 4_000, saved: 1_000 }, undefined, store);
    await first.watch.check();
    await first.watch.check();
    first.broker.saved = 5_000;
    const second = setup({ end: 5_000, due: 4_000, saved: 5_000 }, undefined, store);
    await Promise.all([first.watch.check(), second.watch.check()]);
    expect(first.alerts.length + second.alerts.length).toBe(2);
  });

  it("still looks at the other readers when one can't be looked at", async () => {
    await reading("gone");
    await reading();
    const { watch, alerts } = setup({ end: 5_000, due: 4_000, saved: 1_000 });
    await watch.check();
    await watch.check();
    await watch.check();
    expect(alerts.map((alert) => alert.title)).toEqual(["A service stopped reading from Redpanda"]);
  });

  it("says it at the next check when the recovery could not be passed on", async () => {
    await reading();
    const answer = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("Pod down")).mockResolvedValue(true);
    const { watch, alerts, broker } = setup({ end: 5_000, due: 4_000, saved: 1_000 }, answer);
    await watch.check();
    await watch.check();
    broker.saved = 5_000;
    await watch.check();
    expect(alerts).toHaveLength(1);
    await watch.check();
    await watch.check();
    expect(alerts.map((alert) => alert.title)).toEqual(["A service stopped reading from Redpanda", "Redpanda's readers are working again"]);
  });

  it("tries again at the next check when the alert could not be passed on", async () => {
    await reading();
    const answer = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(new Error("Pod down")).mockResolvedValue(true);
    const { watch, alerts } = setup({ end: 5_000, due: 4_000, saved: 1_000 }, answer);
    await watch.check();
    await watch.check();
    expect(alerts).toEqual([]);
    await watch.check();
    expect(alerts).toHaveLength(1);
  });

  it("tells when Redpanda doesn't answer three checks in a row", async () => {
    await reading();
    const { watch, alerts, broker } = setup({ end: 1, due: 1, saved: 1, down: true });
    await watch.check();
    await watch.check();
    expect(alerts).toEqual([]);
    await watch.check();
    await watch.check();
    expect(alerts.map((alert) => alert.title)).toEqual(["Redpanda can't be reached"]);
    broker.down = false;
    await watch.check();
    expect(alerts[1]!.lines).toEqual(["Redpanda answers again."]);
  });
});

describe("operatorAlertToPod", () => {
  const alert = { title: "A title", lines: ["A line"] };

  it("posts the alert with the token and passes on whether it was mailed", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ sent: false }), { status: 200 }));
    const send = operatorAlertToPod({ podUrl: "http://pod.internal:3000/", token: "a-token", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await send(alert)).toBe(false);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://pod.internal:3000/api/internal/operator-alerts");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer a-token");
    expect(JSON.parse(String(init.body))).toEqual(alert);
  });

  it("fails on an error answer", async () => {
    const send = operatorAlertToPod({ podUrl: "http://pod.internal", token: "t", fetchImpl: (async () => new Response("", { status: 500 })) as unknown as typeof fetch });
    await expect(send(alert)).rejects.toThrow("500");
  });
});
