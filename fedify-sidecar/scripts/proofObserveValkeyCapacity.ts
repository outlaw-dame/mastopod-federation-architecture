import { createClient } from "redis";
import { observeValkeyCapacity } from "./observe-valkey-capacity.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error("PROOF FAILED: " + message);
}
// Fixed isolated CI port/database; never accepts arbitrary URL.
if (process.env.VALKEY_DIAGNOSTIC_URL !== "redis://127.0.0.1:16400/4" || process.env.CI !== "true") throw Error("Disposable CI server required");
const client = createClient({ url: process.env.VALKEY_DIAGNOSTIC_URL, socket: { reconnectStrategy: false } });
client.on("error", () => undefined);
const stream = "ap:queue:outbound:v1", retry = stream + ":delayed:v1", group = "sensitive-group-fixture";
const retryPayload = stream + ":delayed-payload:v1";
const intent = "ap:queue:outbox-intent:v1", intentRetry = intent + ":delayed:v1", intentPayload = intent + ":delayed-payload:v1";
const secret = "not-a-live-secret-restricted-fixture";
try {
  await client.connect();
  assert(await client.dbSize() === 0, "nonempty diagnostic fixture");
  await client.xGroupCreate(stream, group, "0", { MKSTREAM: true });
  await client.xAdd(stream, "*", { payload: secret });
  await client.xAdd(stream, "*", { payload: secret });
  await client.xReadGroup(group, "sensitive-consumer-fixture", [{ key: stream, id: ">" }], { COUNT: 1 });
  await client.zAdd(retry, [{ score: Date.now(), value: secret }]);
  await client.hSet(retryPayload, secret, secret);
  await client.zAdd(intentRetry, [{ score: Date.now(), value: secret }, { score: Date.now()+1, value: secret+"-2" }]);
  await client.hSet(intentPayload, { [secret]: secret, [secret+"-2"]: secret });
  await client.set("sensitive-cache-key-fixture", secret);
  const before = await client.xPending(stream, group);
  let commands = 0;
  const result = await observeValkeyCapacity(args => {
    commands++;
    assert(["INFO","DBSIZE","TYPE","MEMORY","XLEN","ZCARD","HLEN","XINFO","XPENDING","SCAN"].includes(args[0]!), "nonread command");
    return client.sendCommand(args);
  }, "federation");
  const after = await client.xPending(stream, group);
  const encoded = JSON.stringify(result);
  for (const value of [secret, group, "sensitive-consumer-fixture", "sensitive-cache-key-fixture", stream, retryPayload, intentRetry, intentPayload]) {
    assert(!encoded.includes(value), "sensitive data leaked into observation");
  }
  const ready = result.lanes.find(l => l.lane === "outbound"), delayed = result.lanes.find(l => l.lane === "outbound_delayed");
  assert(result.globalInfo.memory.available && (result.globalInfo.memory.fields.used_memory ?? 0) > 0, "INFO memory missing");
  assert(ready?.count === 2 && (ready.memoryBytes ?? 0) > 0 && ready.groupCount === 1 &&
    ready.groups?.[0]?.pending === 1 && ready.groups[0]?.lag === 1 && ready.groups[0]?.oldestIdAgeMs !== null, "ready or PEL metrics wrong");
  assert(delayed?.count === 1 && (delayed.memoryBytes ?? 0) > 0, "delayed metrics wrong");
  const outboundPayload = result.lanes.find(l => l.lane === "outbound_delayed_payload");
  const outboxDelayed = result.lanes.find(l => l.lane === "outbox_intent_delayed");
  const outboxPayload = result.lanes.find(l => l.lane === "outbox_intent_delayed_payload");
  assert(outboundPayload?.count === 1 && (outboundPayload.memoryBytes ?? 0) > 0, "outbound payload metric missing");
  assert(outboxDelayed?.count === 2 && (outboxDelayed.memoryBytes ?? 0) > 0 &&
    outboxPayload?.count === 2 && (outboxPayload.memoryBytes ?? 0) > 0, "outbox-intent parked lane metrics missing");
  assert(result.databaseKeys === 6 && result.sample.keys === 6 && result.sample.extrapolated === false &&
    result.sample.iterations <= 3 && commands <= 100, "bounded role sample incorrect");
  assert(before.pending === after.pending && await client.xLen(stream) === 2 && await client.zCard(retry) === 1 &&
    await client.hLen(retryPayload) === 1 && await client.zCard(intentRetry) === 2 && await client.hLen(intentPayload) === 2, "read changed work");
  const denied = await observeValkeyCapacity(async () => { throw Error(secret); }, "cache");
  assert(denied.failedReads > 0 && !denied.globalInfo.memory.available && denied.globalInfo.memory.fields.used_memory === null &&
    denied.databaseKeys === null && !JSON.stringify(denied).includes(secret), "denial misreported or raw error leaked");
  console.log(JSON.stringify({ actualReadOnly: true, pendingBefore: before.pending, pendingAfter: after.pending,
    readyBytes: ready.memoryBytes, delayedBytes: delayed.memoryBytes, lag: ready.groups[0]?.lag,
    outboxDelayedCount: outboxDelayed.count, outboxDelayedBytes: outboxDelayed.memoryBytes, outboxPayloadCount: outboxPayload.count,
    outboxPayloadBytes: outboxPayload.memoryBytes, sampledKeys: result.sample.keys, commands, forbiddenPayloadLeaks: 0, unavailableNotZero: true }));
} finally {
  if (client.isOpen) await client.quit();
}


// Separate logical media database on the same disposable CI broker. The
// marker is metadata for one real pending entry, never another unit of work.
const media = createClient({ url: "redis://127.0.0.1:16400/5", socket: { reconnectStrategy: false } });
media.on("error", () => undefined);
const mediaStream = "media:fetch";
const markerKey = mediaStream + ":pending-terminal";
const mediaGroup = "sensitive-media-group-fixture";
const mediaConsumer = "sensitive-media-consumer-fixture";
const readOnly = ["INFO","DBSIZE","TYPE","MEMORY","XLEN","ZCARD","HLEN","XINFO","XPENDING","SCAN"];
try {
  await media.connect();
  assert(await media.dbSize() === 0, "nonempty media diagnostic fixture");
  await media.xGroupCreate(mediaStream, mediaGroup, "0", { MKSTREAM: true });
  const markerId = await media.xAdd(mediaStream, "*", { payload: secret });
  await media.xReadGroup(mediaGroup, mediaConsumer, [{ key: mediaStream, id: ">" }], { COUNT: 1 });
  await media.hSet(markerKey, markerId, secret);
  const before = await media.xPending(mediaStream, mediaGroup);
  let commands = 0;
  const result = await observeValkeyCapacity(args => {
    commands++;
    assert(readOnly.includes(args[0]!), "nonread media observation command");
    return media.sendCommand(args);
  }, "media");
  const after = await media.xPending(mediaStream, mediaGroup);
  const terminal = result.lanes.find(l => l.lane === "fetch_pending_terminal");
  const ready = result.lanes.find(l => l.lane === "fetch");
  const markerLanes = result.lanes.filter(l => l.kind === "terminal_metadata");
  const actualBytes = Number(await media.sendCommand(["MEMORY","USAGE",markerKey,"SAMPLES","5"]));
  assert(result.logicalDatabase === 5 && result.databaseKeys === 2 && result.lanes.length === 19 &&
    markerLanes.length === 6 && result.sample.keys === 2 && result.sample.iterations <= 3 && commands <= 100 &&
    result.sample.extrapolated === false, "media observation exceeded fixed scope");
  assert(ready?.count === 1 && ready.groupCount === 1 && ready.groups?.[0]?.pending === 1 &&
    terminal?.exists === true && terminal.count === 1 && terminal.memoryBytes === actualBytes &&
    actualBytes > 0 && terminal.groups === null && terminal.groupCount === null,
    "terminal marker or real PEL count/allocated bytes wrong");
  assert(markerLanes.filter(l => l !== terminal).every(l => l.exists === false && l.count === 0 && l.memoryBytes === 0),
    "absent terminal hash did not report explicit zero");
  assert(before.pending === after.pending && await media.xLen(mediaStream) === 1 &&
    await media.hLen(markerKey) === 1 && await media.hGet(markerKey, markerId) === secret, "observation changed media work or marker");

  // ACL uncertainty is distinct from a verified absent key. Other permitted
  // reads still complete, including the bounded anonymous sample.
  const denied = await observeValkeyCapacity(args => {
    if (args.includes(markerKey)) return Promise.reject(Error(secret));
    assert(readOnly.includes(args[0]!), "nonread media denial-path command");
    return media.sendCommand(args);
  }, "media");
  const deniedMarker = denied.lanes.find(l => l.lane === "fetch_pending_terminal");
  assert(denied.failedReads > 0 && deniedMarker?.exists === null && deniedMarker.memoryBytes === null &&
    deniedMarker.count === null, "denied marker observation falsely reported zero");
  for (const encoded of [JSON.stringify(result), JSON.stringify(denied)]) {
    for (const value of [secret, mediaGroup, mediaConsumer, markerKey, mediaStream, markerId]) {
      assert(!encoded.includes(value), "private media marker or identity leaked");
    }
  }
  console.log(JSON.stringify({ mediaTerminalMetadataCount: terminal.count, mediaTerminalMetadataBytes: terminal.memoryBytes,
    mediaReadyCount: ready.count, mediaPendingCount: ready.groups[0]?.pending, mediaTerminalLanes: markerLanes.length,
    unchangedPending: before.pending === after.pending, absentMarkerZero: true, deniedMarkerUnknown: true, commands,
    rawMarkerLeaks: 0, noBacklogDoubleCount: true }));
} finally {
  if (media.isOpen) await media.quit();
}
