import { describe, expect, it } from "vitest";
import { HandlerProgress, renderHandlerProgressMetrics } from "./handler-progress.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe("local handler progress", () => {
  it("tracks concurrent handlers and removes only the invocation that settles", async () => {
    let now = 100;
    const tracker = new HandlerProgress(() => now);
    expect(tracker.snapshot()).toEqual({ active: 0, oldestActiveAgeMs: null, lastSettledAgeMs: null, fulfilled: 0, rejected: 0 });
    const first = deferred<string>();
    const second = deferred<string>();
    const third = deferred<string>();
    const a = tracker.observe(() => first.promise);
    now = 110;
    const b = tracker.observe(() => second.promise);
    now = 120;
    const c = tracker.observe(() => third.promise);
    now = 130;
    expect(tracker.snapshot()).toMatchObject({ active: 3, oldestActiveAgeMs: 30 });
    second.resolve("second");
    await expect(b).resolves.toBe("second");
    now = 140;
    expect(tracker.snapshot()).toEqual({ active: 2, oldestActiveAgeMs: 40, lastSettledAgeMs: 10, fulfilled: 1, rejected: 0 });
    first.resolve("first");
    await expect(a).resolves.toBe("first");
    now = 150;
    expect(tracker.snapshot()).toMatchObject({ active: 1, oldestActiveAgeMs: 30, lastSettledAgeMs: 10, fulfilled: 2 });
    const error = new Error("fixture");
    third.reject(error);
    await expect(c).rejects.toBe(error);
    expect(tracker.snapshot()).toEqual({ active: 0, oldestActiveAgeMs: null, lastSettledAgeMs: 0, fulfilled: 2, rejected: 1 });
  });

  it("preserves synchronous throws and reports no residual active work", async () => {
    const tracker = new HandlerProgress(() => 10);
    const error = new Error("fixture");
    await expect(tracker.observe(() => { throw error; })).rejects.toBe(error);
    expect(tracker.snapshot()).toEqual({ active: 0, oldestActiveAgeMs: null, lastSettledAgeMs: 0, fulfilled: 0, rejected: 1 });
  });

  it("renders only fixed lane and outcome labels and omits unavailable ages", async () => {
    const tracker = new HandlerProgress(() => 10);
    const result = renderHandlerProgressMetrics({
      inbound: tracker.snapshot(), outbound: null, outboxIntent: null, originReconciliation: null,
    }).filter(line => !line.startsWith("#"));
    expect(result).toEqual([
      'fedify_worker_handler_active{lane="inbound"} 0',
      'fedify_worker_handler_settled_total{lane="inbound",outcome="fulfilled"} 0',
      'fedify_worker_handler_settled_total{lane="inbound",outcome="rejected"} 0',
    ]);
    await tracker.observe(async () => true);
    expect(renderHandlerProgressMetrics({
      inbound: tracker.snapshot(), outbound: null, outboxIntent: null, originReconciliation: null,
    })).toContain('fedify_worker_handler_last_settled_age_seconds{lane="inbound"} 0');
  });
});
