import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import Redis from "ioredis";
import { Kafka, logLevel } from "kafkajs";
import { ensureRedpandaCompressionCodec } from "../src/streams/kafka-compression.js";

const sidecarUrl = process.env["ZERO_TARGET_SIDECAR_URL"] ?? "http://127.0.0.1:8080";
const sidecarToken = process.env["SIDECAR_TOKEN"];
const workerUrl = process.env["ZERO_TARGET_WORKER_URL"];
const redisUrl = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379";
const outboundStreamKey = process.env["OUTBOUND_STREAM_KEY"] ?? "ap:queue:outbound:v1";
const brokers = (process.env["REDPANDA_BROKERS"] ?? "127.0.0.1:19092")
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);
const stream1Topic = process.env["STREAM1_TOPIC"] ?? "ap.stream1.local-public.v1";
const firehoseTopic = process.env["FIREHOSE_TOPIC"] ?? "ap.firehose.v1";
const outputPath = process.env["ZERO_TARGET_STREAM1_PROOF_OUTPUT"] ?? "zero-target-stream1-proof.json";
const fanout = process.env["OUTBOX_FANOUT_FIXTURE"] === "true";
const outboxIntentStreamKey = process.env["OUTBOX_INTENT_STREAM_KEY"] ?? "ap:queue:outbox-intent:v1";
if (fanout && (process.env["CI"] !== "true" || redisUrl !== "redis://127.0.0.1:6379"
  || sidecarUrl !== "http://127.0.0.1:8080" || (workerUrl && workerUrl !== "http://127.0.0.1:8081")
  || brokers.length !== 1 || brokers[0] !== "127.0.0.1:19092")) {
  throw new Error("Nonzero fanout proof requires the disposable CI loopback stack");
}

if (!sidecarToken) throw new Error("SIDECAR_TOKEN is required");
if (brokers.length === 0) throw new Error("REDPANDA_BROKERS must contain at least one broker");

// The proof is an independent KafkaJS consumer process. Register the same
// codec table the sidecar uses so the proof verifies the actual wire batch
// rather than depending on an unrelated import side effect in the producer.
ensureRedpandaCompressionCodec();

const proofId = `${fanout ? "fanout" : "zero-target"}-${randomUUID()}`;
const intentId = `apdm-v1-${proofId}`;
const activityId = `urn:${proofId}:activity`;
const actorUri = `https://local.example/users/${proofId}`;
const createdAt = new Date().toISOString();
const sharedInbox = "https://shared.example/inbox";
const personalInbox = "https://personal.example/users/carol/inbox";
const expectedInboxes = fanout ? [personalInbox, sharedInbox] : [];
const authority = { schema: "ap.delivery-plan.v1", intentId };
const targets = fanout ? [
  { inboxUrl: "https://shared.example/users/alice/inbox", sharedInboxUrl: sharedInbox, apdmAuthority: authority },
  { inboxUrl: "https://shared.example/users/bob/inbox", sharedInboxUrl: sharedInbox, apdmAuthority: authority },
  { inboxUrl: personalInbox, sharedInboxUrl: "https://personal.example/inbox", apdmAuthority: authority },
] : [];

const redis = new Redis(redisUrl, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
});
await redis.connect();
const outboundLengthBefore = await redis.xlen(outboundStreamKey);

const outboundRequest = {
  method: "POST",
  headers: {
    authorization: `Bearer ${sidecarToken}`,
    "content-type": "application/json",
    "x-apdm-intent-id": intentId,
  },
  body: JSON.stringify({
    actorUri,
    activityId,
    activity: {
      id: activityId,
      type: "Create",
      actor: actorUri,
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      object: {
        id: `urn:${proofId}:note`,
        type: "Note",
        content: fanout ? "ADSP synthetic fanout queue proof" : "ADSP zero-target local public Stream1 proof",
        published: createdAt,
      },
    },
    remoteTargets: targets,
    meta: {
      visibility: "public",
      isPublicActivity: true,
      isPublicIndexable: true,
      deliveryPlanIntentId: intentId,
      deliveryPlanSchema: "ap.delivery-plan.v1",
    },
  }),
};
async function postOutbox(url: string, token: string) {
  return fetch(`${url.replace(/\/$/u, "")}/webhook/outbox`, {
    ...outboundRequest,
    headers: { ...outboundRequest.headers, authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  });
}

async function readRole(url: string, expectedWorker: boolean, expectedAdmission: boolean) {
  const reply = await fetch(`${url.replace(/\/$/u, "")}/ready`, { signal: AbortSignal.timeout(5000) });
  if (!reply.ok) throw new Error("fixture role not ready: " + reply.status);
  const state = await reply.json() as { workers?: { outboxIntent?: boolean; outbound?: boolean }; admission?: { outboxWebhook?: boolean } };
  if (state.workers?.outboxIntent !== expectedWorker || state.workers?.outbound !== false || state.admission?.outboxWebhook !== expectedAdmission) {
    throw new Error("fixture role does not match expected worker/admission configuration");
  }
}

let splitRoleVerified = false;
if (workerUrl) {
  if (!sidecarToken) throw new Error("SIDECAR_TOKEN is required");
  if (workerUrl === sidecarUrl) throw new Error("split fixture requires distinct HTTP listeners");
  await readRole(sidecarUrl, false, true);
  await readRole(workerUrl, true, false);
  // A valid request to the worker-only listener must not enter the queue.
  const refused = await postOutbox(workerUrl, sidecarToken);
  await refused.text();
  if (refused.status !== 503) throw new Error("worker-only outbox admission was not refused");
  const observation = await fetch(`${workerUrl.replace(/\/$/u, "")}/webhook/outbox-observation`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${sidecarToken}`,
      "content-type": "application/json",
      "x-event-id": proofId + "-observation",
      "x-event-schema": "ap.outbox.committed.v1",
    },
    body: JSON.stringify({ actorUri, activityId, activity: {
      id: activityId, type: "Create", actor: actorUri,
    } }),
    signal: AbortSignal.timeout(5000),
  });
  await observation.text();
  if (observation.status !== 503) throw new Error("worker-only observation admission was not refused");
  const unauthorized = await postOutbox(sidecarUrl, "not-the-fixture-token");
  await unauthorized.text();
  if (unauthorized.status !== 401) throw new Error("producer-only authentication gate was weakened");
  splitRoleVerified = true;
} else {
  await readRole(sidecarUrl, true, true);
}
const response = await postOutbox(sidecarUrl, sidecarToken);

const acknowledgementText = await response.text();
let acknowledgement: unknown;
try {
  acknowledgement = acknowledgementText.length > 0 ? JSON.parse(acknowledgementText) : null;
} catch {
  acknowledgement = acknowledgementText;
}

if (response.status !== 202) {
  throw new Error(`zero-target durable handoff returned ${response.status}: ${acknowledgementText}`);
}
if (
  !acknowledgement ||
  typeof acknowledgement !== "object" ||
  Array.isArray(acknowledgement) ||
  (acknowledgement as Record<string, unknown>)["accepted"] !== true
) {
  throw new Error("zero-target durable handoff did not return accepted=true");
}

const kafka = new Kafka({
  clientId: `${proofId}-consumer`,
  brokers,
  logLevel: logLevel.WARN,
  retry: { initialRetryTime: 100, retries: 8 },
});
const consumer = kafka.consumer({ groupId: `${proofId}-group` });
await consumer.connect();
await consumer.subscribe({ topic: stream1Topic, fromBeginning: true });
await consumer.subscribe({ topic: firehoseTopic, fromBeginning: true });

const observed = new Map<string, number>([
  [stream1Topic, 0],
  [firehoseTopic, 0],
]);

await consumer.run({
  eachMessage: async ({ topic, message }) => {
    if (!message.value) return;
    let parsed: any;
    try {
      parsed = JSON.parse(message.value.toString("utf8"));
    } catch {
      return;
    }
    if (parsed?.activity?.id !== activityId) return;
    if (parsed?.outboxIntentId !== intentId) {
      throw new Error(`matching activity carried unexpected outboxIntentId on ${topic}`);
    }
    observed.set(topic, (observed.get(topic) ?? 0) + 1);
  },
});

const deadline = Date.now() + 20_000;
while (Date.now() < deadline) {
  if ((observed.get(stream1Topic) ?? 0) >= 1 && (observed.get(firehoseTopic) ?? 0) >= 1
      && await redis.xlen(outboxIntentStreamKey) === 0
      && await redis.xlen(outboundStreamKey) === outboundLengthBefore + expectedInboxes.length) break;
  await new Promise(resolve => setTimeout(resolve, 100));
}

// Verify the acknowledged durable intent and actual ready jobs. These
// reserved .example targets are never sent HTTP: every fixture role declares
// outbound=false above. The proof stops at the durable fanout boundary.
let replayAccepted = false;
if (fanout && await redis.xlen(outboxIntentStreamKey) === 0 && await redis.xlen(outboundStreamKey) === outboundLengthBefore + expectedInboxes.length) {
  const replay = await postOutbox(sidecarUrl, sidecarToken);
  replayAccepted = replay.status === 202;
  await replay.text();
  const replayDeadline = Date.now() + 10_000;
  while (Date.now() < replayDeadline && await redis.xlen(outboxIntentStreamKey) !== 0) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
await new Promise(resolve => setTimeout(resolve, 500));
await consumer.disconnect();
const outboundLengthAfter = await redis.xlen(outboundStreamKey);
const remainingIntentEntries = await redis.xlen(outboxIntentStreamKey);
const jobs = fanout ? (await redis.xrange(outboundStreamKey, "-", "+", "COUNT", 10)).map(([id, pairs]) => {
  const fields: Record<string, string> = {};
  for (let n = 0; n < pairs.length; n += 2) fields[pairs[n]!] = pairs[n + 1]!;
  return { id, fields };
}).filter(job => job.fields["activityId"] === activityId) : [];
const exactJobs = jobs.length === expectedInboxes.length &&
  JSON.stringify(jobs.map(job => job.fields["targetInbox"]).sort()) === JSON.stringify(expectedInboxes) &&
  jobs.every(({ fields }) => {
    const inbox = fields["targetInbox"]!;
    const body = JSON.parse(fields["activity"]!);
    const meta = JSON.parse(fields["meta"]!);
    return fields["actorUri"] === actorUri && fields["targetDomain"] === new URL(inbox).hostname &&
      fields["jobId"] === `${activityId}::${inbox}` && fields["attempt"] === "0" &&
      body.id === activityId && body.actor === actorUri && meta.deliveryPlanIntentId === intentId;
  });
await redis.quit();

const assertions = {
  roleConfigurationVerified: workerUrl ? splitRoleVerified : true,
  acceptedDurably: response.status === 202,
  stream1ExactlyOnceInHealthyRun: (observed.get(stream1Topic) ?? 0) === 1,
  firehoseExactlyOnceInHealthyRun: (observed.get(firehoseTopic) ?? 0) === 1,
  ...(fanout ? {
    normalizedThreeRecipientsToTwoJobs: (acknowledgement as Record<string, unknown>)["jobCount"] === 2 &&
      (acknowledgement as Record<string, unknown>)["inputTargetCount"] === 3,
    durableJobsMatchAuthoritativeFanout: exactJobs && outboundLengthAfter === outboundLengthBefore + 2,
    replayAcceptedWithoutAdditionalFanout: replayAccepted && outboundLengthAfter === outboundLengthBefore + 2,
    sourceIntentsDrained: remainingIntentEntries === 0,
  } : { noOutboundJobCreated: outboundLengthAfter === outboundLengthBefore }),
};
const ok = Object.values(assertions).every(Boolean);
const evidence = {
  version: 1,
  proofId,
  intentId,
  activityId,
  topology: workerUrl ? "split" : "combined",
  splitRoleVerified,
  workload: fanout ? "nonzero-fanout" : "zero-target",
  ...(fanout ? { replayAccepted, sourceIntentEntries: remainingIntentEntries, jobs: jobs.map(({ id, fields }) => ({
    streamId: id, jobId: fields["jobId"], targetInbox: fields["targetInbox"], targetDomain: fields["targetDomain"],
  })) } : {}),
  topics: { stream1: stream1Topic, firehose: firehoseTopic },
  acknowledgement,
  observed: {
    stream1Count: observed.get(stream1Topic) ?? 0,
    firehoseCount: observed.get(firehoseTopic) ?? 0,
  },
  outboundStream: {
    key: outboundStreamKey,
    before: outboundLengthBefore,
    after: outboundLengthAfter,
  },
  assertions,
  ok,
};

await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
if (!ok) process.exitCode = 1;