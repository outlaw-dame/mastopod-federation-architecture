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
import { isDeepStrictEqual } from "node:util";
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
// CI uses a disposable loopback broker. Bound the whole proof even if a
// transport operation or cleanup fails to resolve; never emit success on timeout.
const watchdog = process.env["CI"] === "true" && redisUrl === "redis://127.0.0.1:6379"
  ? setTimeout(() => { console.error("PROOF FAILED: overall deadline exceeded"); process.exit(1); }, 120_000)
  : undefined;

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


  // 9. Real-server multi-consumer qualification. Same single consumer group,
  // distinct consumer IDs, disjoint fixture keys; no production data, network
  // federation, global cache flush, or artificial processing sleep.
  if (process.env["CI"] === "true" && redisUrl === "redis://127.0.0.1:6379") {
    // Bound cleanup independently of client lifecycle behavior. The outer
    // disposable CI watchdog also covers a stalled connect or admin command.
    async function cleanupWithin(label: string, work: Promise<unknown>[]): Promise<void> {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const results = await Promise.race([
          Promise.allSettled(work),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error(label + " cleanup deadline exceeded")), 3_000);
          }),
        ]);
        const failed = results.find(result => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      } finally {
        if (deadline) clearTimeout(deadline);
      }
    }
    const count = 180;
    const percentile = (values: number[], p: number) =>
      [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? 0;
    async function qualifyReplicas(replicas: 1 | 3, sample: number) {
      const stem = key(`replicas:${replicas}:${sample}`);
      const config = {
        ...queueConfig,
        inboundStreamKey: stem + ":inbound", outboundStreamKey: stem + ":outbound",
        outboxIntentStreamKey: stem + ":intent", originReconcileStreamKey: stem + ":origin",
        inboundDlqStreamKey: stem + ":dlq-in", outboundDlqStreamKey: stem + ":dlq-out",
        outboxIntentDlqStreamKey: stem + ":dlq-intent", originReconcileDlqStreamKey: stem + ":dlq-origin",
        consumerGroup: stem + ":group", maxStreamLength: count,
        // Single-entry reads isolate worker concurrency from prefetch tuning.
        readBatchCount: 1, claimBatchCount: 1, claimIdleTimeMs: 60_000,
      };
      keys.push(...Object.entries(config).filter(([k]) => k.endsWith("StreamKey")).map(([, v]) => String(v)));
      const producer = new RedisStreamsQueue({ ...config, consumerId: stem + ":producer" });
      const workers = Array.from({ length: replicas }, (_, i) =>
        new RedisStreamsQueue({ ...config, consumerId: stem + ":worker:" + i }));
      const all = [producer, ...workers];
      const inbound = new Set<string>(), outbound = new Set<string>();
      const inboundMs: number[] = [], outboundMs: number[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      let tasks: Promise<void>[] = [];
      try {
        await producer.connect();
        await Promise.all(workers.map(worker => worker.connect()));
        const expectedInbound = Array.from({ length: count }, (_, i) =>
          ({ ...envelope(i), verification: undefined }));
        const expectedOutbound = Array.from({ length: count }, (_, i) =>
          ({ ...outboundJob(i), deferCount: 0, lastError: undefined, meta: undefined }));
        for (const item of expectedInbound) await producer.enqueueInbound(item);
        const outboundIds = await producer.enqueueOutboundBatch(expectedOutbound);
        const inboundIds = (await admin.xRange(config.inboundStreamKey, "-", "+"))
          .map(entry => entry.id);
        assert(inboundIds.length === count && outboundIds.length === count, "missing admitted stream IDs");
        const inboundExpected = new Map(inboundIds.map((id, i) => [id, expectedInbound[i]]));
        const outboundExpected = new Map(outboundIds.map((id, i) => [id, expectedOutbound[i]]));
        assert(await admin.xLen(config.inboundStreamKey) === count, "inbound fixture not fully admitted");
        assert(await admin.xLen(config.outboundStreamKey) === count, "outbound fixture not fully admitted");
        const budget = count / replicas;
        const start = performance.now(), cpuStart = process.cpuUsage();
        tasks = workers.flatMap(worker => [
          (async () => {
            const iterator = worker.consumeInbound()[Symbol.asyncIterator]();
            try {
              for (let i = 0; i < budget; i++) {
                const begin = performance.now(), entry = await iterator.next();
                assert(!entry.done, "inbound consumer stopped early");
                const id = entry.value.envelope.envelopeId;
                assert(!inbound.has(id), "duplicate inbound fixture delivery");
                assert(isDeepStrictEqual(entry.value.envelope, inboundExpected.get(entry.value.messageId)),
                  "inbound Stream ID or complete envelope changed");
                inbound.add(id);
                await worker.ack("inbound", entry.value.messageId);
                inboundMs.push(performance.now() - begin);
              }
            } finally { await iterator.return?.(); }
          })(),
          (async () => {
            const iterator = worker.consumeOutbound()[Symbol.asyncIterator]();
            try {
              for (let i = 0; i < budget; i++) {
                const begin = performance.now(), entry = await iterator.next();
                assert(!entry.done, "outbound consumer stopped early");
                const id = entry.value.job.jobId;
                assert(!outbound.has(id), "duplicate outbound fixture delivery");
                assert(isDeepStrictEqual(entry.value.job, outboundExpected.get(entry.value.messageId)),
                  "outbound Stream ID or complete job changed");
                outbound.add(id);
                await worker.ack("outbound", entry.value.messageId);
                outboundMs.push(performance.now() - begin);
              }
            } finally { await iterator.return?.(); }
          })(),
        ]);
        await Promise.race([
          Promise.all(tasks),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Replica drain deadline exceeded")), 15_000); }),
        ]);
        const elapsedMs = performance.now() - start;
        const cpu = process.cpuUsage(cpuStart);
        assert(inbound.size === count && outbound.size === count, "incomplete replica drain");
        for (let i = 0; i < count; i++) {
          assert(inbound.has(`env-${i}`) && outbound.has(`job-${i}`), "fixture identity missing");
        }
        for (const stream of [config.inboundStreamKey, config.outboundStreamKey]) {
          assert(await admin.xLen(stream) === 0, "drain left a ready entry");
          assert(Number((await admin.xPending(stream, config.consumerGroup)).pending) === 0, "drain left pending entries");
          assert((await admin.xInfoGroups(stream)).length === 1, "replicas created competing consumer groups");
        }
        return {
          replicas, sample, completed: count * 2, elapsedMs,
          jobsPerSecond: count * 2 * 1000 / elapsedMs,
          processCpuMicros: cpu.user + cpu.system,
          inboundReadAckP95Ms: percentile(inboundMs, .95),
          outboundReadAckP95Ms: percentile(outboundMs, .95),
        };
      } finally {
        if (timer) clearTimeout(timer);
        // Start disconnects and observe the tasks in the same bounded wait.
        // Do not report success if any task or socket fails to close.
        await cleanupWithin("replica drain", [...all.map(worker => worker.disconnect()), ...tasks]);
      }
    }
    const replicaSamples = [];
    for (const [sample, replicas] of ([1, 3, 3, 1] as const).entries()) {
      replicaSamples.push(await qualifyReplicas(replicas, sample));
    }
    evidence["replicaDrain"] = {
      samples: replicaSamples,
      fullPayloadAndStreamIdVerified: true,
      scope: "same-process real Redis queue clients, pre-admitted fixture; not hosted service or HTTP capacity",
    };

    // Refill and drain concurrently, rather than measuring only a
    // pre-admitted backlog. This is a finite CI fixture, not a load generator
    // for a hosted broker or a production throughput benchmark.
    async function qualifyConcurrentRefill() {
      const stem = key("concurrent-refill");
      const capacity = 12, totalPerLane = 96, replicas = 3;
      const config = {
        ...queueConfig,
        inboundStreamKey: stem + ":in", outboundStreamKey: stem + ":out",
        outboxIntentStreamKey: stem + ":intent", originReconcileStreamKey: stem + ":origin",
        inboundDlqStreamKey: stem + ":dlq-in", outboundDlqStreamKey: stem + ":dlq-out",
        outboxIntentDlqStreamKey: stem + ":dlq-intent", originReconcileDlqStreamKey: stem + ":dlq-origin",
        consumerGroup: stem + ":group", maxStreamLength: capacity,
      };
      keys.push(...Object.entries(config).filter(([k]) => k.endsWith("StreamKey")).map(([, v]) => String(v)));
      const producers = Array.from({ length: 2 }, (_, i) => new RedisStreamsQueue({
        ...config, consumerId: stem + ":producer:" + i,
        consumerLanes: { inbound: false, outbound: false, outboxIntent: false, originReconciliation: false },
      }));
      const workers = Array.from({ length: replicas }, (_, i) => new RedisStreamsQueue({
        ...config, consumerId: stem + ":worker:" + i,
        consumerLanes: { inbound: true, outbound: true, outboxIntent: false, originReconciliation: false },
      }));
      const all = [...producers, ...workers];
      const inbound = Array.from({ length: totalPerLane }, (_, i) => ({ ...envelope(i), verification: undefined }));
      const outbound = Array.from({ length: totalPerLane }, (_, i) =>
        ({ ...outboundJob(i), deferCount: 0, lastError: undefined, meta: undefined }));
      const expectedInbound = new Map(inbound.map(item => [item.envelopeId, item]));
      const expectedOutbound = new Map(outbound.map(item => [item.jobId, item]));
      const seenInbound = new Set<string>(), seenOutbound = new Set<string>();
      const admitted = { inbound: 0, outbound: 0 };
      const refusals = { inbound: 0, outbound: 0 };
      const maxObserved = { inbound: 0, outbound: 0 };
      const streams = { inbound: config.inboundStreamKey, outbound: config.outboundStreamKey };
      const budget = totalPerLane / replicas;
      const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
      let tasks: Promise<void>[] = [], deadline: ReturnType<typeof setTimeout> | undefined;
      let stopping = false;
      async function sample(lane: "inbound" | "outbound") {
        const length = await admin.xLen(streams[lane]);
        maxObserved[lane] = Math.max(maxObserved[lane], length);
        assert(length <= capacity, "concurrent refill exceeded configured capacity");
      }
      async function admit(lane: "inbound" | "outbound", producer: RedisStreamsQueue, i: number) {
        while (!stopping) {
          try {
            if (lane === "inbound") await producer.enqueueInbound(inbound[i]!);
            else await producer.enqueueOutbound(outbound[i]!);
            admitted[lane] += 1;
            await sample(lane);
            return;
          } catch (error) {
            // Retry only explicit capacity refusals. An uncertain transport
            // outcome fails the fixture instead of blindly duplicating work.
            if (!isRedisStreamCapacityError(error)) throw error;
            refusals[lane] += 1;
            await sleep(5);
          }
        }
      }
      try {
        await Promise.all(all.map(client => client.connect()));
        for (let i = 0; i < capacity; i++) {
          await admit("inbound", producers[0]!, i);
          await admit("outbound", producers[1]!, i);
        }
        assert(await admin.xLen(streams.inbound) === capacity && await admin.xLen(streams.outbound) === capacity,
          "precondition: both lanes should be full");
        // Deterministic refusal before concurrent readers start, leaving
        // the next intended ID eligible for admission during refill.
        await expectCapacity(() => producers[0]!.enqueueInbound(inbound[capacity]!), "refill inbound capacity");
        await expectCapacity(() => producers[1]!.enqueueOutbound(outbound[capacity]!), "refill outbound capacity");
        const start = performance.now();
        tasks = [
          ...producers.flatMap((producer, index) => (["inbound", "outbound"] as const).map(async lane => {
            for (let i = capacity + index; i < totalPerLane && !stopping; i += producers.length) {
              await admit(lane, producer, i);
            }
          })),
          ...workers.flatMap(worker => [
            (async () => {
              const iterator = worker.consumeInbound()[Symbol.asyncIterator]();
              try {
                for (let i = 0; i < budget && !stopping; i++) {
                  const entry = await iterator.next();
                  assert(!entry.done, "refill inbound worker stopped early");
                  const item = entry.value.envelope;
                  assert(!seenInbound.has(item.envelopeId) && isDeepStrictEqual(item, expectedInbound.get(item.envelopeId)),
                    "refill inbound duplicate or payload mismatch");
                  seenInbound.add(item.envelopeId);
                  await sleep(10); // controlled fixture-only consumer service time
                  await worker.ack("inbound", entry.value.messageId);
                }
              } finally { await iterator.return?.(); }
            })(),
            (async () => {
              const iterator = worker.consumeOutbound()[Symbol.asyncIterator]();
              try {
                for (let i = 0; i < budget && !stopping; i++) {
                  const entry = await iterator.next();
                  assert(!entry.done, "refill outbound worker stopped early");
                  const item = entry.value.job;
                  assert(!seenOutbound.has(item.jobId) && isDeepStrictEqual(item, expectedOutbound.get(item.jobId)),
                    "refill outbound duplicate or payload mismatch");
                  seenOutbound.add(item.jobId);
                  await sleep(10);
                  await worker.ack("outbound", entry.value.messageId);
                }
              } finally { await iterator.return?.(); }
            })(),
          ]),
        ];
        await Promise.race([
          Promise.all(tasks),
          new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("Concurrent refill deadline exceeded")), 15_000); }),
        ]);
        assert(admitted.inbound === totalPerLane && admitted.outbound === totalPerLane, "refill incomplete admission");
        assert(seenInbound.size === totalPerLane && seenOutbound.size === totalPerLane, "refill incomplete consumption");
        for (const stream of Object.values(streams)) {
          assert(await admin.xLen(stream) === 0, "refill left stream entries");
          assert(Number((await admin.xPending(stream, config.consumerGroup)).pending) === 0, "refill left pending entries");
          assert((await admin.xInfoGroups(stream)).length === 1, "refill created competing consumer groups");
        }
        return {
          capacityPerLane: capacity, totalPerLane, producerClients: producers.length, workerClients: replicas,
          admitted, consumed: { inbound: seenInbound.size, outbound: seenOutbound.size },
          initialCapacityRefusalPerLane: true, concurrentRefusals: refusals, maxObserved,
          elapsedMs: performance.now() - start, fullPayloadVerified: true, zeroResidualReadyAndPending: true,
          scope: "bounded concurrent refill/drain; same-process queue clients on disposable CI broker; artificial consumer service time; not hosted throughput",
        };
      } finally {
        stopping = true;
        if (deadline) clearTimeout(deadline);
        await cleanupWithin("concurrent refill", [...all.map(client => client.disconnect()), ...tasks]);
      }
    }
    evidence["concurrentRefill"] = await qualifyConcurrentRefill();

    // 10. A departed worker's unacknowledged entry must stay recoverable by
    // another consumer in the SAME group. A short fixture-only reclaim age is
    // not a change to the production reclaim policy.
    const recoveryKey = key("replica-recovery");
    keys.push(recoveryKey);
    const recoveryConfig = { ...queueConfig, inboundStreamKey: recoveryKey, claimIdleTimeMs: 150 };
    const departed = new RedisStreamsQueue({ ...recoveryConfig, consumerId: key("departed") });
    const replacement = new RedisStreamsQueue({ ...recoveryConfig, consumerId: key("replacement") });
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await departed.connect();
      const recoveryEnvelope = { ...envelope(999), verification: undefined };
      await departed.enqueueInbound(recoveryEnvelope);
      const before = departed.consumeInbound()[Symbol.asyncIterator]();
      const abandoned = await before.next();
      assert(!abandoned.done, "no abandoned entry");
      assert(isDeepStrictEqual(abandoned.value.envelope, recoveryEnvelope), "original payload changed");
      await before.return?.();
      await departed.disconnect();
      assert(await admin.xLen(recoveryKey) === 1, "departed consumer deleted unacknowledged entry");
      assert(Number((await admin.xPending(recoveryKey, group)).pending) === 1, "abandoned entry not pending");
      await replacement.connect();
      const after = replacement.consumeInbound()[Symbol.asyncIterator]();
      try {
        const recovered = await Promise.race([
          after.next(),
          new Promise<never>((_, reject) => { recoveryTimer = setTimeout(() => reject(new Error("Pending recovery deadline exceeded")), 5_000); }),
        ]);
        assert(!recovered.done, "replacement ended before recovery");
        assert(recovered.value.messageId === abandoned.value.messageId, "reclaimed different Stream entry");
        assert(isDeepStrictEqual(recovered.value.envelope, recoveryEnvelope), "recovered payload changed");
        await replacement.ack("inbound", recovered.value.messageId);
      } finally {
        if (recoveryTimer) clearTimeout(recoveryTimer);
        await cleanupWithin("replacement consumer", [
          replacement.disconnect(),
          after.return?.() ?? Promise.resolve(),
        ]);
      }
      assert(await admin.xLen(recoveryKey) === 0, "recovered entry not deleted on ack");
      assert(Number((await admin.xPending(recoveryKey, group)).pending) === 0, "recovered entry left pending");
      evidence["replicaRecovery"] = { sameMessageId: true, pendingPreserved: true, acknowledgedAndDeleted: true };
    } finally {
      await cleanupWithin("recovery clients", [departed.disconnect(), replacement.disconnect()]);
    }

  }

} catch (error) {
  // Preserve failure and explicitly exit after bounded best-effort cleanup.
  console.error(error);
  process.exitCode = 1;
} finally {
  const failCleanup = (error: unknown) => {
    console.error("proof cleanup failed", error);
    process.exitCode = 1;
  };
  await queue.disconnect().catch(failCleanup);
  if (admin.isOpen) {
    if (keys.length > 0) await admin.del(keys).catch(failCleanup);
    await admin.quit().catch(failCleanup);
  }
}
if (!process.exitCode) {
  const result = { ok: true, ...evidence };
  if (output) await writeFile(output, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}
if (watchdog) clearTimeout(watchdog);
// Disposable clients from the refused queue may hold sockets open.
process.exit(process.exitCode === 1 ? 1 : 0);
