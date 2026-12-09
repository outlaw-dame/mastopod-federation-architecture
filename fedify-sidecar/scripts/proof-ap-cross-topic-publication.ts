/**
 * Disposable real-broker comparison. No application runtime activation.
 * Models a failure between two independently acknowledged publications,
 * NOT a deterministic failure within KafkaJS sendBatch itself.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Kafka, logLevel } from "kafkajs";

if (process.env["AP_REDPANDA_ATOMICITY_DISPOSABLE"] !== "true" ||
    process.env["REDPANDA_BROKERS"] !== "127.0.0.1:19092") {
  throw new Error("Requires explicitly authorized disposable loopback Redpanda");
}
const prefix = "papel-atomicity-proof-" + randomUUID();
const topics = [prefix + "-source", prefix + "-firehose"];
const output = process.env["AP_REDPANDA_ATOMICITY_OUTPUT"] ?? "ap-cross-topic-publication.json";
const kafka = new Kafka({
  clientId: prefix,
  brokers: ["127.0.0.1:19092"],
  logLevel: logLevel.WARN,
  requestTimeout: 15_000,
  retry: { retries: 3 },
});
const admin = kafka.admin();
const ordinary = kafka.producer({ allowAutoTopicCreation: false });
const transactional = kafka.producer({
  transactionalId: prefix,
  idempotent: true,
  maxInFlightRequests: 1,
  transactionTimeout: 30_000,
  allowAutoTopicCreation: false,
});
const messages = (id: string) => [{ key: id, value: id }];
const destinations = (id: string) => topics.map(topic => ({ topic, messages: messages(id) }));
const barrier = prefix + "-barrier";
const timings = { ordinaryMs: [] as number[], transactionalMs: [] as number[] };
const created: string[] = [];

async function readThroughBarrier(readUncommitted: boolean): Promise<Record<string, string[]>> {
  const consumer = kafka.consumer({ groupId: prefix + (readUncommitted ? "-raw" : "-committed"), readUncommitted });
  const seen: Record<string, string[]> = Object.fromEntries(topics.map(t => [t, []]));
  const reached = new Set<string>();
  let crash: unknown;
  consumer.on(consumer.events.CRASH, ({ payload }) => { crash = payload.error; });
  await consumer.connect();
  try {
    for (const topic of topics) await consumer.subscribe({ topic, fromBeginning: true });
    await consumer.run({ eachMessage: async ({ topic, message }) => {
      assert.ok(topics.includes(topic));
      const value = message.value?.toString("utf8");
      if (value === barrier) reached.add(topic);
      else if (value !== undefined) seen[topic]!.push(value);
    } });
    const deadline = Date.now() + 30_000;
    while (reached.size !== topics.length) {
      if (crash) throw crash;
      if (Date.now() >= deadline) throw new Error("Consumer did not reach both end barriers");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return seen;
  } finally {
    await consumer.disconnect();
  }
}

try {
  await admin.connect();
  for (const topic of topics) {
    const made = await admin.createTopics({ waitForLeaders: true, topics: [{ topic, numPartitions: 1, replicationFactor: 1 }] });
    assert.ok(made, "Expected a fresh disposable topic");
    created.push(topic);
  }
  await ordinary.connect();
  await transactional.connect();

  // Acknowledged source write, simulated worker failure before second write.
  await ordinary.send({ topic: topics[0]!, messages: messages("partial"), acks: -1 });
  // Replaying the whole logical event repairs membership but duplicates source.
  await ordinary.sendBatch({ topicMessages: destinations("partial"), acks: -1 });

  // Equivalent failure boundary inside an explicit transaction.
  const aborted = await transactional.transaction();
  try {
    await aborted.send({ topic: topics[0]!, messages: messages("aborted"), acks: -1 });
  } finally {
    await aborted.abort();
  }
  const repaired = await transactional.transaction();
  try {
    await repaired.sendBatch({ topicMessages: destinations("repaired"), acks: -1 });
    await repaired.commit();
  } catch (error) {
    if (repaired.isActive()) await repaired.abort();
    throw error;
  }

  // Application-level replay after a successful commit can still duplicate an
  // event. This is why transactional visibility is not business idempotency.
  for (let i = 0; i < 2; i++) {
    const tx = await transactional.transaction();
    try {
      await tx.sendBatch({ topicMessages: destinations("committed-replay"), acks: -1 });
      await tx.commit();
    } catch (error) {
      if (tx.isActive()) await tx.abort();
      throw error;
    }
  }

  // Small alternating latency sample, not a production throughput benchmark.
  for (let i = 0; i < 12; i++) {
    let start = performance.now();
    await ordinary.sendBatch({ topicMessages: destinations("ordinary-" + i), acks: -1 });
    timings.ordinaryMs.push(performance.now() - start);
    start = performance.now();
    const tx = await transactional.transaction();
    try {
      await tx.sendBatch({ topicMessages: destinations("tx-" + i), acks: -1 });
      await tx.commit();
    } catch (error) {
      if (tx.isActive()) await tx.abort();
      throw error;
    }
    timings.transactionalMs.push(performance.now() - start);
  }

  await ordinary.sendBatch({ topicMessages: destinations(barrier), acks: -1 });
  const committed = await readThroughBarrier(false);
  const uncommitted = await readThroughBarrier(true);
  const count = (observed: Record<string, string[]>, topic: string, id: string) =>
    observed[topic]!.filter(value => value === id).length;
  const source = topics[0]!, firehose = topics[1]!;
  const assertions = {
    partialReplayDuplicatesSource: count(committed, source, "partial") === 2 && count(committed, firehose, "partial") === 1,
    abortedRecordActuallyWritten: count(uncommitted, source, "aborted") === 1 && count(uncommitted, firehose, "aborted") === 0,
    abortedRecordInvisible: topics.every(t => count(committed, t, "aborted") === 0),
    repairedPairExactlyOnce: topics.every(t => count(committed, t, "repaired") === 1),
    transactionDoesNotDeduplicateLogicalReplay: topics.every(t => count(committed, t, "committed-replay") === 2),
    latencySamplesComplete: topics.every(t => Array.from({length:12}, (_, i) =>
      count(committed, t, "ordinary-" + i) === 1 && count(committed, t, "tx-" + i) === 1).every(Boolean)),
  };
  const evidence = { version: 1, topics, assertions, timings, committed, uncommitted,
    limitations: ["single broker RF1", "explicit abort, not broker crash", "modeled failure between sends, not failure inside sendBatch", "no deployed producer changes", "no cross-store exactly-once guarantee"] };
  await writeFile(output, JSON.stringify(evidence, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(evidence));
  assert.ok(Object.values(assertions).every(Boolean), "Cross-topic publication proof failed");
} finally {
  await Promise.allSettled([ordinary.disconnect(), transactional.disconnect()]);
  try {
    if (created.length) await admin.deleteTopics({ topics: created });
  } finally {
    await admin.disconnect();
  }
}
