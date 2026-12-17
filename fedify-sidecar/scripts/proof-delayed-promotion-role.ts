/** Real disposable broker proof: scoped delayed producer/worker ownership. */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createClient } from "redis";
import { RedisStreamsQueue, type OutboundJob } from "../src/queue/sidecar-redis-queue.js";

const redisUrl = "redis://127.0.0.1:6379";
if (process.env["CI"] !== "true" || process.env["REDIS_URL"] !== redisUrl || process.env["NODE_ENV"] !== "production") {
  throw new Error("Role promotion proof requires disposable CI loopback broker and production queue code");
}
function assert(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}
const stem = "proof:delayed-role:" + randomUUID();
const config = {
  redisUrl, consumerGroup: stem + ":group", maxStreamLength: 10,
  inboundStreamKey: stem + ":in", outboundStreamKey: stem + ":out",
  outboxIntentStreamKey: stem + ":intent", originReconcileStreamKey: stem + ":origin",
  inboundDlqStreamKey: stem + ":dlq-in", outboundDlqStreamKey: stem + ":dlq-out",
  outboxIntentDlqStreamKey: stem + ":dlq-intent", originReconcileDlqStreamKey: stem + ":dlq-origin",
  blockTimeoutMs: 100, readBatchCount: 1, claimBatchCount: 1,
};
const schedule = config.outboundStreamKey + ":delayed:v1";
const payload = config.outboundStreamKey + ":delayed-payload:v1";
const keys = [...Object.entries(config).filter(([k]) => k.endsWith("StreamKey")).map(([,v]) => String(v)), schedule, payload];
const producer = new RedisStreamsQueue({ ...config, consumerLanes: { inbound: false, outbound: false, outboxIntent: false, originReconciliation: false } });
const worker = new RedisStreamsQueue({ ...config, consumerLanes: { inbound: false, outbound: true, outboxIntent: false, originReconciliation: false } });
const worker2 = new RedisStreamsQueue({ ...config, consumerLanes: { inbound: false, outbound: true, outboxIntent: false, originReconciliation: false } });
const admin = createClient({ url: redisUrl });
admin.on("error", () => {});
const watchdog = setTimeout(() => { console.error("role promotion proof deadline exceeded"); process.exit(1); }, 35_000);
try {
  await admin.connect();
  await producer.connect();
  const start = Date.now();
  const job: OutboundJob = {
    jobId: stem + ":job", activityId: "https://local.example/activity", actorUri: "https://local.example/actor",
    activity: JSON.stringify({ id: "https://local.example/activity", type: "Create" }),
    targetInbox: "https://remote.example/inbox", targetDomain: "remote.example",
    attempt: 1, maxAttempts: 8, notBeforeMs: start + 3_000,
  };
  await producer.enqueueOutbound(job);
  assert(await admin.zCard(schedule) === 1, "producer did not durably park future job");
  await new Promise(resolve => setTimeout(resolve, Math.max(0, job.notBeforeMs + 600 - Date.now())));
  assert(await admin.xLen(config.outboundStreamKey) === 0, "producer unexpectedly promoted delayed job");
  assert(await admin.zCard(schedule) === 1 && await admin.hExists(payload, job.jobId), "due job was not retained");
  await worker.connect();
  assert(await admin.xLen(config.outboundStreamKey) === 1, "worker failed to promote exactly one ready job");
  assert(await admin.zCard(schedule) === 0 && !await admin.hExists(payload, job.jobId), "promotion failed to remove delayed copy");
  const iterator = worker.consumeOutbound()[Symbol.asyncIterator]();
  const item = await iterator.next();
  assert(!item.done, "worker returned without delivery job");
  const actual = item.value.job;
  assert(actual.jobId === job.jobId && actual.activity === job.activity && actual.targetInbox === job.targetInbox
    && actual.attempt === job.attempt && actual.notBeforeMs === job.notBeforeMs, "promoted job changed");
  await worker.ack("outbound", item.value.messageId);
  await iterator.return?.();
  await new Promise(resolve => setTimeout(resolve, 600));
  assert(await admin.xLen(config.outboundStreamKey) === 0 && await admin.zCard(schedule) === 0, "duplicate or residual work");
  // Second arm: full ready stream, a scheduled backlog, and competing
  // outbound owners. The producers/consumers share a disposable group.
  await worker.disconnect();
  const immediate = Array.from({ length: config.maxStreamLength }, (_, index) => ({
    ...job, jobId: stem + ":ready:" + index, notBeforeMs: 0,
  }));
  await producer.enqueueOutboundBatch(immediate);
  const dueAt = Date.now() + 3_000;
  const delayed = Array.from({ length: 8 }, (_, index) => ({
    ...job, jobId: stem + ":delayed:" + index, notBeforeMs: dueAt,
  }));
  await producer.enqueueOutboundBatch(delayed);
  assert(await admin.xLen(config.outboundStreamKey) === config.maxStreamLength, "ready-capacity setup failed");
  assert(await admin.zCard(schedule) === delayed.length, "delayed capacity setup failed");
  await new Promise(resolve => setTimeout(resolve, Math.max(0, dueAt + 600 - Date.now())));
  await Promise.all([worker.connect(), worker2.connect()]);
  assert(await admin.xLen(config.outboundStreamKey) === config.maxStreamLength, "competing owners overflowed full ready stream");
  assert(await admin.zCard(schedule) === delayed.length && await admin.hLen(payload) === delayed.length,
    "owners removed due work despite full ready stream");

  const fullSnapshot = await producer.getDelayedOutboundSnapshot();
  assert(fullSnapshot && fullSnapshot.scheduled === delayed.length && fullSnapshot.payloadEntries === delayed.length
    && fullSnapshot.due === delayed.length && fullSnapshot.oldestDueAgeMs !== null && fullSnapshot.oldestDueAgeMs >= 0,
  "delayed backlog snapshot did not account for full ready pressure");
  const expected = new Map([...immediate, ...delayed].map(item => [item.jobId, item]));
  const seen = new Set<string>();
  let maxObserved = config.maxStreamLength;
  const drain = async (client: RedisStreamsQueue) => {
    const reader = client.consumeOutbound()[Symbol.asyncIterator]();
    try {
      for (let i = 0; i < expected.size / 2; i++) {
        const entry = await reader.next();
        assert(!entry.done, "competing worker returned early");
        const actual = entry.value.job;
        const original = expected.get(actual.jobId);
        assert(original && !seen.has(actual.jobId), "competing worker observed duplicate or unexpected job");
        assert(actual.activity === original.activity && actual.activityId === original.activityId
          && actual.actorUri === original.actorUri && actual.targetInbox === original.targetInbox
          && actual.targetDomain === original.targetDomain && actual.attempt === original.attempt
          && actual.maxAttempts === original.maxAttempts && actual.notBeforeMs === original.notBeforeMs
          && typeof actual.meta?.apdmFirstQueuedAtMs === "number", "competing promotion changed job payload");
        seen.add(actual.jobId);
        // Give each owner a periodic promotion opportunity as ready capacity
        // becomes available, then assert the observed cap during the drain.
        await client.ack("outbound", entry.value.messageId);
        const length = await admin.xLen(config.outboundStreamKey);
        maxObserved = Math.max(maxObserved, length);
        assert(length <= config.maxStreamLength, "ready capacity exceeded during concurrent promotion");
      }
    } finally { await reader.return?.(); }
  };
  await Promise.all([drain(worker), drain(worker2)]);
  await new Promise(resolve => setTimeout(resolve, 600));
  assert(seen.size === expected.size, "some due jobs did not drain");
  assert(await admin.xLen(config.outboundStreamKey) === 0 && await admin.zCard(schedule) === 0
    && await admin.hLen(payload) === 0, "competing promotion left residual work");
  assert(Number((await admin.xPending(config.outboundStreamKey, config.consumerGroup)).pending) === 0,
    "competing promotion left pending work");
  assert((await admin.xInfoGroups(config.outboundStreamKey)).length === 1, "competing owners created separate groups");

  const emptySnapshot = await producer.getDelayedOutboundSnapshot();
  assert(emptySnapshot && emptySnapshot.scheduled === 0 && emptySnapshot.payloadEntries === 0
    && emptySnapshot.due === 0 && emptySnapshot.oldestDueAgeMs === null, "drained delayed snapshot was not empty");

  const evidence = {
    ok: true, producerRetainedDueWork: true, workerPromotedExactlyOnce: true, payloadPreserved: true, acknowledgedAndDeleted: true,
    delayedBacklogObservation: { full: fullSnapshot, drained: emptySnapshot },
    concurrentPromotion: {
      outboundOwners: 2, readyCapacity: config.maxStreamLength, initialReady: immediate.length,
      initialDelayed: delayed.length, fullReadyRetainedDueWork: true, consumed: seen.size,
      maxObservedReady: maxObserved, noDuplicateOrResidualWork: true,
    },
    scope: "same-process independent queue instances; short bounded fixture; no HTTP deliveries or hosted throughput",
  };
  const output = process.env["DELAYED_ROLE_PROOF_OUTPUT"];
  if (output) await writeFile(output, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  const closed = await Promise.allSettled([worker.disconnect(), worker2.disconnect(), producer.disconnect()]);
  if (admin.isOpen) { try { await admin.del(keys); } finally { await admin.quit(); } }
  clearTimeout(watchdog);
  const failedClose = closed.find(result => result.status === "rejected");
  if (failedClose?.status === "rejected") throw failedClose.reason;
}
