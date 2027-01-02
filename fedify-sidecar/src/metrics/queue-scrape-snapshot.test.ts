import { describe, expect, it, vi } from "vitest";
import { readQueueScrapeSnapshot } from "./queue-scrape-snapshot.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture() {
  return {
    getPendingCount: vi.fn().mockResolvedValue(2),
    getStreamLength: vi.fn().mockResolvedValue(7),
    getDlqLength: vi.fn().mockResolvedValue(1),
  };
}

describe("queue scrape snapshot", () => {
  it("shares one 12-read batch across overlapping scrapes, then reads fresh values", async () => {
    const queue = fixture();
    const gate = deferred<number>();
    queue.getPendingCount.mockImplementationOnce(() => gate.promise);
    const first = readQueueScrapeSnapshot(queue);
    const second = readQueueScrapeSnapshot(queue);
    expect(second).toBe(first);
    await Promise.resolve();
    expect(queue.getPendingCount).toHaveBeenCalledTimes(4);
    expect(queue.getStreamLength).toHaveBeenCalledTimes(4);
    expect(queue.getDlqLength).toHaveBeenCalledTimes(4);
    for (const [, option] of queue.getPendingCount.mock.calls) {
      expect(option).toEqual({ repairMissingGroup: false });
    }
    gate.resolve(3);
    expect(await first).toEqual({
      outboundPending: 3, inboundPending: 2, outboxIntentPending: 2, originReconcilePending: 2,
      outboundLength: 7, inboundLength: 7, outboxIntentLength: 7, originReconcileLength: 7,
      dlqInboundLength: 1, dlqOutboundLength: 1, dlqOutboxIntentLength: 1, dlqOriginReconcileLength: 1,
    });
    queue.getStreamLength.mockResolvedValue(5);
    const fresh = readQueueScrapeSnapshot(queue);
    expect(fresh).not.toBe(first);
    expect((await fresh).outboundLength).toBe(5);
    expect(queue.getStreamLength).toHaveBeenCalledTimes(8);
  });

  it("does not submit a second batch after one read rejects while another is held", async () => {
    const queue = fixture();
    const error = new Error("fixture broker read failed");
    const gate = deferred<number>();
    queue.getPendingCount.mockRejectedValueOnce(error);
    queue.getDlqLength.mockImplementationOnce(() => gate.promise);
    const first = readQueueScrapeSnapshot(queue);
    const rejected = expect(first).rejects.toBe(error);
    await Promise.resolve();
    await Promise.resolve();
    expect(readQueueScrapeSnapshot(queue)).toBe(first);
    expect(queue.getPendingCount).toHaveBeenCalledTimes(4);
    gate.resolve(1);
    await rejected;
    expect((await readQueueScrapeSnapshot(queue)).outboundPending).toBe(2);
    expect(queue.getPendingCount).toHaveBeenCalledTimes(8);
  });

  it("does not share flights across different queue instances", async () => {
    const a = fixture(), b = fixture();
    const first = readQueueScrapeSnapshot(a);
    const second = readQueueScrapeSnapshot(b);
    expect(first).not.toBe(second);
    await Promise.all([first, second]);
    expect(a.getPendingCount).toHaveBeenCalledTimes(4);
    expect(b.getPendingCount).toHaveBeenCalledTimes(4);
  });
});
