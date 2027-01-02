/**
 * Version-sensitive tests of the installed Fedify native queue API only.
 * No production adapter, broker, signing material, or network deliveries.
 */
import {
  createExponentialBackoffPolicy,
  createFederation,
  MemoryKvStore,
  type Message,
  type MessageQueue,
  type MessageQueueEnqueueOptions,
  type MessageQueueListenOptions,
} from "@fedify/fedify";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

class RecordingQueue implements MessageQueue {
  readonly enqueued: Array<{ message: Message; options?: MessageQueueEnqueueOptions }> = [];
  readonly signals: Array<AbortSignal | undefined> = [];
  // This fixture deliberately does not implement backend deduplication or
  // persistence. It observes which owner Fedify delegates to.
  constructor(readonly nativeRetrial = false, readonly nativeDeduplication = false) {}

  async enqueue(message: Message, options?: MessageQueueEnqueueOptions): Promise<void> {
    this.enqueued.push({ message, options });
  }

  listen(_handler: (message: Message) => Promise<void> | void, options?: MessageQueueListenOptions): Promise<void> {
    const signal = options?.signal;
    this.signals.push(signal);
    if (!signal) throw new Error("fixture listener requires cancellation signal");
    if (signal.aborted) return Promise.resolve();
    return new Promise(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
}

describe("installed Fedify native queue contract (isolated)", () => {
  it("supports explicit worker selection, one listener per queue instance, and cancellation", async () => {
    const inbox = new RecordingQueue();
    const shared = new RecordingQueue();
    const fanout = new RecordingQueue();
    const federation = createFederation<void>({
      kv: new MemoryKvStore(),
      queue: { inbox, outbox: shared, task: shared, fanout },
      manuallyStartQueue: true,
    });
    const response = await federation.fetch(new Request("https://example.invalid/not-registered"), {
      contextData: undefined,
    });
    expect(response.status).toBe(404);
    expect([inbox, shared, fanout].map(q => q.signals.length)).toEqual([0, 0, 0]);
    const taskController = new AbortController();
    const inboxController = new AbortController();
    const started = [
      federation.startQueue(undefined, { queue: "task", signal: taskController.signal }),
      federation.startQueue(undefined, { queue: "outbox", signal: taskController.signal }),
      federation.startQueue(undefined, { queue: "inbox", signal: inboxController.signal }),
    ];
    try {
      expect(shared.signals).toEqual([taskController.signal]);
      expect(inbox.signals).toEqual([inboxController.signal]);
      expect(fanout.signals).toEqual([]);
    } finally {
      taskController.abort();
      inboxController.abort();
      await Promise.all(started);
    }
    // 2.4.6 remembers previously started queue instances after cancellation.
    // A future version changing this behavior needs a reviewed lifecycle plan.
    // A fresh, non-aborted signal distinguishes retained queue identity
    // from an early return caused only by an already cancelled signal.
    const restartController = new AbortController();
    const restart = federation.startQueue(undefined, { queue: "task", signal: restartController.signal });
    try {
      expect(restartController.signal.aborted).toBe(false);
      expect(shared.signals).toHaveLength(1);
    } finally {
      restartController.abort();
      await restart;
    }
    expect(shared.signals).toHaveLength(1);

    // A new runtime with a fresh queue instance can start normally.
    const replacementQueue = new RecordingQueue();
    const replacementRuntime = createFederation<void>({
      kv: new MemoryKvStore(),
      queue: { task: replacementQueue },
      manuallyStartQueue: true,
    });
    const replacementController = new AbortController();
    const replacement = replacementRuntime.startQueue(undefined, {
      queue: "task", signal: replacementController.signal,
    });
    try {
      expect(replacementQueue.signals).toEqual([replacementController.signal]);
      expect(shared.signals).toHaveLength(1);
    } finally {
      replacementController.abort();
      await replacement;
    }
  });

  it.each([false, true])("delegates synthetic task retry ownership according to nativeRetrial=%s", async nativeRetrial => {
    const queue = new RecordingQueue(nativeRetrial);
    const federation = createFederation<void>({
      kv: new MemoryKvStore(),
      queue: { task: queue },
      manuallyStartQueue: true,
    });
    const handler = vi.fn(() => { throw new Error("fixture task failure"); });
    const task = federation.defineTask("queue-contract-fixture", {
      schema: z.string(),
      handler,
      retryPolicy: createExponentialBackoffPolicy({
        initialDelay: { milliseconds: 20 }, maxDelay: { milliseconds: 20 }, maxAttempts: 2, jitter: false,
      }),
    });
    await federation.createContext(new URL("https://example.invalid/"), undefined)
      .enqueueTask(task, "synthetic", { orderingKey: "fixture-order" });
    expect(queue.enqueued).toHaveLength(1);
    const first = queue.enqueued[0]!.message;
    expect(first).toMatchObject({ type: "task", attempt: 0 });
    const attempt = federation.processQueuedTask(undefined, first);
    if (nativeRetrial) {
      await expect(attempt).rejects.toThrow("fixture task failure");
      expect(queue.enqueued).toHaveLength(1);
    } else {
      await expect(attempt).resolves.toBeUndefined();
      expect(queue.enqueued).toHaveLength(2);
      expect(queue.enqueued[1]!.message).toMatchObject({ type: "task", attempt: 1, orderingKey: "fixture-order" });
      expect(queue.enqueued[1]!.options?.orderingKey).toBe("fixture-order");
      expect(queue.enqueued[1]!.options?.delay?.total("millisecond")).toBe(20);
    }
    expect(handler).toHaveBeenCalledTimes(1);
    expect(queue.signals).toHaveLength(0);
  });

  it.each([false, true])("routes task deduplication to the declared owner (native=%s)", async nativeDeduplication => {
    const queue = new RecordingQueue(false, nativeDeduplication);
    const federation = createFederation<void>({
      kv: new MemoryKvStore(), queue: { task: queue }, manuallyStartQueue: true,
    });
    const task = federation.defineTask("dedup-contract-fixture", { schema: z.string(), handler: () => {} });
    const ctx = federation.createContext(new URL("https://example.invalid/"), undefined);
    await ctx.enqueueTask(task, "first", { deduplicationKey: "fixture-key" });
    await ctx.enqueueTask(task, "second", { deduplicationKey: "fixture-key" });
    // The recording fixture does not enforce backend deduplication. Two calls
    // with the same key show delegation, not a correct durable backend.
    expect(queue.enqueued).toHaveLength(nativeDeduplication ? 2 : 1);
    expect(queue.enqueued[0]!.options?.deduplicationKey).toBe(nativeDeduplication ? "fixture-key" : undefined);
    if (nativeDeduplication) expect(queue.enqueued[1]!.options?.deduplicationKey).toBe("fixture-key");
  });
});
