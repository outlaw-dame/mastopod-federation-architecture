import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { ExternalLabelReceiptJournal } from "../src/admin/moderation/external-label-receipt-journal.js";
import { encodeVerifiedLabelFrame } from "../src/admin/moderation/label-stream-frame.js";
import { createAtLabelEmitter } from "../src/admin/moderation/label-emitter.js";
import { InMemoryModerationBridgeStore } from "../src/admin/moderation/store.memory.js";
import { Kafka, logLevel } from "kafkajs";
import Redis from "ioredis";
import { ensureDefaultModuleConfigs } from "../src/admin/mrf/bootstrap.js";
import { COMMUNITY_HASHTAG_PROFILE, COMMUNITY_SAFETY_PROFILE } from "../src/admin/mrf/community-safety-profile.js";
import { RedisMRFAdminStore } from "../src/admin/mrf/store.redis.js";
import { evaluateActivityPubSubjectPolicy } from "../src/mrf/ActivityPubSubjectPolicy.js";
import { evaluateMediaSignalPolicy } from "../src/media/MediaSignalPolicy.js";
import { MediaAssetSyncConsumer } from "../src/media/MediaAssetSyncConsumer.js";

if (process.env.CI !== "true" || process.env.PAPEL_MEDIA_BROKER_PROOF !== "confirmed" ||
    process.env.REDPANDA_BROKERS !== "127.0.0.1:19092" || process.env.REDIS_URL !== "redis://127.0.0.1:6379" ||
    process.env.ENABLE_EVENT_PUBLISH !== "true") throw Error("Disposable local CI only");
const { publishMediaEvent } = await import("../../media-pipeline-sidecar/src/events/redpandaProducer.ts");
const token = randomUUID(), suffix = randomUUID();
const topic = "proof.media.asset." + suffix, group = "proof-media-" + suffix;
const prefix = "proof:mrf:" + suffix;
const kafka = new Kafka({ brokers: ["127.0.0.1:19092"], logLevel: logLevel.NOTHING, requestTimeout: 10000, retry: { retries: 2 } });
const admin = kafka.admin();
const redis = new Redis("redis://127.0.0.1:6379", { maxRetriesPerRequest: 1, connectTimeout: 5000 });
redis.on("error", () => undefined);
const store = new RedisMRFAdminStore(redis, { prefix });
const received = new Map<string, any>();
const attempts = new Map<string, number>();
let callbackError: Error | null = null;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/internal/media-pipeline/assets");
    assert.equal(req.headers.authorization, "Bearer " + token);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      assert(size <= 65536, "fixture exceeds request limit");
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const id = body.asset.assetId;
    assert(["fixture-one", "fixture-two"].includes(id));
    const n = (attempts.get(id) ?? 0) + 1;
    attempts.set(id, n);
    assert.equal(body.sourceTopic, topic);
    assert.equal(body.sourcePartition, 0);
    assert.equal(body.sourceOffset, id === "fixture-one" ? "0" : "1");
    assert.equal(body.moderation.appliedAction, "reject");
    assert.deepEqual(body.moderation.matchedLabels, ["fixture-blocked"]);
    const trace = await store.getTrace(body.moderation.traceId);
    assert.equal(trace?.action, "reject");
    assert.equal(trace?.activityId, id);
    if (id === "fixture-one" && n === 1) {
      res.writeHead(503).end("fixture retry");
      return;
    }
    received.set(id, body);
    res.writeHead(200).end("{}");
  } catch (error) {
    callbackError = error instanceof Error ? error : Error("callback failure");
    res.writeHead(500).end("fixture assertion failed");
  }
});
async function waitFor(check: () => Promise<boolean>, label: string, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (callbackError) throw callbackError;
    if (await check()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw Error("Timed out: " + label);
}
let consumer: MediaAssetSyncConsumer | undefined;
let failure: unknown;
const timeout = setTimeout(() => { console.error("MEDIA_MRF_PROOF_DEADLINE"); process.exit(1); }, 100000);
try {
  await admin.connect();
  assert.equal(await admin.createTopics({ waitForLeaders: true, topics: [{ topic, numPartitions: 1, replicationFactor: 1 }] }), true);
  await ensureDefaultModuleConfigs(store, () => new Date().toISOString());
  // Prove v3 migration against actual Valkey with two independent connections.
  const otherRedis = redis.duplicate();
  otherRedis.on("error", () => undefined);
  try {
    // Isolated signed inbound label receipts and checkpoint recovery.
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
    const did = "did:plc:abcdefghijklmnopqrstuvwx";
    const authority = { did, key: publicKey, keyId: did + "#atproto_label",
      endpoint: "https://labeler.fixture.invalid", publicKeyMultibase: "fixture-only" };
    const emitter = createAtLabelEmitter(new InMemoryModerationBridgeStore(), {
      labelerDid: did, signingKeyHex: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"),
      now: () => "2026-12-12T00:00:00.000Z" });
    const label = await emitter.emit({ uri: "did:plc:alice", val: "spam" });
    const neg = await emitter.negate("did:plc:alice", "spam");
    const journal = new ExternalLabelReceiptJournal(redis, prefix);
    const restarted = new ExternalLabelReceiptJournal(otherRedis, prefix);
    const firstFrame = encodeVerifiedLabelFrame(7, label, authority);
    const nextFrame = encodeVerifiedLabelFrame(19, neg, authority);
    assert.equal(await journal.cursor(authority), 0);
    assert.equal(await journal.append(0, firstFrame, authority), "appended");
    assert.equal(await restarted.cursor(authority), 7);
    await assert.rejects(restarted.cursor({ ...authority, endpoint: "https://changed.fixture.invalid" }), /authority/);
    assert.equal(await restarted.append(0, firstFrame, authority), "duplicate");
    assert.equal(await restarted.append(7, encodeVerifiedLabelFrame(7, neg, authority), authority), "conflict");
    assert.equal(await restarted.append(0, nextFrame, authority), "stale");
    assert.equal(await restarted.append(7, nextFrame, { ...authority, endpoint: "https://changed.fixture.invalid" }), "authority-changed");
    const concurrent = await Promise.all([journal.append(7, nextFrame, authority), restarted.append(7, nextFrame, authority)]);
    assert.deepEqual(concurrent.sort(), ["appended", "duplicate"]);
    assert.equal(await restarted.cursor(authority), 19);
    const signal = new AbortController().signal;
    const third = encodeVerifiedLabelFrame(23, label, authority);
    await assert.rejects(restarted.receive(authority, async function* (cursor) {
      assert.equal(cursor, 19);
      yield nextFrame;
      yield third;
      throw Error("fixture disconnect");
    }, signal), /fixture disconnect/);
    assert.equal(await journal.receive(authority, async function* (cursor) {
      assert.equal(cursor, 23);
      yield encodeVerifiedLabelFrame(27, neg, authority);
    }, signal), 27);
    await assert.rejects(journal.receive(authority, async function* () {
      yield encodeVerifiedLabelFrame(27, label, authority);
      yield encodeVerifiedLabelFrame(28, label, authority);
    }, signal), /conflict/);
    assert.equal(await restarted.cursor(authority), 27);
    const aborted = new AbortController();
    await assert.rejects(journal.receive(authority, async function* () {
      aborted.abort();
      yield encodeVerifiedLabelFrame(28, label, authority);
    }, aborted.signal), { name: "AbortError" });
    assert.equal(await restarted.cursor(authority), 27);

    // Hold a disposable async iterator across cancellation. Admission is
    // retained until actual work settles, not merely until signal abort.
    const paused = new AbortController();
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const heldReceive = journal.receive(authority, async function* (cursor) {
      assert.equal(cursor, 27);
      entered();
      await held;
      yield encodeVerifiedLabelFrame(28, label, authority);
    }, paused.signal);
    // Attach rejection observation immediately; the proof releases the
    // iterator in finally even if a control fails.
    const observed = heldReceive.then(() => null, error => error);
    try {
      await Promise.race([ready, observed.then(error => { throw error ?? Error("receive ended before fixture readiness"); })]);
      const unexpected = async function* () { throw Error("unexpected transport admission"); };
      await assert.rejects(journal.receive(authority, unexpected, signal), /capacity/);
      paused.abort();
      await assert.rejects(journal.receive(authority, unexpected, signal), /capacity/);
    } finally { release(); }
    assert.equal((await observed)?.name, "AbortError");
    assert.equal(await restarted.cursor(authority), 27);
    assert.equal(await journal.receive(authority, async function* (cursor) { assert.equal(cursor, 27); }, signal), 27);
    // Four distinct, empty fixture sources may hold slots; the fifth must
    // not reach transport. No remote service is contacted by this proof.
    const sources = ["a","b","c","d","e"].map(c => {
      const did = "did:plc:" + c.repeat(24);
      return { ...authority, did, keyId: did + "#atproto_label" };
    });
    let started = 0, readyAll!: () => void, finishAll!: () => void;
    const readyAllSources = new Promise<void>(resolve => { readyAll = resolve; });
    const finishAllSources = new Promise<void>(resolve => { finishAll = resolve; });
    const occupied = sources.slice(0, 4).map(source => journal.receive(source, async function* (cursor) {
      assert.equal(cursor, 0);
      if (++started === 4) readyAll();
      await finishAllSources;
    }, signal));
    const occupiedDone = Promise.allSettled(occupied);
    try {
      await Promise.race([readyAllSources, ...occupied.map(work => work.then(() => { throw Error("fixture receive ended early"); }))]);
      await assert.rejects(journal.receive(sources[4]!, async function* () { throw Error("unexpected fifth transport"); }, signal), /capacity/);
    } finally { finishAll(); }
    assert.deepEqual(await occupiedDone, Array.from({length:4}, () => ({status:"fulfilled",value:0})));
    assert.equal(await journal.receive(sources[4]!, async function* (cursor) { assert.equal(cursor, 0); }, signal), 0);
    console.log("EXTERNAL_LABEL_RECEIVE_CAPACITY_OK heldThroughAbort=true cursorUnchanged=true recovered=true maxActive=4");

    const fence = await restarted.cursor(authority);
    const page1 = await restarted.readPage(authority, 0, fence, 2);
    assert.deepEqual(page1.map(row => row.seq), [7, 19]);
    const page2 = await journal.readPage(authority, page1.at(-1)!.seq, fence, 2);
    assert.deepEqual(page2.map(row => row.seq), [23, 27]);
    assert.deepEqual(await journal.readPage(authority, fence, fence), []);
    await assert.rejects(journal.readPage(authority, 0, fence, 9), /page/);
    await assert.rejects(journal.readPage({ ...authority, endpoint: "https://changed.fixture.invalid" }, 0, fence), /authority/);
    // A fence excludes later entries; sparse sequence gaps are not completeness.
    assert.deepEqual((await journal.readPage(authority, 0, 19)).map(row => row.seq), [7, 19]);
    // Two independent clients contend for the same bounded projection page.
    assert.equal(await journal.projectedCursor(authority), 0);
    const projection = await Promise.all([
      journal.projectPage(authority, 0, fence, 2), restarted.projectPage(authority, 0, fence, 2),
    ]);
    assert.deepEqual(projection.map(result => result.status).sort(), ["advanced", "stale"]);
    assert(projection.every(result => result.cursor === 19));
    assert.equal(await restarted.projectedCursor(authority), 19);
    assert.deepEqual(await restarted.projectPage(authority, 19, fence, 2), { status: "advanced", cursor: 27 });
    assert.deepEqual(await journal.projectPage(authority, 27, fence), { status: "empty", cursor: 27 });
    await assert.rejects(journal.projectPage(authority, 27, 28), /fence/);
    await assert.rejects(journal.projectedCursor({ ...authority, endpoint: "https://changed.fixture.invalid" }), /authority/);
    const projectionKey = prefix + ":external-label-projection:{" + createHash("sha256").update(did).digest("hex") + "}";
    const subject = createHash("sha256").update(label.uri).digest("hex");
    // Four receipts for the same synthetic subject; positives and negations
    // remain distinct signed receipt references, not effective decisions.
    assert.equal(await redis.hlen(projectionKey), 10);
    for (const seq of [7, 19, 23, 27]) {
      const referenced = await redis.hget(projectionKey, "receipt:" + seq + "-0");
      assert.match(referenced ?? "", /^[a-f0-9]{64}$/);
      assert.equal(await redis.hget(projectionKey, "subject:" + subject + ":" + seq + "-0"), referenced);
    }
    assert.deepEqual(await journal.auditProjectedPage(authority, 0, fence, 2),
      { cursor: 19, receipts: 2, references: 2 });
    assert.deepEqual(await restarted.auditProjectedPage(authority, 19, fence, 2),
      { cursor: 27, receipts: 2, references: 2 });
    const partialAudit = await journal.auditProjectionChunk(authority, 0, fence, { maxPages: 1, pageLimit: 2 });
    assert.deepEqual(partialAudit, { cursor: 19, receipts: 2, references: 2, pages: 1, reachedFence: false });
    assert.deepEqual(await restarted.auditProjectionChunk(authority, partialAudit.cursor, fence, { pageLimit: 2 }),
      { cursor: 27, receipts: 2, references: 2, pages: 1, reachedFence: true });
    assert.deepEqual(await journal.auditProjectionChunk(authority, 0, fence, { pageLimit: 1 }),
      { cursor: 27, receipts: 4, references: 4, pages: 4, reachedFence: true });
    assert.deepEqual(await journal.auditProjectionChunk(authority, fence, fence),
      { cursor: fence, receipts: 0, references: 0, pages: 0, reachedFence: true });
    await assert.rejects(journal.auditProjectionChunk(authority, 0, fence, { maxPages: 5 }), /chunk/);
    await assert.rejects(journal.auditProjectionChunk(authority, 28, 28), /fence/);
    const stoppedAudit = new AbortController();
    stoppedAudit.abort();
    await assert.rejects(journal.auditProjectionChunk(authority, 0, fence, { signal: stoppedAudit.signal }), {name:"AbortError"});
    assert.equal(await journal.projectedCursor(authority), fence);
    console.log("EXTERNAL_LABEL_AUDIT_CHUNK_OK partialResumed=true originalCheckpoint=true boundedPages=4 abortRefused=true");
    await assert.rejects(journal.auditProjectedPage(authority, 0, 28), /fence/);
    await assert.rejects(journal.auditProjectedPage({ ...authority, endpoint: "https://changed.fixture.invalid" }, 0, fence), /authority/);
    const expectedReference = "subject:" + subject + ":7-0";
    const originalReference = await redis.hget(projectionKey, expectedReference);
    assert(originalReference);
    await redis.hdel(projectionKey, expectedReference);
    await assert.rejects(journal.auditProjectedPage(authority, 0, fence, 2), /audit refused/);
    await assert.rejects(journal.auditProjectionChunk(authority, 0, fence, { pageLimit: 1 }), /audit refused/);
    assert.equal(await journal.projectedCursor(authority), 27);
    assert.equal(await redis.hget(projectionKey, expectedReference), null); // no automatic repair
    await redis.hset(projectionKey, expectedReference, originalReference);
    assert.deepEqual(await journal.auditProjectedPage(authority, 0, fence, 2), { cursor: 19, receipts: 2, references: 2 });
    console.log("EXTERNAL_LABEL_PROJECTION_AUDIT_OK checked=4 missingReferenceRefused=true unchangedCursor=true");
    console.log("EXTERNAL_LABEL_PROJECTION_PROOF=" + JSON.stringify({ ordered: [7, 19, 23, 27], cursor: 27, concurrentCas: true, fenced: true, sourceScoped: true, referencesOnly: true }));
    // Simulate a damaged checkpoint only in the unique, disposable fixture stream.
    const receiptKey = prefix + ":external-label-receipts:{" + createHash("sha256").update(did).digest("hex") + "}";
    const [, fields] = (await redis.xrevrange(receiptKey, "+", "-", "COUNT", 1))[0]!;
    await redis.xadd(receiptKey, "28-0", ...fields);
    await assert.rejects(restarted.cursor(authority), /cursor/);
    fields[3] = "0".repeat(64);
    await redis.xadd(receiptKey, "29-0", ...fields);
    await assert.rejects(restarted.cursor(authority), /Corrupt/);
    await assert.rejects(restarted.readPage(authority, 27, 29), /cursor|Corrupt/);
    console.log("EXTERNAL_LABEL_REPLAY_PAGE_PROOF=" + JSON.stringify({ ordered: [7, 19, 23, 27], fenced: true, changedAuthorityRejected: true, damagedBatchRejected: true }));
    console.log("EXTERNAL_LABEL_RECEIPT_PROOF=" + JSON.stringify({ atomicReceipt: true, reconnectCursor: 27, duplicate: true, conflict: true, stale: true, authorityChange: true }));
    const migrationPrefix = prefix + ":migration";
    const first = new RedisMRFAdminStore(redis, { prefix: migrationPrefix });
    const second = new RedisMRFAdminStore(otherRedis, { prefix: migrationPrefix });
    const now = () => new Date().toISOString();
    await ensureDefaultModuleConfigs(first, now, COMMUNITY_SAFETY_PROFILE);
    const v1 = await first.getModuleConfig("keyword-filter");
    assert(v1);
    await Promise.all([ensureDefaultModuleConfigs(first, now, COMMUNITY_HASHTAG_PROFILE),
      ensureDefaultModuleConfigs(second, now, COMMUNITY_HASHTAG_PROFILE)]);
    const v3 = await second.getModuleConfig("keyword-filter");
    assert(v3);
    assert.equal(v3.revision, 1);
    assert.equal(v3.mode, "dry-run");
    assert.equal(v3.config.action, "label");
    assert.equal(v3.updatedBy, "system:community-safety-v3");
    assert.deepEqual(await first.getModuleConfig("keyword-filter"), v3);
    assert.equal(await first.compareAndSetModuleConfig("keyword-filter", v1, v3), false);
    const edited = { ...v3, enabled: false, revision: 2, updatedBy: "fixture-operator" };
    await second.setModuleConfig("keyword-filter", edited);
    await first.initializeModuleConfig("keyword-filter", v1);
    assert.deepEqual(await second.getModuleConfig("keyword-filter"), edited);
    assert.equal(await first.compareAndSetModuleConfig("keyword-filter", v3, { ...v3, revision: 2 }), false);
    await ensureDefaultModuleConfigs(first, now, COMMUNITY_HASHTAG_PROFILE);
    assert.deepEqual(await second.getModuleConfig("keyword-filter"), edited);
    console.log("MRF_PROFILE_MIGRATION_PROOF=" + JSON.stringify({ concurrentReplicas: true, staleWriteRejected: true, operatorEditPreserved: true, revision: v3.revision, mode: v3.mode }));
  } finally { otherRedis.disconnect(); }
  const ap = await store.getModuleConfig("activitypub-subject-policy");
  assert(ap);
  await store.setModuleConfig("activitypub-subject-policy", { ...ap, enabled: true, mode: "enforce",
    config: { ...ap.config, rules: [{ id: "fixture-rule", action: "reject", actorUri: "https://fixture.invalid/actor" }] } });
  const reject = await evaluateActivityPubSubjectPolicy(store, { activityId: "https://fixture.invalid/activity", actorUri: "https://fixture.invalid/actor", visibility: "public" });
  assert.equal(reject?.appliedAction, "reject");
  assert.equal((await store.getTrace(reject!.traceId))?.action, "reject");
  const media = await store.getModuleConfig("media-policy");
  assert(media);
  await store.setModuleConfig("media-policy", { ...media, enabled: true, mode: "enforce", config: {
    ...media.config, blockedLabels: ["fixture-blocked"], sensitiveLabels: [], trustedSources: ["fixture-model"],
    minBlockedConfidence: 0.8, blockedAction: "reject"
  } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const newConsumer = () => new MediaAssetSyncConsumer({
    brokers: ["127.0.0.1:19092"], clientId: "fixture", consumerGroupId: group, mediaAssetTopic: topic,
    activityPodsBaseUrl: "http://127.0.0.1:" + address.port, activityPodsBearerToken: token,
    requestTimeoutMs: 3000, retryPolicy: { maxAttempts: 4, baseDelayMs: 50, maxDelayMs: 200, jitter: "full" }
  }, undefined, async (event) => evaluateMediaSignalPolicy(store, {
    activityId: event.asset.assetId, actorId: event.asset.ownerId, signals: event.signals
  }));
  consumer = newConsumer();
  await consumer.start();
  await waitFor(async () => (await admin.describeGroups([group])).groups[0]?.state === "Stable", "group join");
  const event = (id: string) => ({ asset: { assetId: id, ownerId: "fixture-owner",
    canonicalUrl: "https://fixture.invalid/" + id, mimeType: "image/webp" },
    signals: [{ source: "fixture-model", labels: ["fixture-blocked"], confidence: 0.95 }] });
  // Give the consumer its initial offset before publication; no live data or queue is touched.
  await new Promise(r => setTimeout(r, 6000));
  await publishMediaEvent(topic, event("fixture-one"));
  await waitFor(async () => received.has("fixture-one"), "retry and sync receipt");
  assert.equal(attempts.get("fixture-one"), 2);
  const committed = async (expected: string) => {
    const offsets = await admin.fetchOffsets({ groupId: group, topics: [topic], resolveOffsets: false });
    return offsets[0]?.partitions[0]?.offset === expected;
  };
  await waitFor(() => committed("1"), "first durable offset");
  await consumer.stop();
  // An event published during consumer downtime must survive its restart.
  await publishMediaEvent(topic, event("fixture-two"));
  consumer = newConsumer();
  await consumer.start();
  await waitFor(async () => received.has("fixture-two"), "reconnect and consume missed event");
  // The consumer commits at a time/record threshold, so this second message
  // may not immediately commit. Acknowledgment and source offset are verified.
  assert.equal(attempts.get("fixture-two"), 1);
  assert.equal(received.size, 2);
  assert.equal(attempts.get("fixture-one"), 2, "committed event was replayed");
  console.log(JSON.stringify({ ok:true, actualApPolicyTrace:true, mediaPolicyTraces:2, retry503:true,
    committedFirstOffset:true, restartDeliveredSecond:true, committedFirstNotReplayed:true,
    compression:process.env.REDPANDA_COMPRESSION ?? "gzip" }));
} catch (error) { failure = error; }
finally {
  clearTimeout(timeout);
  await consumer?.stop().catch(() => undefined);
  server.closeAllConnections();
  if (server.listening) await new Promise<void>(r => server.close(() => r()));
  await admin.disconnect().catch(() => undefined);
  // Only the disposable broker and Valkey are used; the workflow removes both.
  redis.disconnect();
}
if (failure) { console.error(failure); process.exit(1); }
process.exit(0); // The existing media publisher owns its process-lifetime connection.
