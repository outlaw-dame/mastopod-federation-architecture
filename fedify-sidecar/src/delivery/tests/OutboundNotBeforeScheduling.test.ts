vi.mock("../../utils/logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { describe, expect, it, vi } from "vitest";
import {
  MAX_INLINE_NOT_BEFORE_WAIT_MS,
  OutboundWorker,
  type DeliveryResult,
  type OutboundWorkerConfig,
} from "../outbound-worker.js";
import { APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS } from "../apdm-replay-horizon.js";
import { MAX_ACCEPTED_RETRY_AFTER_MS, RETRY_AFTER_EXCEEDS_POLICY_MS } from "../../utils/http-retry-after.js";
import type { OutboundJob } from "../../queue/sidecar-redis-queue.js";
import type {
  DeliveryClaimResult,
  OutboundDeliveryClaimStore,
} from "../outbound-delivery-claims.js";

class ClaimStore implements OutboundDeliveryClaimStore {
  claimCalls = 0;

  async claim(): Promise<DeliveryClaimResult> {
    this.claimCalls += 1;
    return "claimed";
  }

  async complete(): Promise<void> {}
  async release(): Promise<void> {}
  async close(): Promise<void> {}
}

class TestWorker extends OutboundWorker {
  deliveries = 0;
  deliveryResult?: Partial<DeliveryResult>;

  async run(messageId: string, job: OutboundJob): Promise<void> {
    await this.processJob(messageId, job);
  }

  protected override async deliver(job: OutboundJob): Promise<DeliveryResult> {
    this.deliveries += 1;
    return {
      jobId: job.jobId,
      success: true,
      statusCode: 202,
      permanent: false,
      ...this.deliveryResult,
    };
  }
}

function queue() {
  return {
    isDomainBlocked: vi.fn().mockResolvedValue(false),
    checkDomainRateLimit: vi.fn().mockResolvedValue(true),
    acquireDomainSlot: vi.fn().mockResolvedValue(true),
    releaseDomainSlot: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn().mockResolvedValue(undefined),
    moveToDlq: vi.fn().mockResolvedValue(undefined),
    enqueueOutbound: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function config(claimStore: OutboundDeliveryClaimStore): OutboundWorkerConfig {
  return {
    concurrency: 1,
    maxConcurrentPerDomain: 1,
    requestTimeoutMs: 1_000,
    userAgent: "not-before-test",
    fedifyRuntimeIntegrationEnabled: false,
    deliveryClaimStore: claimStore,
    deliveryClaimTtlMs: 1_000,
    deliveryCompletedTtlMs: 60_000,
    notReadyMinDelayMs: 1,
    notReadyJitterMs: 0,
  };
}

function job(notBeforeMs: number): OutboundJob {
  return {
    jobId: "https://pods.example/alice/activities/1::https://remote.example/inbox",
    activityId: "https://pods.example/alice/activities/1",
    actorUri: "https://pods.example/alice",
    activity: JSON.stringify({ type: "Create" }),
    targetInbox: "https://remote.example/inbox",
    targetDomain: "remote.example",
    attempt: 0,
    maxAttempts: 10,
    notBeforeMs,
    deferCount: 7,
  };
}

describe("outbound not-before scheduling", () => {
  it("waits briefly on the original Stream entry without consuming the deferral budget", async () => {
    const q = queue();
    const claims = new ClaimStore();
    const worker = new TestWorker(q, {} as any, {} as any, config(claims));
    const future = job(Date.now() + 20);

    await worker.run("msg-1", future);

    expect(worker.deliveries).toBe(1);
    expect(claims.claimCalls).toBe(1);
    expect(q.enqueueOutbound).not.toHaveBeenCalled();
    expect(q.moveToDlq).not.toHaveBeenCalled();
    expect(q.ack).toHaveBeenCalledWith("outbound", "msg-1");
  });

  it("leaves long-delay work pending for XAUTOCLAIM instead of hot-requeueing it", async () => {
    const q = queue();
    const claims = new ClaimStore();
    const worker = new TestWorker(q, {} as any, {} as any, config(claims));
    const future = job(Date.now() + MAX_INLINE_NOT_BEFORE_WAIT_MS + 10_000);

    await worker.run("msg-2", future);

    expect(worker.deliveries).toBe(0);
    expect(claims.claimCalls).toBe(0);
    expect(q.enqueueOutbound).not.toHaveBeenCalled();
    expect(q.moveToDlq).not.toHaveBeenCalled();
    expect(q.ack).not.toHaveBeenCalled();
  });

  it("schedules actual retry above the origin floor with bounded jitter", async () => {
    const q = queue();
    const claims = new ClaimStore();
    const worker = new TestWorker(q, {} as any, {} as any, config(claims));
    worker.deliveryResult = { success: false, statusCode: 429, permanent: false, retryAfterMs: 120_000 };
    const now = Date.parse("2026-04-10T00:00:00Z");
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await worker.run("msg-retry", { ...job(now), meta: { apdmFirstQueuedAtMs: now } });
      expect(worker.deliveries).toBe(1);
      expect(q.enqueueOutbound).toHaveBeenCalledTimes(1);
      expect(q.enqueueOutbound).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, notBeforeMs: now + 126_000 }));
      expect(q.ack).toHaveBeenCalledWith("outbound", "msg-retry");
      expect(q.moveToDlq).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      clock.mockRestore();
    }
  });


  it.each([
    [7_200_000, 7_230_000],
    [MAX_ACCEPTED_RETRY_AFTER_MS, MAX_ACCEPTED_RETRY_AFTER_MS],
  ])("preserves a long accepted adapter floor %d and original retry identity", async (originFloor, expectedDelay) => {
    const q = queue(), worker = new TestWorker(q, {} as any, {} as any, config(new ClaimStore()));
    const now = Date.parse("2026-04-10T00:00:00Z");
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5), clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      worker.deliveryResult = { success: false, statusCode: 429, permanent: false, retryAfterMs: originFloor };
      const source = { ...job(now), meta: { apdmFirstQueuedAtMs: now } };
      await worker.run("msg-retry", source);
      expect(worker.deliveries).toBe(1);
      expect(q.enqueueOutbound).toHaveBeenCalledTimes(1);
      expect(q.enqueueOutbound).toHaveBeenCalledWith(expect.objectContaining({
        jobId: source.jobId, attempt: 1, maxAttempts: source.maxAttempts, deferCount: source.deferCount,
        notBeforeMs: now + expectedDelay, meta: source.meta,
      }));
      expect(q.ack).toHaveBeenCalledWith("outbound", "msg-retry");
      expect(q.moveToDlq).not.toHaveBeenCalled();
    } finally { random.mockRestore(); clock.mockRestore(); }
  });

  it.each([
    [RETRY_AFTER_EXCEEDS_POLICY_MS, APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS],
    [7_200_000, 3_600_000],
  ])("parks an excessive or insufficient-residence deadline for expiry-only terminal disposition", async (originFloor, remainingMs) => {
    const q = queue(), worker = new TestWorker(q, {} as any, {} as any, config(new ClaimStore()));
    const now = Date.parse("2026-04-10T00:00:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now), random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      worker.deliveryResult = { success: false, statusCode: 429, permanent: false, retryAfterMs: originFloor };
      const first = now - APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS + remainingMs;
      const source = { ...job(now), meta: { apdmFirstQueuedAtMs: first } };
      await worker.run("msg-retry", source);
      const parked = q.enqueueOutbound.mock.calls[0]?.[0] as OutboundJob;
      expect(q.enqueueOutbound).toHaveBeenCalledTimes(1);
      expect(parked).toMatchObject({ jobId: source.jobId, attempt: 1, maxAttempts: source.maxAttempts,
        notBeforeMs: first + APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS + 1, meta: source.meta });
      expect(parked.lastError).toContain("exceeds");
      expect(worker.deliveries).toBe(1);
      clock.mockReturnValue(parked.notBeforeMs);
      q.ack.mockClear();
      q.moveToDlq.mockRejectedValueOnce(new Error("REDIS_STREAM_AT_CAPACITY: DLQ full"));
      await worker.run("msg-expired", parked);
      expect(worker.deliveries).toBe(1);
      expect(q.ack).not.toHaveBeenCalled();
      await worker.run("msg-expired", parked);
      expect(worker.deliveries).toBe(1);
      expect(q.moveToDlq).toHaveBeenCalledTimes(2);
      expect(q.ack).toHaveBeenCalledWith("outbound", "msg-expired");
      expect(q.enqueueOutbound).toHaveBeenCalledTimes(1);
    } finally { random.mockRestore(); clock.mockRestore(); }
  });

  it.each([true, false])("never schedules a permanent or already-exhausted delivery (permanent=%s)", async permanent => {
    const q = queue(), worker = new TestWorker(q, {} as any, {} as any, config(new ClaimStore()));
    const now = Date.parse("2026-04-10T00:00:00Z"), clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      worker.deliveryResult = { success: false, statusCode: permanent ? 410 : 429, permanent, retryAfterMs: MAX_ACCEPTED_RETRY_AFTER_MS };
      await worker.run("msg-terminal", { ...job(now), attempt: permanent ? 0 : 9, meta: { apdmFirstQueuedAtMs: now } });
      expect(worker.deliveries).toBe(1);
      expect(q.enqueueOutbound).not.toHaveBeenCalled();
      expect(q.moveToDlq).toHaveBeenCalledTimes(1);
      expect(q.ack).toHaveBeenCalledWith("outbound", "msg-terminal");
    } finally { clock.mockRestore(); }
  });

});
