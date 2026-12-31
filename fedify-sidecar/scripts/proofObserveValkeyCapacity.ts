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
const secret = "not-a-live-secret-restricted-fixture";
try {
  await client.connect();
  assert(await client.dbSize() === 0, "nonempty diagnostic fixture");
  await client.xGroupCreate(stream, group, "0", { MKSTREAM: true });
  await client.xAdd(stream, "*", { payload: secret });
  await client.xAdd(stream, "*", { payload: secret });
  await client.xReadGroup(group, "sensitive-consumer-fixture", [{ key: stream, id: ">" }], { COUNT: 1 });
  await client.zAdd(retry, [{ score: Date.now(), value: secret }]);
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
  for (const value of [secret, group, "sensitive-consumer-fixture", "sensitive-cache-key-fixture", stream]) {
    assert(!encoded.includes(value), "sensitive data leaked into observation");
  }
  const ready = result.lanes.find(l => l.lane === "outbound"), delayed = result.lanes.find(l => l.lane === "outbound_delayed");
  assert(result.globalInfo.memory.available && (result.globalInfo.memory.fields.used_memory ?? 0) > 0, "INFO memory missing");
  assert(ready?.count === 2 && (ready.memoryBytes ?? 0) > 0 && ready.groupCount === 1 &&
    ready.groups?.[0]?.pending === 1 && ready.groups[0]?.lag === 1 && ready.groups[0]?.oldestIdAgeMs !== null, "ready or PEL metrics wrong");
  assert(delayed?.count === 1 && (delayed.memoryBytes ?? 0) > 0, "delayed metrics wrong");
  assert(result.databaseKeys === 3 && result.sample.keys === 3 && result.sample.extrapolated === false &&
    result.sample.iterations <= 3 && commands <= 100, "bounded role sample incorrect");
  assert(before.pending === after.pending && await client.xLen(stream) === 2 && await client.zCard(retry) === 1, "read changed work");
  const denied = await observeValkeyCapacity(async () => { throw Error(secret); }, "cache");
  assert(denied.failedReads > 0 && !denied.globalInfo.memory.available && denied.globalInfo.memory.fields.used_memory === null &&
    denied.databaseKeys === null && !JSON.stringify(denied).includes(secret), "denial misreported or raw error leaked");
  console.log(JSON.stringify({ actualReadOnly: true, pendingBefore: before.pending, pendingAfter: after.pending,
    readyBytes: ready.memoryBytes, delayedBytes: delayed.memoryBytes, lag: ready.groups[0]?.lag,
    sampledKeys: result.sample.keys, commands, forbiddenPayloadLeaks: 0, unavailableNotZero: true }));
} finally {
  if (client.isOpen) await client.quit();
}
