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
