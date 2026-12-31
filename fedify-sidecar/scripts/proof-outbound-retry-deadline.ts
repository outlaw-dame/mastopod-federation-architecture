/** Real disposable Valkey proof: origin floor scheduling and expiry-only
 * terminal delivery use the existing delayed store, never another queue.
 * No live HTTP: the worker's origin boundary returns a deterministic 429. */
import { createClient } from "redis";
import { RedisStreamsQueue, type OutboundJob } from "../src/queue/sidecar-redis-queue.js";
import { OutboundWorker, type DeliveryResult } from "../src/delivery/outbound-worker.js";
import { RedisOutboundDeliveryClaimStore, COMPLETED_DELIVERY_CUTOVER_SENTINEL_KEY } from "../src/delivery/outbound-delivery-claims.js";
import { APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS } from "../src/delivery/apdm-replay-horizon.js";
import { RETRY_AFTER_EXCEEDS_POLICY_MS } from "../src/utils/http-retry-after.js";

const url = process.env["REDIS_URL"];
if (process.env["CI"] !== "true" || url !== "redis://127.0.0.1:6379/14" ||
    process.env["OUTBOUND_RETRY_DEADLINE_DISPOSABLE"] !== "confirmed" || process.env["NODE_ENV"] === "test") {
  throw Error("Disposable outbound retry deadline proof requires exact isolated CI role");
}
function assert(value: unknown, message: string): asserts value {
  if (!value) throw Error("PROOF FAILED: " + message);
}
const clock = Date.now;
const start = clock();
const stem = "proof:outbound-retry-deadline:" + process.pid + "-" + start;
const outbound = stem + ":outbound", dlq = stem + ":dlq-out", delayed = outbound + ":delayed:v1", payloads = outbound + ":delayed-payload:v1";
const group = stem + ":group";
const config = {
  redisUrl: url, inboundStreamKey: stem + ":in", outboundStreamKey: outbound,
  outboxIntentStreamKey: stem + ":intent", originReconcileStreamKey: stem + ":origin",
  inboundDlqStreamKey: stem + ":dlq-in", outboundDlqStreamKey: dlq, outboxIntentDlqStreamKey: stem + ":dlq-intent",
  originReconcileDlqStreamKey: stem + ":dlq-origin",
  consumerGroup: group, consumerId: stem + ":queue", maxStreamLength: 1, maxDlqLength: 1,
  consumerLanes: { inbound: false, outbound: false, outboxIntent: false, originReconciliation: false },
};
const admin = createClient({ url });
admin.on("error", () => undefined);
const queue = new RedisStreamsQueue(config);
const claims = new RedisOutboundDeliveryClaimStore(url);
class FixtureWorker extends OutboundWorker {
  calls = 0;
  floor = 0;
  run(id: string, job: OutboundJob) { return this.processJob(id, job); }
  protected override async deliver(job: OutboundJob): Promise<DeliveryResult> {
    this.calls++;
    return { jobId: job.jobId, success: false, statusCode: 429, permanent: false, retryAfterMs: this.floor, error: "HTTP 429" };
  }
}
const worker = new FixtureWorker(queue, {} as any, {} as any, {
  concurrency: 1, maxConcurrentPerDomain: 1, requestTimeoutMs: 1000, userAgent: "disposable-proof",
  fedifyRuntimeIntegrationEnabled: false, deliveryClaimStore: claims,
});
function specimen(name: string, first: number): OutboundJob {
  return {
    jobId: stem + ":" + name, activityId: "https://local.example/activities/" + name,
    actorUri: "https://local.example/alice", activity: JSON.stringify({ type: "Create", id: name }),
    targetInbox: "https://" + name + ".fixture.invalid/inbox", targetDomain: name + ".fixture.invalid",
    attempt: 0, maxAttempts: 8, deferCount: 3, notBeforeMs: 0, meta: { apdmFirstQueuedAtMs: first },
  };
}
const keys = [...Object.entries(config).filter(([k]) => k.endsWith("StreamKey")).map(([, v]) => String(v)), delayed, payloads,
  COMPLETED_DELIVERY_CUTOVER_SENTINEL_KEY, ...[0,1].flatMap(i => [
    "ap:ratelimit:origin-" + i + ".fixture.invalid", "ap:domain:slots:origin-" + i + ".fixture.invalid",
    "ap:delivery:claim:" + stem + ":origin-" + i,
  ])];
const watchdog = setTimeout(() => { console.error("PROOF FAILED: overall deadline"); process.exit(1); }, 45_000);
try {
  await admin.connect();
  assert(await admin.dbSize() === 0, "fixture DB not empty");
  await queue.connect();
  for (const [index, floor, remaining] of [
    [0, RETRY_AFTER_EXCEEDS_POLICY_MS, APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS],
    [1, 7_200_000, 3_600_000],
  ]) {
    const now = start + index * 1000;
    Date.now = () => now;
    const first = now - APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS + remaining;
    const original = specimen("origin-" + index, first);
    const previousCalls = worker.calls;
    worker.floor = floor;
    await queue.enqueueOutbound(original);
    const delivered = (await admin.xReadGroup(group, "proof-original", [{ key: outbound, id: ">" }], { COUNT: 1 }))?.[0]?.messages[0];
    assert(delivered, "original not delivered");
    await worker.run(delivered.id, original);
    assert(worker.calls === previousCalls + 1 && await admin.xLen(outbound) === 0 &&
      (await admin.xPending(outbound, group)).pending === 0 &&
      await admin.zCard(delayed) === 1 && await admin.hLen(payloads) === 1, "original did not transition to delayed storage");
    const raw = await admin.hGet(payloads, original.jobId);
    assert(raw, "expiry-only payload not retained");
    const parked = JSON.parse(raw) as OutboundJob;
    const due = first + APDM_OUTBOUND_MESSAGE_MAX_RESIDENCE_MS + 1;
    assert(parked.jobId === original.jobId && parked.attempt === 1 && parked.maxAttempts === original.maxAttempts &&
      parked.deferCount === original.deferCount && parked.meta?.apdmFirstQueuedAtMs === first &&
      parked.notBeforeMs === due && parked.lastError?.includes("exceeds"), "expiry-only identity, deadline or policy changed");
    assert(await queue.promoteDueOutbound(due - 1) === 0, "expiry-only promoted early");

    // A full ready lane cannot lose a delayed terminal replacement.
    const other = specimen("ready-full-" + index, now);
    await queue.enqueueOutbound(other);
    assert(await queue.promoteDueOutbound(due) === 0 && await admin.zCard(delayed) === 1 &&
      await admin.hLen(payloads) === 1, "full ready lane lost delayed source");
    const filler = (await admin.xReadGroup(group, "proof-filler", [{ key: outbound, id: ">" }], { COUNT: 1 }))?.[0]?.messages[0];
    assert(filler?.message.jobId === other.jobId, "fixture filler missing");
    await queue.ack("outbound", filler.id);
    Date.now = () => due;
    assert(await queue.promoteDueOutbound(due) === 1 && await admin.zCard(delayed) === 0 &&
      await admin.hLen(payloads) === 0, "due terminal promotion not atomic");
    const terminal = (await admin.xReadGroup(group, "proof-terminal", [{ key: outbound, id: ">" }], { COUNT: 1 }))?.[0]?.messages[0];
    assert(terminal?.message.jobId === original.jobId && Number(terminal.message.attempt) === 1 &&
      Number(terminal.message.notBeforeMs) === due &&
      JSON.parse(terminal.message.meta ?? "{}").apdmFirstQueuedAtMs === first, "promoted terminal identity changed");
    const deadFiller = specimen("dlq-full-" + index, first);
    await queue.moveToDlq("outbound", deadFiller, "fixture full");
    await worker.run(terminal.id, parked);
    assert(worker.calls === previousCalls + 1 && await admin.xLen(outbound) === 1 &&
      (await admin.xPending(outbound, group)).pending === 1 && await admin.xLen(dlq) === 1,
      "full DLQ lost terminal pending source or recontacted origin");
    const reclaimed = await admin.xAutoClaim(outbound, group, "proof-terminal-reclaim", 0, "0-0", { COUNT: 1 });
    assert(reclaimed.messages[0]?.id === terminal.id, "terminal pending source not reclaimed");
    await worker.run(terminal.id, parked);
    assert(worker.calls === previousCalls + 1 && (await admin.xPending(outbound, group)).pending === 1,
      "full DLQ reclaim contacted origin or lost source");
    await admin.del(dlq); // only the isolated fixture filler
    await worker.run(terminal.id, parked);
    const items = await admin.xRange(dlq, "-", "+");
    const final = items[0]?.message;
    const outcome = JSON.parse(final?.data ?? "{}") as OutboundJob;
    assert(items.length === 1 && final?.id === original.jobId &&
      outcome.attempt === 1 && outcome.meta?.apdmFirstQueuedAtMs === first && outcome.notBeforeMs === due &&
      worker.calls === previousCalls + 1 && await admin.xLen(outbound) === 0 &&
      (await admin.xPending(outbound, group)).pending === 0, "terminal did not converge exactly without recontact");
    console.log(JSON.stringify({ originFloorPolicy: floor > 43_200_000 ? "exceeds-12h" : "accepted-2h",
      oneOriginAttempt: true, preservedAttempt: outcome.attempt, preservedFirstEnqueue: true, expiryOnly: true,
      delayedFullReadyRetained: true, fullDlqReclaimNoHttp: true, terminalDlqEntries: items.length, pending: 0 }));
    await admin.del(dlq);
  }
} finally {
  Date.now = clock;
  clearTimeout(watchdog);
  await claims.close().catch(() => undefined);
  await queue.disconnect().catch(() => undefined);
  if (admin.isOpen) { await admin.del(keys).catch(() => undefined); await admin.quit().catch(() => undefined); }
}
