/**
 * Real-server proof for portable work-queue retention (issue #144).
 *
 * Runs the production RedisStreamsQueue against a disposable Valkey or Redis
 * server and proves, without Redis 8.2's ACKED option:
 *  - producers are refused at capacity instead of trimming work;
 *  - pending and never-read entries survive any amount of producer pressure;
 *  - acknowledgement deletes the entry, so XLEN equals real backlog;
 *  - the history sweep removes only entries every group has acknowledged;
 *  - a stream with a second consumer group is refused at startup;
 *  - a fan-out that does not fit is refused whole, with no partial write;
 *  - dead letters are capped by refusal, never trimmed.
 *
 * Uses unique keys and deletes them afterwards. Not a production switch.
 */
import { writeFile } from "node:fs/promises";
import { createClient } from "redis";
import {
  RedisStreamsQueue,
  type InboundEnvelope,
  type OutboundJob,
} from "../src/queue/sidecar-redis-queue-core.js";
import {
  REDIS_STREAM_GROUP_CARDINALITY,
  isRedisStreamCapacityError,
  reclaimAcknowledgedHistory,
} from "../src/queue/redis-stream-retention.js";

const redisUrl = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379";
const output = process.env["STREAM_RETENTION_PROOF_OUTPUT"];
const suffix = `${process.pid}-${Date.now()}`;
const key = (name: string) => `proof:retention:${suffix}:${name}`;
const group = `proof-workers-${suffix}`;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`PROOF FAILED: ${message}`);
}

function envelope(index: number): InboundEnvelope {
  return {
    envelopeId: `env-${index}`,
    method: "POST",
    path: "/inbox",
    headers: { "content-type": "application/activity+json" },
    body: JSON.stringify({ id: `https://remote.example/activities/${index}`, type: "Create" }),
    remoteIp: "127.0.0.1",
    receivedAt: Date.now(),
    attempt: 0,
    notBeforeMs: 0,
  };
}

function outboundJob(index: number): OutboundJob {
  return {
    jobId: `job-${index}`,
    activityId: "https://local.example/activities/1",
    actorUri: "https://local.example/users/alice",
    activity: JSON.stringify({ id: "https://local.example/activities/1", type: "Create" }),
    targetInbox: `https://remote-${index}.example/inbox`,
    targetDomain: `remote-${index}.example`,
    attempt: 0,
    maxAttempts: 10,
    notBeforeMs: 0,
  };
}

async function expectCapacity(action: () => Promise<unknown>, label: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    assert(isRedisStreamCapacityError(error), `${label}: expected capacity refusal, got ${String(error)}`);
    return;
  }
  throw new Error(`PROOF FAILED: ${label}: write was accepted past capacity`);
}

const admin = createClient({ url: redisUrl });
admin.on("error", (error) => console.error("proof client error", error));
const keys: string[] = [];
const evidence: Record<string, unknown> = {};

const queueConfig = {
  redisUrl,
  inboundStreamKey: key("inbound"),
  outboundStreamKey: key("outbound"),
  outboxIntentStreamKey: key("outbox-intent"),
  originReconcileStreamKey: key("origin"),
  inboundDlqStreamKey: key("dlq:inbound"),
  outboundDlqStreamKey: key("dlq:outbound"),
  outboxIntentDlqStreamKey: key("dlq:outbox-intent"),
  originReconcileDlqStreamKey: key("dlq:origin"),
  consumerGroup: group,
  consumerId: `proof-${suffix}`,
  blockTimeoutMs: 100,
  claimIdleTimeMs: 60_000,
  // One entry per read, so exactly one entry is delivered (pending) below.
  readBatchCount: 1,
  claimBatchCount: 1,
  maxStreamLength: 5,
  maxDlqLength: 2,
};
keys.push(...Object.entries(queueConfig).filter(([k]) => k.endsWith("StreamKey")).map(([, v]) => String(v)));

const queue = new RedisStreamsQueue(queueConfig);

try {
  await admin.connect();
  const info = await admin.info("server");
  evidence["server"] = {
    serverName: /server_name:(\S+)/.exec(info)?.[1] ?? "redis",
    valkeyVersion: /valkey_version:(\S+)/.exec(info)?.[1] ?? null,
    redisVersion: /redis_version:(\S+)/.exec(info)?.[1] ?? null,
  };

  await queue.connect();

  // 1. Admission: five fit, the sixth is refused, nothing is trimmed.
  for (let index = 1; index <= 5; index += 1) await queue.enqueueInbound(envelope(index));
  await expectCapacity(() => queue.enqueueInbound(envelope(6)), "inbound capacity");
  assert(await admin.xLen(queueConfig.inboundStreamKey) === 5, "inbound stream lost or gained entries at capacity");

  // 2. Deliver one entry: it is pending; the other four were never read.
  const iterator = queue.consumeInbound()[Symbol.asyncIterator]();
  const first = await iterator.next();
  await iterator.return?.();
  assert(!first.done && first.value.envelope.envelopeId === "env-1", "expected env-1 to be delivered first");
  const pendingId = first.value.messageId;
  const pendingSummary = await admin.xPending(queueConfig.inboundStreamKey, group);
  assert(Number(pendingSummary.pending) === 1, "delivered entry is not pending");

  // 3. More producer pressure: still refused, pending and unread entries intact.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await expectCapacity(() => queue.enqueueInbound(envelope(100 + attempt)), "repeated pressure");
  }
  const survivors = await admin.xRange(queueConfig.inboundStreamKey, "-", "+");
  assert(survivors.length === 5, `pressure removed work: ${survivors.length} of 5 remain`);
  assert(survivors.some((entry) => entry.id === pendingId), "pending entry was removed under pressure");

  // 4. Acknowledge: the entry is deleted and its slot is freed.
  await queue.ack("inbound", pendingId);
  const afterAck = await admin.xRange(queueConfig.inboundStreamKey, "-", "+");
  assert(afterAck.length === 4, `ack did not delete the entry: XLEN=${afterAck.length}`);
  assert(!afterAck.some((entry) => entry.id === pendingId), "acknowledged entry still present");
  assert(Number((await admin.xPending(queueConfig.inboundStreamKey, group)).pending) === 0, "ack left a PEL reference");
  await queue.enqueueInbound(envelope(7));
  assert(await admin.xLen(queueConfig.inboundStreamKey) === 5, "freed slot was not reusable");
  evidence["admissionAndDeleteOnAck"] = { capacity: 5, refusedWrites: 21, pendingSurvived: true, unreadSurvived: 4 };

  // 5. Fan-out that does not fit is refused whole (outbound capacity 5).
  const fanoutJobs = Array.from({ length: 6 }, (_, index) => outboundJob(index));
  await expectCapacity(() => queue.enqueueOutboundBatchForIntent("proof-intent", fanoutJobs), "fan-out capacity");
  assert(await admin.xLen(queueConfig.outboundStreamKey) === 0, "refused fan-out wrote a partial batch");
  const fitting = await queue.enqueueOutboundBatchForIntent("proof-intent", fanoutJobs.slice(0, 5));
  assert(fitting.enqueued && fitting.jobCount === 5, "fitting fan-out was not enqueued");
  keys.push(`ap:outbox-intent:state:proof-intent`);
  evidence["fanout"] = { refusedWhole: true, partialWrites: 0 };

  // 6. Dead letters are capped by refusal and never trimmed.
  await queue.moveToDlq("inbound", envelope(201), "proof 1");
  await queue.moveToDlq("inbound", envelope(202), "proof 2");
  await expectCapacity(() => queue.moveToDlq("inbound", envelope(203), "proof 3"), "DLQ capacity");
  const dlq = await admin.xRange(queueConfig.inboundDlqStreamKey, "-", "+");
  assert(dlq.length === 2 && dlq[0]?.message["id"] === "env-201", "DLQ was trimmed or reordered");
  evidence["dlq"] = { capacity: 2, retained: dlq.length, oldestKept: true };

  // 7. History sweep removes only what every group has acknowledged.
  const legacy = key("legacy");
  keys.push(legacy);
  const nodeEntries = await admin.configGet("stream-node-max-entries");
  await admin.configSet("stream-node-max-entries", "2");
  const ids: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    ids.push(await admin.xAdd(legacy, "*", { n: String(index) }));
  }
  await admin.xGroupCreate(legacy, group, "0");
  await admin.xReadGroup(group, "legacy-consumer", { key: legacy, id: ">" }, { COUNT: 8 });
  await admin.xAck(legacy, group, ids.slice(0, 6)); // old build: XACK without XDEL
  const sweep = await reclaimAcknowledgedHistory(admin as any, legacy, 1000);
  await admin.configSet("stream-node-max-entries", String(Object.values(nodeEntries)[0] ?? "100"));
  const left = new Set((await admin.xRange(legacy, "-", "+")).map((entry) => entry.id));
  for (const id of ids.slice(6)) assert(left.has(id), `sweep removed pending or unread entry ${id}`);
  assert(sweep.trimmed > 0, "sweep reclaimed no acknowledged history");
  assert(sweep.floor === ids[6], `unexpected sweep floor ${sweep.floor}, expected ${ids[6]}`);
  evidence["historySweep"] = { acknowledged: 6, trimmed: sweep.trimmed, pendingAndUnreadKept: 6 };

  // 8. A second consumer group makes delete-on-ack unsafe: refuse to start.
  const shared = key("shared");
  keys.push(shared);
  await admin.xGroupCreate(shared, group, "0", { MKSTREAM: true });
  await admin.xGroupCreate(shared, "other-group", "0");
  const guarded = new RedisStreamsQueue({ ...queueConfig, inboundStreamKey: shared, consumerId: `guard-${suffix}` });
  let refused = false;
  try {
    await guarded.connect();
  } catch (error) {
    refused = String(error).includes(REDIS_STREAM_GROUP_CARDINALITY);
  }
  await guarded.disconnect().catch(() => undefined);
  assert(refused, "queue started on a stream with two consumer groups");
  evidence["groupCardinalityGuard"] = { refused };

  const result = { ok: true, ...evidence };
  console.log(JSON.stringify(result, null, 2));
  if (output) await writeFile(output, JSON.stringify(result, null, 2));
} finally {
  await queue.disconnect().catch(() => undefined);
  if (admin.isOpen) {
    if (keys.length > 0) await admin.del(keys).catch(() => undefined);
    await admin.quit().catch(() => undefined);
  }
}
// Disposable clients from the refused queue may hold sockets open.
process.exit(0);
