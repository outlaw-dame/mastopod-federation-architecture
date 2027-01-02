import { describe, expect, it, vi } from "vitest";
vi.mock("../../utils/logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});
import { InboundWorker } from "../inbound-worker.js";
import { OutboundWorker } from "../outbound-worker.js";
import { OutboxIntentWorker } from "../outbox-intent-worker.js";
import { OriginReconciliationWorker } from "../origin-reconciliation-worker.js";

type Lane = "inbound" | "outbound" | "outbox" | "origin";
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(lane: Lane) {
  const firstActive = deferred();
  const secondPulled = deferred();
  const release = deferred();
  const dispatched: string[] = [];
  const ack = vi.fn(async (_lane: string, _id: string) => {});
  const fields = lane === "inbound" ? "envelope" : lane === "outbox" ? "intent" : "job";
  const consume = async function* () {
    yield { messageId: "first", [fields]: {} };
    secondPulled.resolve();
    yield { messageId: "second", [fields]: {} };
  };
  const queue = {
    consumeInbound: consume, consumeOutbound: consume,
    consumeOutboxIntents: consume, consumeOriginReconciliation: consume,
    ack,
  };
  const scheduler = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  // The business handlers are replaced by a deterministic held job, with no
  // external signing, federation, broker or telemetry activity.
  const config = { concurrency: 1, fedifyRuntimeIntegrationEnabled: false,
    requestTimeoutMs: 5000, queueTelemetryIntervalMs: 0,
    deliveryClaimStore: { close: vi.fn(async () => {}) },
    delayScheduler: scheduler };
  const worker = lane === "inbound" ? new InboundWorker(queue as any, {} as any, config as any)
    : lane === "outbound" ? new OutboundWorker(queue as any, {} as any, {} as any, config as any)
    : lane === "outbox" ? new OutboxIntentWorker(queue as any, null, config as any)
    : new OriginReconciliationWorker(queue as any, {} as any, config as any);
  const method = lane === "inbound" ? "processEnvelope" : lane === "outbox" ? "processIntent" : "processJob";
  const internals = worker as unknown as { activeJobs: number } & Record<typeof method, (id: string, payload: unknown) => Promise<void>>;
  vi.spyOn(internals, method).mockImplementation(async id => {
    internals.activeJobs++;
    dispatched.push(id);
    try {
      if (id === "first") {
        firstActive.resolve();
        await release.promise;
      }
      await ack(lane, id);
    } finally { internals.activeJobs--; }
  });
  return { worker, firstActive, secondPulled, release, dispatched, ack, scheduler };
}

describe.each(["inbound", "outbound", "outbox", "origin"] as const)("%s worker concurrency fence", lane => {
  it("does not dispatch a prefetched pending entry after shutdown begins", async () => {
    vi.useFakeTimers();
    const f = fixture(lane);
    const running = f.worker.start();
    let stopping: Promise<void> | undefined;
    try {
      await f.firstActive.promise;
      await f.secondPulled.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.dispatched).toEqual(["first"]);
      expect(f.worker.getHandlerProgress()).toMatchObject({ active: 1, fulfilled: 0, rejected: 0 });
      stopping = f.worker.stop();
      // Shutdown must close the capacity wait even while the first job is held.
      await vi.advanceTimersByTimeAsync(100);
      expect(f.dispatched).toEqual(["first"]);
      expect(f.ack).not.toHaveBeenCalled();
      if (lane === "outbox") expect(f.scheduler.stop).not.toHaveBeenCalled();
      f.release.resolve();
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all([running, stopping]);
      expect(f.dispatched).toEqual(["first"]);
      expect(f.ack.mock.calls).toEqual([[lane, "first"]]);
      expect(f.worker.getHandlerProgress()).toMatchObject({ active: 0, fulfilled: 1, rejected: 0 });
      if (lane === "outbox") {
        expect(f.scheduler.stop).toHaveBeenCalledTimes(1);
        expect(f.scheduler.stop.mock.invocationCallOrder[0]!).toBeGreaterThan(f.ack.mock.invocationCallOrder[0]!);
      }
    } finally {
      f.release.resolve();
      stopping ??= f.worker.stop();
      await vi.advanceTimersByTimeAsync(30_100);
      await Promise.allSettled([running, stopping]);
      vi.useRealTimers();
    }
  });

  it("continues processing prefetched work when capacity frees without shutdown", async () => {
    vi.useFakeTimers();
    const f = fixture(lane);
    const running = f.worker.start();
    try {
      await f.firstActive.promise;
      await f.secondPulled.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.dispatched).toEqual(["first"]);
      f.release.resolve();
      await vi.advanceTimersByTimeAsync(200);
      await running;
      expect(f.dispatched).toEqual(["first", "second"]);
      expect(f.ack.mock.calls).toEqual([[lane, "first"], [lane, "second"]]);
      expect(f.worker.getHandlerProgress()).toMatchObject({ active: 0, fulfilled: 2, rejected: 0 });
    } finally {
      f.release.resolve();
      const stopping = f.worker.stop();
      await vi.advanceTimersByTimeAsync(30_100);
      await Promise.allSettled([running, stopping]);
      vi.useRealTimers();
    }
  });
});
