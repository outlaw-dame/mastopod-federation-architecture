import { describe, expect, it, vi } from "vitest";
import { AtIngressRuntime } from "../ingress/AtIngressRuntime.js";

describe("AtIngressRuntime", () => {
  it("starts raw-topic consumption and boots configured firehose sources", async () => {
    const consumer = createMockConsumer();
    const firehoseConsumer = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const verifier = {
      handleRawEvent: vi.fn().mockResolvedValue(true),
    };

    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"],
        clientId: "at-ingress-runtime-test",
        consumerGroupId: "at-ingress-runtime-test",
        rawTopic: "at.firehose.raw.v1",
        sources: [
          {
            id: "relay-main",
            url: "wss://relay.example",
            sourceType: "relay",
          },
        ],
      },
      firehoseConsumer,
      verifier,
      consumerFactory: () => consumer,
    });

    await runtime.start();

    expect(consumer.subscribe).toHaveBeenCalledWith({ topic: "at.firehose.raw.v1" });
    expect(firehoseConsumer.start).toHaveBeenCalledWith({
      id: "relay-main",
      url: "wss://relay.example",
      sourceType: "relay",
    });
  });

  it("keeps running the sources that connected when another is down, and retries that one", async () => {
    const consumer = createMockConsumer();
    let blackskyUp = false;
    const firehoseConsumer = {
      start: vi.fn(async (source: { id: string }) => {
        if (source.id === "blacksky" && !blackskyUp) throw new Error("relay down");
      }),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "t", consumerGroupId: "t", rawTopic: "at.firehose.raw.v1",
        sources: [
          { id: "bluesky", url: "wss://bsky.network", sourceType: "relay" },
          { id: "blacksky", url: "wss://atproto.africa", sourceType: "relay" },
        ],
      },
      firehoseConsumer,
      verifier: { handleRawEvent: vi.fn().mockResolvedValue(true) },
      consumerFactory: () => consumer,
      sourceRetryBaseDelayMs: 5,
      sourceRetryMaxDelayMs: 5,
    });

    await runtime.start();
    expect(consumer.stop).not.toHaveBeenCalled();
    blackskyUp = true;
    await vi.waitFor(() => {
      expect(firehoseConsumer.start.mock.calls.filter((c) => c[0].id === "blacksky").length).toBeGreaterThanOrEqual(2);
    });
    await runtime.stop();
    // Both sources were running, so both are stopped.
    expect(firehoseConsumer.stop.mock.calls.map((c) => c[0]).sort()).toEqual(["blacksky", "bluesky"]);
  });

  it("fails startup and leaves nothing running when no source connects", async () => {
    const consumer = createMockConsumer();
    const firehoseConsumer = {
      start: vi.fn().mockRejectedValue(new Error("all relays down")),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "t", consumerGroupId: "t", rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "only", url: "wss://bsky.network", sourceType: "relay" }],
      },
      firehoseConsumer,
      verifier: { handleRawEvent: vi.fn().mockResolvedValue(true) },
      consumerFactory: () => consumer,
    });
    await expect(runtime.start()).rejects.toThrow("all relays down");
    expect(consumer.stop).toHaveBeenCalledTimes(1);
    expect(consumer.disconnect).toHaveBeenCalledTimes(1);
  });

  it("commits malformed raw JSON without trapping the Kafka partition",async()=>{
    const consumer=createMockConsumer();
    const verifier={handleRawEvent:vi.fn().mockResolvedValue(true)};
    const runtime=new AtIngressRuntime({
      config:{ brokers:["localhost:9092"],clientId:"test",
        consumerGroupId:"test",rawTopic:"at.firehose.raw.v1",
        sources:[{id:"configured",url:"wss://relay.example",sourceType:"relay"}],
      },
      firehoseConsumer:{start:vi.fn().mockResolvedValue(undefined),
        stop:vi.fn().mockResolvedValue(undefined)},
      verifier,
      consumerFactory:()=>consumer,
    });
    await runtime.start();
    const runConfig=consumer.run.mock.calls[0]?.[0] as {
      eachBatch:(payload:unknown)=>Promise<void>,
    };
    const resolveOffset=vi.fn(),heartbeat=vi.fn(async()=>undefined),
      commitOffsetsIfNecessary=vi.fn(async()=>undefined);
    await runConfig.eachBatch({
      batch:{topic:"at.firehose.raw.v1",messages:[
        {offset:"0",value:Buffer.from("{invalid-json")},
      ]},
      resolveOffset,heartbeat,commitOffsetsIfNecessary,
      isRunning:()=>true,isStale:()=>false,
    });
    expect(resolveOffset).toHaveBeenCalledWith("0");
    expect(heartbeat).toHaveBeenCalledTimes(1);
    expect(commitOffsetsIfNecessary).toHaveBeenCalledTimes(1);
    expect(verifier.handleRawEvent).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("runs with a commit policy that persists resolved offsets", async () => {
    const consumer = createMockConsumer();
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test", consumerGroupId: "test",
        rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "configured", url: "wss://relay.example", sourceType: "relay" }],
      },
      firehoseConsumer: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
      verifier: { handleRawEvent: vi.fn().mockResolvedValue(true) },
      consumerFactory: () => consumer,
    });
    await runtime.start();
    // Without an interval or threshold KafkaJS never commits from
    // commitOffsetsIfNecessary() when autoCommit is false.
    expect(consumer.run.mock.calls[0]?.[0]).toMatchObject({
      autoCommit: false,
      autoCommitInterval: expect.any(Number),
      autoCommitThreshold: expect.any(Number),
    });
    await runtime.stop();
  });

  it("retries a frame the verifier could not handle in place, then moves on", async () => {
    const consumer = createMockConsumer();
    const verifier = {
      handleRawEvent: vi.fn()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error("redis down"))
        .mockResolvedValue(true),
    };
    const sleeps: number[] = [];
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test", consumerGroupId: "test",
        rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "configured", url: "wss://relay.example", sourceType: "relay" }],
      },
      firehoseConsumer: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
      verifier,
      consumerFactory: () => consumer,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 1_000,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    await runtime.start();
    const runConfig = consumer.run.mock.calls[0]?.[0] as { eachBatch: (payload: unknown) => Promise<void> };
    // Both frames are from one repo, so they run in order.
    const frame = (seq: number) => Buffer.from(JSON.stringify({
      seq, source: "wss://relay.example", eventType: "#commit", did: "did:plc:samerepo",
      receivedAt: "2026-12-05T00:00:00Z", rawCborBase64: "AQID",
    }));
    const resolveOffset = vi.fn();
    const heartbeat = vi.fn(async () => undefined);
    await runConfig.eachBatch({
      batch: { topic: "at.firehose.raw.v1", partition: 0, messages: [
        { offset: "7", value: frame(7) },
        { offset: "8", value: frame(8) },
      ] },
      resolveOffset, heartbeat, commitOffsetsIfNecessary: vi.fn(async () => undefined),
      isRunning: () => true, isStale: () => false,
    });
    expect(verifier.handleRawEvent).toHaveBeenCalledTimes(4);
    expect(resolveOffset.mock.calls.map((c) => c[0])).toEqual(["7", "8"]);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(80);
    expect(sleeps[0]).toBeLessThanOrEqual(100);
    expect(sleeps[1]).toBeGreaterThanOrEqual(160);
    expect(sleeps[1]).toBeLessThanOrEqual(200);
    await runtime.stop();
  });

  it("verifies different repos side by side and keeps each repo in order", async () => {
    const consumer = createMockConsumer();
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const verifier = {
      handleRawEvent: vi.fn(async (envelope: { did?: string | null; seq: number }) => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(`start ${envelope.did} ${envelope.seq}`);
        await new Promise<void>((resolve) => releases.push(resolve));
        order.push(`end ${envelope.did} ${envelope.seq}`);
        active -= 1;
        return true;
      }),
    };
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test", consumerGroupId: "test",
        rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "configured", url: "wss://relay.example", sourceType: "relay" }],
        verifyConcurrency: 8,
      },
      firehoseConsumer: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
      verifier,
      consumerFactory: () => consumer,
    });
    await runtime.start();
    const runConfig = consumer.run.mock.calls[0]?.[0] as { eachBatch: (payload: unknown) => Promise<void> };
    const frame = (seq: number, did: string) => Buffer.from(JSON.stringify({
      seq, did, source: "wss://relay.example", eventType: "#commit",
      receivedAt: "2026-12-05T00:00:00Z", rawCborBase64: "AQID",
    }));
    const resolveOffset = vi.fn();
    const batchDone = runConfig.eachBatch({
      batch: { topic: "at.firehose.raw.v1", partition: 0, messages: [
        { offset: "1", value: frame(1, "did:plc:a") },
        { offset: "2", value: frame(2, "did:plc:b") },
        { offset: "3", value: frame(3, "did:plc:a") },
        { offset: "4", value: frame(4, "did:plc:c") },
      ] },
      resolveOffset, heartbeat: vi.fn(async () => undefined), commitOffsetsIfNecessary: vi.fn(async () => undefined),
      isRunning: () => true, isStale: () => false,
    });
    // a, b and c start together; a's second frame waits for its first.
    await vi.waitFor(() => expect(active).toBe(3));
    expect(order).not.toContain("start did:plc:a 3");
    // Finishing b and c first must not commit past a's unfinished frame.
    releases[1]!(); releases[2]!();
    await vi.waitFor(() => expect(active).toBe(1));
    expect(resolveOffset).not.toHaveBeenCalled();
    releases[0]!();
    await vi.waitFor(() => expect(order).toContain("start did:plc:a 3"));
    releases[3]!();
    await batchDone;
    expect(peak).toBe(3);
    expect(order.indexOf("end did:plc:a 1")).toBeLessThan(order.indexOf("start did:plc:a 3"));
    expect(resolveOffset.mock.calls.at(-1)?.[0]).toBe("4");
    await runtime.stop();
  });

  it("waits for every running lane before leaving a batch that failed part way", async () => {
    const consumer = createMockConsumer();
    let finished = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const verifier = {
      handleRawEvent: vi.fn(async () => { await gate; finished += 1; return true; }),
    };
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test", consumerGroupId: "test",
        rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "configured", url: "wss://relay.example", sourceType: "relay" }],
      },
      firehoseConsumer: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
      verifier,
      consumerFactory: () => consumer,
    });
    await runtime.start();
    const runConfig = consumer.run.mock.calls[0]?.[0] as { eachBatch: (payload: unknown) => Promise<void> };
    const messages = Array.from({ length: 100 }, (_, i) => ({
      offset: String(i),
      value: Buffer.from(JSON.stringify({
        seq: i, did: `did:plc:repo${i % 4}`, source: "wss://relay.example", eventType: "#commit",
        receivedAt: "2026-12-05T00:00:00Z", rawCborBase64: "AQID",
      })),
    }));
    // The periodic commit fails mid-batch, as it does during a rebalance.
    const commitOffsetsIfNecessary = vi.fn(async () => { throw new Error("NOT_COORDINATOR"); });
    const batchDone = runConfig.eachBatch({
      batch: { topic: "at.firehose.raw.v1", partition: 0, messages },
      resolveOffset: vi.fn(), heartbeat: vi.fn(async () => undefined), commitOffsetsIfNecessary,
      isRunning: () => true, isStale: () => false,
    }).then(() => "resolved", (error: Error) => error.message);
    let left = false;
    void batchDone.then(() => { left = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).toBe(0);
    // The batch must not hand back control while lanes are still running.
    expect(left).toBe(false);
    release();
    expect(await batchDone).toBe("NOT_COORDINATOR");
    // Nothing still running once the batch has given up.
    const settled = finished;
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).toBe(settled);
    await runtime.stop();
  });

  it("stops retrying without resolving the offset when the consumer is stopping", async () => {
    const consumer = createMockConsumer();
    const verifier = { handleRawEvent: vi.fn().mockResolvedValue(false) };
    let running = true;
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test", consumerGroupId: "test",
        rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "configured", url: "wss://relay.example", sourceType: "relay" }],
      },
      firehoseConsumer: { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined) },
      verifier,
      consumerFactory: () => consumer,
      sleep: async () => { running = false; },
    });
    await runtime.start();
    const runConfig = consumer.run.mock.calls[0]?.[0] as { eachBatch: (payload: unknown) => Promise<void> };
    const resolveOffset = vi.fn();
    await runConfig.eachBatch({
      batch: { topic: "at.firehose.raw.v1", partition: 0, messages: [{ offset: "3", value: Buffer.from(JSON.stringify({
        seq: 3, source: "wss://relay.example", eventType: "#commit",
        receivedAt: "2026-12-05T00:00:00Z", rawCborBase64: "AQID",
      })) }] },
      resolveOffset, heartbeat: vi.fn(async () => undefined), commitOffsetsIfNecessary: vi.fn(async () => undefined),
      isRunning: () => running, isStale: () => false,
    });
    // No further attempt once the consumer is stopping.
    expect(verifier.handleRawEvent).toHaveBeenCalledTimes(1);
    expect(resolveOffset).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("returns verifier decisions for raw envelopes and drops malformed payloads safely", async () => {
    const verifier = {
      handleRawEvent: vi.fn().mockResolvedValue(false),
    };

    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"],
        clientId: "at-ingress-runtime-test",
        consumerGroupId: "at-ingress-runtime-test",
        rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "configured", url: "wss://relay.example", sourceType: "relay" }],
      },
      firehoseConsumer: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
      },
      verifier,
      consumerFactory: () => createMockConsumer(),
    });

    await expect(
      runtime.handleRawEnvelope({
        seq: 1,
        source: "wss://relay.example",
        eventType: "#commit",
        receivedAt: "2026-04-03T12:00:00.000Z",
        rawCborBase64: "AQID",
      }),
    ).resolves.toBe(false);

    await expect(runtime.handleRawEnvelope({ malformed: true })).resolves.toBe(true);
    await expect(runtime.handleRawEnvelope({
      seq: 2, source: "wss://unauthorized.example",
      eventType: "#commit", receivedAt: "2026-04-03T12:00:00Z",
      rawCborBase64: "AQID",
    })).resolves.toBe(true);
    await expect(runtime.handleRawEnvelope({
      seq: Number.MAX_SAFE_INTEGER + 1, source: "wss://relay.example",
      eventType: "#commit", receivedAt: "2026-04-03T12:00:00Z",
      rawCborBase64: "AQID",
    })).resolves.toBe(true);
    await expect(runtime.handleRawEnvelope({
      seq: -1, source: "wss://relay.example",
      eventType: "#info", receivedAt: "2026-04-03T12:00:00Z",
      rawCborBase64: "AQID",
    })).resolves.toBe(true);
    expect(verifier.handleRawEvent).toHaveBeenCalledTimes(1);
  });
});

function createMockConsumer() {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
    run: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
}

describe("AtIngressRuntime stop", () => {
  it("begins stopping every source at once so one stalled source cannot keep another ingesting", async () => {
    const broker = {
      connect: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockResolvedValue(undefined),
      run: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    let releaseFirst: (() => void) | undefined;
    const firehoseConsumer = {
      start: vi.fn(async () => undefined),
      stop: vi.fn((sourceId: string) => sourceId === "first"
        ? new Promise<void>((resolve) => { releaseFirst = resolve; })
        : Promise.resolve()),
    };
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test",
        consumerGroupId: "test", rawTopic: "at.firehose.raw.v1",
        sources: [
          { id: "first", url: "wss://one.example.test", sourceType: "relay" },
          { id: "second", url: "wss://two.example.test", sourceType: "relay" },
        ],
      },
      firehoseConsumer,
      verifier: { handleRawEvent: vi.fn().mockResolvedValue(true) },
      consumerFactory: () => broker,
    });
    await runtime.start();

    const stopping = runtime.stop();
    // Both source stops were requested synchronously, while "first" stalls.
    expect(firehoseConsumer.stop).toHaveBeenCalledWith("first");
    expect(firehoseConsumer.stop).toHaveBeenCalledWith("second");
    releaseFirst?.();
    await stopping;
    expect(broker.stop).toHaveBeenCalledOnce();
    expect(broker.disconnect).toHaveBeenCalledOnce();
  });

  it("still stops the raw-topic consumer and reports a failed source stop", async () => {
    const broker = {
      connect: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockResolvedValue(undefined),
      run: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    const runtime = new AtIngressRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "test",
        consumerGroupId: "test", rawTopic: "at.firehose.raw.v1",
        sources: [{ id: "only", url: "wss://one.example.test", sourceType: "relay" }],
      },
      firehoseConsumer: {
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => { throw new Error("checkpoint flush failed"); }),
      },
      verifier: { handleRawEvent: vi.fn().mockResolvedValue(true) },
      consumerFactory: () => broker,
    });
    await runtime.start();

    await expect(runtime.stop()).rejects.toThrow("checkpoint flush failed");
    expect(broker.stop).toHaveBeenCalledOnce();
    expect(broker.disconnect).toHaveBeenCalledOnce();
  });
});
