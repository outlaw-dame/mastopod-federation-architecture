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
const admin = createClient({ url: redisUrl });
admin.on("error", () => {});
const watchdog = setTimeout(() => { console.error("role promotion proof deadline exceeded"); process.exit(1); }, 25_000);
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
  const evidence = { ok: true, producerRetainedDueWork: true, workerPromotedExactlyOnce: true, payloadPreserved: true, acknowledgedAndDeleted: true, scope: "two independent queue instances; no HTTP deliveries" };
  const output = process.env["DELAYED_ROLE_PROOF_OUTPUT"];
  if (output) await writeFile(output, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence));
} finally {
  await Promise.allSettled([worker.disconnect(), producer.disconnect()]);
  if (admin.isOpen) { try { await admin.del(keys); } finally { await admin.quit(); } }
  clearTimeout(watchdog);
}
