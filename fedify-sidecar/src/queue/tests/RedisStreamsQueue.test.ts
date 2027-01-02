vi.mock("../../utils/logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../delivery/outbound-delivery-claims.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../delivery/outbound-delivery-claims.js")>()),
  migrateLegacyCompletedDeliveryMarkers: vi.fn().mockResolvedValue(0),
}));
import { migrateLegacyCompletedDeliveryMarkers } from "../../delivery/outbound-delivery-claims.js";

type FakeRedisClient = {
  connect: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  isOpen: boolean;
  quit: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  xGroupCreate: ReturnType<typeof vi.fn>;
  xInfoGroups: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
  xPending: ReturnType<typeof vi.fn>;
  xLen: ReturnType<typeof vi.fn>;
  xAutoClaim: ReturnType<typeof vi.fn>;
  xReadGroup: ReturnType<typeof vi.fn>;
};

const fakeClients: FakeRedisClient[] = [];

vi.mock("redis", () => ({
  createClient: vi.fn(() => {
    const client = fakeClients.shift();
    if (!client) {
      throw new Error("No fake Redis client available for test");
    }
    return client;
  }),
}));

import { RedisStreamsQueue, nextAutoClaimCursor } from "../sidecar-redis-queue.js";

/** Redis eval double: admission appends return one ID per record. */
function fakeEval(): ReturnType<typeof vi.fn> {
  return vi.fn(async (script: string, options: { keys: string[]; arguments: string[] }) => {
    if (script.includes("ids[i] = redis.call('XADD'")) {
      return Array.from({ length: Number(options.arguments[1]) }, (_, index) => `${index + 1}-0`);
    }
    if (script.includes("'XINFO', 'GROUPS'")) return [0, ""];
    return 1;
  });
}

function makeClient(overrides: Partial<FakeRedisClient> = {}): FakeRedisClient {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
    isOpen: true,
    quit: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    xGroupCreate: vi.fn().mockResolvedValue("OK"),
    xInfoGroups: vi.fn().mockResolvedValue([{ name: "sidecar-workers" }]),
    eval: fakeEval(),
    xPending: vi.fn().mockResolvedValue({ pending: 0 }),
    xLen: vi.fn().mockResolvedValue(0),
    xAutoClaim: vi.fn().mockResolvedValue({ messages: [] }),
    xReadGroup: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

describe("RedisStreamsQueue", () => {
  beforeEach(() => {
    fakeClients.length = 0;
  });

  it.each([
    { inbound: false, outbound: false, outboxIntent: false, originReconciliation: false },
    { inbound: true, outbound: false, outboxIntent: true, originReconciliation: false },
    { inbound: false, outbound: true, outboxIntent: false, originReconciliation: true },
  ])("connects and closes only selected blocking readers while preserving all queue groups", async lanes => {
    const clients = Array.from({ length: 5 }, () => makeClient());
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue({ consumerLanes: lanes });
    try {
      for (let cycle = 1; cycle <= 2; cycle++) {
        await queue.connect();
        expect(clients[0]!.connect).toHaveBeenCalledTimes(cycle);
        expect(clients[0]!.xInfoGroups).toHaveBeenCalledTimes(cycle * 4);
        await queue.getMetrics();
        expect(clients[0]!.xLen).toHaveBeenCalledTimes(cycle * 8);
        const methods = [
          [lanes.inbound, () => queue.consumeInbound()[Symbol.asyncIterator]().next()],
          [lanes.outbound, () => queue.consumeOutbound()[Symbol.asyncIterator]().next()],
          [lanes.outboxIntent, () => queue.consumeOutboxIntents()[Symbol.asyncIterator]().next()],
          [lanes.originReconciliation, () => queue.consumeOriginReconciliation()[Symbol.asyncIterator]().next()],
        ] as const;
        for (const [idx, [enabled, read]] of methods.entries()) {
          const client = clients[idx + 1]!;
          expect(client.connect).toHaveBeenCalledTimes(enabled ? cycle : 0);
          if (!enabled) {
            await expect(read()).rejects.toThrow("Queue consumer lane disabled:");
            expect(client.xAutoClaim).not.toHaveBeenCalled();
            expect(client.xReadGroup).not.toHaveBeenCalled();
          }
        }
        await queue.disconnect();
        expect(clients[0]!.quit).toHaveBeenCalledTimes(cycle);
        for (const [idx, [enabled]] of methods.entries()) {
          expect(clients[idx + 1]!.quit).toHaveBeenCalledTimes(enabled ? cycle : 0);
        }
      }
    } finally {
      await queue.disconnect();
    }
  });

  it.each(["inbound", "outbound", "outboxIntent", "originReconciliation"] as const)("reports the actual %s blocking reader and fences late poll settlement", async lane => {
    let entered!: () => void;
    let release!: () => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const clients = Array.from({ length: 5 }, () => makeClient());
    const index = ["inbound", "outbound", "outboxIntent", "originReconciliation"].indexOf(lane) + 1;
    clients[index]!.xReadGroup.mockImplementation(async () => {
      entered();
      await gate;
      return [];
    });
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    await queue.connect();
    const consume = {
      inbound: () => queue.consumeInbound(), outbound: () => queue.consumeOutbound(),
      outboxIntent: () => queue.consumeOutboxIntents(), originReconciliation: () => queue.consumeOriginReconciliation(),
    }[lane]();
    const iterator = consume[Symbol.asyncIterator]();
    const next = iterator.next();
    try {
      await reading;
      expect(queue.getConsumerProgress()[lane]).toMatchObject({ phase: "polling", operation: "read", stalledPoll: false });
      await queue.disconnect();
      expect(queue.getConsumerProgress()[lane].phase).toBe("stopped");
      release();
      expect((await next).done).toBe(true);
      expect(queue.getConsumerProgress()[lane]).toMatchObject({ phase: "stopped", lastSuccessfulPollAgeMs: null });
    } finally {
      release();
      await queue.disconnect();
      await next;
      await iterator.return?.();
    }
  });

  it("issues all eight queue gauges together and preserves their individual values", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const xLen = vi.fn(async () => {
      const value = ++calls;
      await gate;
      return value;
    });
    const command = makeClient({ xLen });
    fakeClients.push(command, ...Array.from({ length: 4 }, () => makeClient()));
    const queue = new RedisStreamsQueue();
    await queue.connect();
    const reading = queue.getMetrics();
    try {
      expect(xLen).toHaveBeenCalledTimes(8);
    } finally {
      release();
      try {
        expect(await reading).toEqual({
          inboundQueueLength: 1, outboundQueueLength: 2,
          outboxIntentQueueLength: 3, originReconcileQueueLength: 4,
          dlqInboundLength: 5, dlqOutboundLength: 6,
          dlqOutboxIntentLength: 7, dlqOriginReconcileLength: 8,
        });
      } finally {
        await queue.disconnect();
      }
    }
  });

  it("gives simultaneous queue instances unique consumer identities and respects explicit IDs", async () => {
    const fields = {
      envelopeId:"fixture",method:"POST",path:"/inbox",headers:"{}",body:"{}",
      remoteIp:"127.0.0.1",receivedAt:"1",attempt:"0",notBeforeMs:"0",verification:"",
    };
    const inboundClients = Array.from({ length: 3 }, () => makeClient({
      xAutoClaim: vi.fn().mockResolvedValue({ nextId: "0-0", messages: [["1-0", fields]] }),
    }));
    for (const inbound of inboundClients) fakeClients.push(makeClient(), inbound, makeClient(), makeClient(), makeClient());
    const clock = vi.spyOn(Date, "now").mockReturnValue(123456);
    let queues: RedisStreamsQueue[];
    try {
      queues = [new RedisStreamsQueue(), new RedisStreamsQueue(), new RedisStreamsQueue({ consumerId: "explicit-worker" })];
    } finally { clock.mockRestore(); }
    try {
      await Promise.all(queues.map(queue => queue.connect()));
      for (const queue of queues) {
        const iterator = queue.consumeInbound()[Symbol.asyncIterator]();
        try { expect((await iterator.next()).value?.messageId).toBe("1-0"); }
        finally { await iterator.return?.(); }
      }
      const ids = inboundClients.map(client => client.xAutoClaim.mock.calls[0]?.[2]);
      expect(ids[0]).toMatch(/^worker-\d+-[a-f0-9-]{36}$/);
      expect(ids[1]).toMatch(/^worker-\d+-[a-f0-9-]{36}$/);
      expect(ids[0]).not.toBe(ids[1]);
      expect(ids[2]).toBe("explicit-worker");
    } finally {
      await Promise.all(queues.map(queue => queue.disconnect()));
    }
  });

  it("serializes the complete six-client production lifecycle and migration", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const migration = vi.mocked(migrateLegacyCompletedDeliveryMarkers);
    migration.mockClear();
    let release!: () => void;
    let entered!: () => void;
    const quitting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const core = Array.from({ length: 5 }, () => makeClient());
    const delayed = makeClient({ isOpen: false });
    delayed.connect.mockImplementation(async () => { delayed.isOpen = true; });
    delayed.quit.mockImplementationOnce(async () => {
      delayed.isOpen = false;
      entered();
      await gate;
    }).mockImplementation(async () => { delayed.isOpen = false; });
    fakeClients.push(...core, delayed);
    const queue = new RedisStreamsQueue();
    try {
      const start = queue.connect();
      expect(queue.connect()).toBe(start);
      await start;
      await queue.connect();
      expect(migration).toHaveBeenCalledTimes(1);
      expect(delayed.connect).toHaveBeenCalledTimes(1);
      const close = queue.disconnect();
      await quitting;
      const reopen = queue.connect();
      expect(queue.connect()).toBe(reopen);
      await Promise.resolve();
      expect(delayed.connect).toHaveBeenCalledTimes(1);
      for (const client of core) expect(client.connect).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([close, reopen]);
      expect(migration).toHaveBeenCalledTimes(2);
      expect(delayed.connect).toHaveBeenCalledTimes(2);
      for (const client of core) expect(client.connect).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await queue.disconnect();
      vi.unstubAllEnvs();
    }
  });

  it("still closes the core sockets if the delayed-client QUIT fails", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const core = Array.from({ length: 5 }, () => makeClient());
    const delayed = makeClient({ isOpen: false });
    delayed.connect.mockImplementation(async () => { delayed.isOpen = true; });
    const failure = Error("delayed quit failed");
    delayed.quit.mockRejectedValueOnce(failure);
    delayed.destroy.mockImplementation(() => { delayed.isOpen = false; });
    fakeClients.push(...core, delayed);
    const queue = new RedisStreamsQueue();
    try {
      await queue.connect();
      await expect(queue.disconnect()).rejects.toBe(failure);
      for (const client of core) expect(client.quit).toHaveBeenCalledTimes(1);
      expect(delayed.destroy).toHaveBeenCalledTimes(1);
      await expect(queue.consumeInbound()[Symbol.asyncIterator]().next()).rejects.toThrow("Queue not connected");
    } finally {
      await queue.disconnect();
      vi.unstubAllEnvs();
    }
  });

  it("coalesces concurrent connects before touching shared sockets", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const clients = [makeClient({ connect: vi.fn(() => gate) }), makeClient(), makeClient(), makeClient(), makeClient()];
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    const first = queue.connect();
    const second = queue.connect();
    expect(second).toBe(first);
    await Promise.resolve();
    for (const client of clients) expect(client.connect).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    for (const client of clients) expect(client.destroy).not.toHaveBeenCalled();
    await queue.disconnect();
  });

  it("does not reopen sockets until all earlier QUIT replies settle", async () => {
    let release!: () => void;
    let entered!: () => void;
    const quitting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const clients = [makeClient({ quit: vi.fn(() => { entered(); return gate; }) }), makeClient(), makeClient(), makeClient(), makeClient()];
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    await queue.connect();
    const close = queue.disconnect();
    expect(queue.disconnect()).toBe(close);
    await quitting;
    const reopen = queue.connect();
    expect(queue.connect()).toBe(reopen);
    await Promise.resolve();
    for (const client of clients) expect(client.connect).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([close, reopen]);
    for (const client of clients) expect(client.connect).toHaveBeenCalledTimes(2);
    await queue.disconnect();
  });

  it("serializes shutdown during initial history sweep without leaving a timer", async () => {
    let release!: (value: number) => void;
    let entered!: () => void;
    const sweeping = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<number>(resolve => { release = resolve; });
    const clients = Array.from({ length: 5 }, () => makeClient());
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    const sweep = vi.spyOn(queue, "reclaimAcknowledgedHistory").mockImplementationOnce(() => { entered(); return gate; });
    vi.useFakeTimers();
    try {
      const start = queue.connect();
      await sweeping;
      const close = queue.disconnect();
      await Promise.resolve();
      for (const client of clients) expect(client.quit).not.toHaveBeenCalled();
      release(0);
      await Promise.all([start, close]);
      for (const client of clients) expect(client.quit).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      release(0);
      await queue.disconnect();
      vi.useRealTimers();
      sweep.mockRestore();
    }
  });

  it("coalesces slow periodic history sweeps and explicit calls without accumulating broker work", async () => {
    let release!: (result: [number, string]) => void;
    const gate = new Promise<[number, string]>(resolve => { release = resolve; });
    const admin = makeClient();
    fakeClients.push(admin, makeClient(), makeClient(), makeClient(), makeClient());
    const queue = new RedisStreamsQueue();
    vi.useFakeTimers();
    try {
      await queue.connect();
      expect(admin.eval).toHaveBeenCalledTimes(4);
      admin.eval.mockImplementationOnce(() => gate);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(admin.eval).toHaveBeenCalledTimes(5);
      const sweep = queue.reclaimAcknowledgedHistory();
      expect(queue.reclaimAcknowledgedHistory()).toBe(sweep);
      await vi.advanceTimersByTimeAsync(180_000);
      expect(admin.eval).toHaveBeenCalledTimes(5);
      release([2, ""]);
      await expect(sweep).resolves.toBe(2);
      expect(admin.eval).toHaveBeenCalledTimes(8);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(admin.eval).toHaveBeenCalledTimes(12);
    } finally {
      release([0, ""]);
      await queue.disconnect();
      vi.useRealTimers();
    }
  });

  it("fences a late history sweep across disconnect/reopen without clearing the newer flight", async () => {
    let releaseOld!: (result: [number, string]) => void;
    let enterOld!: () => void;
    let releaseNew!: (result: [number, string]) => void;
    let enterNew!: () => void;
    const oldGate = new Promise<[number, string]>(resolve => { releaseOld = resolve; });
    const newGate = new Promise<[number, string]>(resolve => { releaseNew = resolve; });
    const oldEntered = new Promise<void>(resolve => { enterOld = resolve; });
    const newEntered = new Promise<void>(resolve => { enterNew = resolve; });
    const admin = makeClient();
    fakeClients.push(admin, makeClient(), makeClient(), makeClient(), makeClient());
    const queue = new RedisStreamsQueue();
    try {
      await queue.connect();
      expect(admin.eval).toHaveBeenCalledTimes(4);
      admin.eval.mockImplementationOnce(() => { enterOld(); return oldGate; });
      const old = queue.reclaimAcknowledgedHistory();
      await oldEntered;
      await queue.disconnect();
      await queue.connect();
      expect(admin.eval).toHaveBeenCalledTimes(9);
      admin.eval.mockImplementationOnce(() => { enterNew(); return newGate; });
      const fresh = queue.reclaimAcknowledgedHistory();
      await newEntered;
      releaseOld([0, ""]);
      await old;
      expect(admin.eval).toHaveBeenCalledTimes(10);
      expect(queue.reclaimAcknowledgedHistory()).toBe(fresh);
      releaseNew([0, ""]);
      await fresh;
      expect(admin.eval).toHaveBeenCalledTimes(13);
    } finally {
      releaseOld([0, ""]);
      releaseNew([0, ""]);
      await queue.disconnect();
    }
  });

  it("continues other history lanes after an error and allows a subsequent sweep", async () => {
    const admin = makeClient();
    fakeClients.push(admin, makeClient(), makeClient(), makeClient(), makeClient());
    const queue = new RedisStreamsQueue();
    try {
      await queue.connect();
      admin.eval.mockRejectedValueOnce(new Error("fixture broker error"));
      await expect(queue.reclaimAcknowledgedHistory()).resolves.toBe(0);
      expect(admin.eval).toHaveBeenCalledTimes(8);
      await expect(queue.reclaimAcknowledgedHistory()).resolves.toBe(0);
      expect(admin.eval).toHaveBeenCalledTimes(12);
    } finally {
      await queue.disconnect();
    }
  });

  it("allows a fresh connect after a failed coalesced transition", async () => {
    const failure = Error("first connection failed");
    const clients = [makeClient({ connect: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined) }), makeClient(), makeClient(), makeClient(), makeClient()];
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    const first = queue.connect();
    expect(queue.connect()).toBe(first);
    await expect(first).rejects.toBe(failure);
    await queue.connect();
    for (const client of clients) expect(client.connect).toHaveBeenCalledTimes(2);
    await queue.disconnect();
  });

  it("closes every open or connecting socket after partial connection failure", async () => {
    const failure = new Error("connect failed");
    const admin = makeClient();
    const closed = makeClient({isOpen: false});
    const clients = [admin, makeClient({connect: vi.fn().mockRejectedValue(failure)}),
      makeClient(), makeClient(), closed];
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    await expect(queue.connect()).rejects.toBe(failure);
    for (const client of clients.slice(0, 4)) expect(client.destroy).toHaveBeenCalledTimes(1);
    expect(closed.destroy).not.toHaveBeenCalled();
    expect(admin.xGroupCreate).not.toHaveBeenCalled();
  });

  it("closes all clients and releases a failed graceful socket", async () => {
    const failure = Error("quit failed");
    const failed = makeClient({quit: vi.fn().mockRejectedValue(failure)});
    const clients = [makeClient(), failed, makeClient(), makeClient(), makeClient()];
    fakeClients.push(...clients);
    const queue = new RedisStreamsQueue();
    await queue.connect();
    await expect(queue.disconnect()).rejects.toBe(failure);
    for (const client of clients) expect(client.quit).toHaveBeenCalledTimes(1);
    expect(failed.destroy).toHaveBeenCalledTimes(1);
    await expect(queue.consumeInbound()[Symbol.asyncIterator]().next()).rejects.toThrow("Queue not connected");
  });

  it("fences a suspended consumer after disconnect and reopen without acknowledging pending work", async () => {
    const admin = makeClient();
    const fields = {
      envelopeId:"fixture",method:"POST",path:"/inbox",headers:"{}",body:"{}",
      remoteIp:"127.0.0.1",receivedAt:"1",attempt:"0",notBeforeMs:"0",verification:"",
    };
    const inbound = makeClient({xAutoClaim: vi.fn().mockResolvedValue({
      nextId:"0-0",messages:[["1-0",fields],["2-0",fields]],
    })});
    fakeClients.push(admin,inbound,makeClient(),makeClient(),makeClient());
    const queue = new RedisStreamsQueue();
    await queue.connect();
    const iterator = queue.consumeInbound()[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.messageId).toBe("1-0");
    await queue.disconnect();
    await queue.connect();
    expect((await iterator.next()).done).toBe(true);
    expect(inbound.xAutoClaim).toHaveBeenCalledTimes(1);
    expect(inbound.xReadGroup).not.toHaveBeenCalled();
    await queue.disconnect();
  });

  it("ends a blocked consumer on shutdown without recreating a group or retrying", async () => {
    const admin = makeClient();
    let release!: (value: unknown) => void;
    let reading!: () => void;
    const entered = new Promise<void>(resolve => { reading = resolve; });
    const inbound = makeClient({xReadGroup: vi.fn(() => {
      reading();
      return new Promise(resolve => { release = resolve; });
    })});
    fakeClients.push(admin,inbound,makeClient(),makeClient(),makeClient());
    const queue = new RedisStreamsQueue();
    await queue.connect();
    const iterator = queue.consumeInbound()[Symbol.asyncIterator]();
    const result = iterator.next();
    await entered;
    await queue.disconnect();
    release([]);
    expect((await result).done).toBe(true);
    expect(inbound.xReadGroup).toHaveBeenCalledTimes(1);
    expect(inbound.xAutoClaim).toHaveBeenCalledTimes(1);
  });

  it("validates XAUTOCLAIM continuation rather than trusting an invalid cursor",()=>{
    expect(nextAutoClaimCursor({nextId:"12-3",messages:[]})).toBe("12-3");
    expect(nextAutoClaimCursor({nextId:"0-0",messages:[]})).toBe("0-0");
    expect(nextAutoClaimCursor({messages:[]})).toBe("0-0");
    expect(()=>nextAutoClaimCursor({nextId:"invalid"})).toThrow(/continuation/);
    expect(()=>nextAutoClaimCursor({nextId:42})).toThrow(/continuation/);
  });

  it("advances across bounded pending pages rather than repeatedly starting at 0-0",async()=>{
    const admin=makeClient();
    const inbound=makeClient({
      xAutoClaim:vi.fn()
        .mockResolvedValueOnce({nextId:"50-0",messages:[]})
        .mockResolvedValueOnce({nextId:"0-0",messages:[[
          "51-0",{
            envelopeId:"envelope-51",method:"POST",path:"/inbox",
            headers:"{}",body:"{\"type\":\"Create\"}",
            remoteIp:"127.0.0.1",receivedAt:"1",
            attempt:"0",notBeforeMs:"0",verification:"",
          },
        ]]}),
      xReadGroup:vi.fn().mockResolvedValue([]),
    });
    fakeClients.push(admin,inbound,makeClient(),makeClient(),makeClient());
    const queue=new RedisStreamsQueue({claimBatchCount:10,blockTimeoutMs:10});
    await queue.connect();
    const iterator=queue.consumeInbound()[Symbol.asyncIterator]();
    const result=await iterator.next();
    expect(result.value?.envelope.envelopeId).toBe("envelope-51");
    expect(inbound.xAutoClaim).toHaveBeenCalledTimes(2);
    expect(inbound.xAutoClaim.mock.calls[0]?.[4]).toBe("0-0");
    expect(inbound.xAutoClaim.mock.calls[1]?.[4]).toBe("50-0");
    await iterator.return?.();
    await queue.disconnect();
  });

  it("recreates the inbound consumer group after Redis loses stream groups", async () => {
    const adminClient = makeClient();
    const inboundConsumer = makeClient({
      xAutoClaim: vi.fn()
        .mockRejectedValueOnce(new Error("NOGROUP No such key 'ap:queue:inbound:v1' or consumer group 'sidecar-workers'"))
        .mockResolvedValueOnce({
          messages: [[
            "1-0",
            {
              envelopeId: "env-1",
              method: "POST",
              path: "/inbox",
              headers: "{}",
              body: "{\"type\":\"Accept\"}",
              remoteIp: "127.0.0.1",
              receivedAt: "1",
              attempt: "0",
              notBeforeMs: "0",
              verification: "",
            },
          ]],
        }),
    });
    const outboundConsumer = makeClient();
    const outboxIntentConsumer = makeClient();
    const originReconcileConsumer = makeClient();
    fakeClients.push(
      adminClient,
      inboundConsumer,
      outboundConsumer,
      outboxIntentConsumer,
      originReconcileConsumer,
    );

    const queue = new RedisStreamsQueue();
    await queue.connect();
    adminClient.xGroupCreate.mockClear();

    const iterator = queue.consumeInbound()[Symbol.asyncIterator]();
    const result = await iterator.next();

    expect(result.done).toBe(false);
    expect(result.value?.envelope.envelopeId).toBe("env-1");
    expect(adminClient.xGroupCreate).toHaveBeenCalledWith(
      "ap:queue:inbound:v1",
      "sidecar-workers",
      "0",
      { MKSTREAM: true },
    );

    await queue.disconnect();
  });

  it("does not repair a missing consumer group on a read-only pending observation", async () => {
    const error = new Error("NOGROUP fixture");
    const admin = makeClient({ xPending: vi.fn().mockRejectedValueOnce(error) });
    fakeClients.push(admin, makeClient(), makeClient(), makeClient(), makeClient());
    const queue = new RedisStreamsQueue();
    try {
      await queue.connect();
      admin.xGroupCreate.mockClear();
      await expect(queue.getPendingCount("outbound", { repairMissingGroup: false })).rejects.toBe(error);
      expect(admin.xGroupCreate).not.toHaveBeenCalled();
      expect(admin.xPending).toHaveBeenCalledTimes(1);
    } finally {
      await queue.disconnect();
    }
  });

  it("recreates a missing consumer group when checking pending counts", async () => {
    const adminClient = makeClient({
      xPending: vi.fn()
        .mockRejectedValueOnce(new Error("NOGROUP No such key 'ap:queue:outbound:v1' or consumer group 'sidecar-workers'"))
        .mockResolvedValueOnce({ pending: 0 }),
    });
    const inboundConsumer = makeClient();
    const outboundConsumer = makeClient();
    const outboxIntentConsumer = makeClient();
    const originReconcileConsumer = makeClient();
    fakeClients.push(
      adminClient,
      inboundConsumer,
      outboundConsumer,
      outboxIntentConsumer,
      originReconcileConsumer,
    );

    const queue = new RedisStreamsQueue();
    await queue.connect();
    adminClient.xGroupCreate.mockClear();

    await expect(queue.getPendingCount("outbound")).resolves.toBe(0);
    expect(adminClient.xGroupCreate).toHaveBeenCalledWith(
      "ap:queue:outbound:v1",
      "sidecar-workers",
      "0",
      { MKSTREAM: true },
    );

    await queue.disconnect();
  });
});
