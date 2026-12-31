import { createClient } from "redis";
import {
  RedisOutboxIntentDelayScheduler,
} from "../src/delivery/outbox-intent-delay-scheduler.js";
import type { OutboxIntent } from "../src/queue/sidecar-redis-queue.js";

const redisUrl = process.env["REDIS_URL"] ?? "redis://127.0.0.1:6379";
const suffix = `${process.pid}-${Date.now()}`;
const readyStreamKey = `ap:test:outbox-intent:${suffix}`;
const dlqStreamKey = `ap:test:dlq:outbox-intent:${suffix}`;
const delayedKey = `${readyStreamKey}:delayed:v1`;
const payloadKey = `${readyStreamKey}:delayed-payload:v1`;
const group = `test-workers-${suffix}`;
const consumer = `worker-${suffix}`;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const client = createClient({ url: redisUrl });
client.on("error", error => console.error("proof Redis error", error));

const scheduler = new RedisOutboxIntentDelayScheduler({
  redisUrl,
  readyStreamKey,
  dlqStreamKey,
  consumerGroup: group,
  maxStreamLength: 100,
  maxDlqLength: 100,
  promotionIntervalMs: 60_000,
  promotionBatchSize: 10,
});

try {
  await client.connect();
  await client.sendCommand(["XGROUP", "CREATE", readyStreamKey, group, "0", "MKSTREAM"]);

  const sourceId = await client.sendCommand([
    "XADD", readyStreamKey, "*",
    "intentId", "proof-intent",
    "activityId", "https://local.example/activities/proof",
    "actorUri", "https://local.example/users/alice",
    "activity", JSON.stringify({ id: "https://local.example/activities/proof", type: "Create" }),
    "targets", "[]",
    "createdAt", String(Date.now() - 1000),
    "attempt", "0",
    "maxAttempts", "8",
    "notBeforeMs", "0",
    "lastError", "",
    "meta", "",
    "bridgeHints", "",
  ]);
  assert(typeof sourceId === "string", "Expected source Stream message id");

  const claimed = await client.sendCommand([
    "XREADGROUP", "GROUP", group, consumer, "COUNT", "1", "STREAMS", readyStreamKey, ">",
  ]);
  assert(claimed !== null, "Expected source message to enter the consumer-group PEL");

  await scheduler.start();

  const dueAt = Date.now() + 60_000;
  const intent: OutboxIntent = {
    intentId: "proof-intent",
    activityId: "https://local.example/activities/proof",
    actorUri: "https://local.example/users/alice",
    activity: JSON.stringify({ id: "https://local.example/activities/proof", type: "Create" }),
    targets: [],
    createdAt: Date.now() - 1000,
    attempt: 1,
    maxAttempts: 8,
    notBeforeMs: dueAt,
    lastError: "proof transient",
    meta: { visibility: "public" },
  };

  await scheduler.persistReplacementAndAck(sourceId, intent);

  const delayedScore = await client.sendCommand(["ZSCORE", delayedKey, intent.intentId]);
  const delayedPayload = await client.sendCommand(["HGET", payloadKey, intent.intentId]);
  const readyLenAfterPark = Number(await client.sendCommand(["XLEN", readyStreamKey]));
  const pendingAfterPark = await client.sendCommand(["XPENDING", readyStreamKey, group]);

  assert(delayedScore !== null, "Delayed schedule entry was not persisted");
  assert(typeof delayedPayload === "string" && JSON.parse(delayedPayload).attempt === 1, "Delayed payload was not persisted");
  // Delete-on-ack: parking acknowledges and deletes the source entry.
  assert(readyLenAfterPark === 0, `Parking left the source or created a ready replacement: XLEN=${readyLenAfterPark}`);
  assert(Array.isArray(pendingAfterPark) && Number(pendingAfterPark[0]) === 0, "Source message was not acknowledged atomically");

  // Dedicated CI database: inspect command deltas, not wall-clock microbenchmarks.
  const capacityCalls = async (): Promise<number> => {
    const info = String(await client.sendCommand(["INFO", "commandstats"]));
    return Number(/(?:^|\n)cmdstat_xlen:calls=(\d+)/.exec(info)?.[1] ?? 0);
  };
  const beforeIdle = await capacityCalls();
  for (let i = 0; i < 100; i++) {
    assert(await scheduler.promoteDue(dueAt - 1) === 0, "future work promoted early");
  }
  const idleCapacityChecks = await capacityCalls() - beforeIdle;
  assert(idleCapacityChecks === 0, "idle promotion performed stream capacity checks");
  console.log(JSON.stringify({ idlePromotionCalls: 100, idleCapacityChecks }));

  const early = await scheduler.promoteDue(dueAt - 1);
  assert(early === 0, `Future work promoted early: ${early}`);
  assert(Number(await client.sendCommand(["XLEN", readyStreamKey])) === 0, "Future work appeared in ready Stream early");

  const promoted = await scheduler.promoteDue(dueAt + 1);
  assert(promoted === 1, `Expected one due intent promotion, got ${promoted}`);
  assert(Number(await client.sendCommand(["XLEN", readyStreamKey])) === 1, "Due intent was not XADDed to ready Stream");
  assert(await client.sendCommand(["ZSCORE", delayedKey, intent.intentId]) === null, "Promoted schedule entry was not removed");
  assert(await client.sendCommand(["HGET", payloadKey, intent.intentId]) === null, "Promoted payload was not removed");
  const promotedZero = (await client.xRange(readyStreamKey, "-", "+"))[0]?.message;
  assert(promotedZero?.targets === "[]", "Zero targets did not retain the exact original JSON array");
  assert(promotedZero.createdAt === String(intent.createdAt) && promotedZero.attempt === "1" &&
    promotedZero.notBeforeMs === String(dueAt) && promotedZero.lastError === intent.lastError,
    "Promotion changed the original age, attempt, deadline or error receipt");

  // Old-format delayed JSON, not a new writer encoding. Exercise escaped
  // quote/backslash content, nested targets and nonempty exact array values.
  const target = { inboxUrl: "https://remote.example/inbox", deliveryUrl: "https://remote.example/inbox",
    targetDomain: "remote.example" };
  const ordinary = { ...intent, intentId: "nonempty-intent", activity: JSON.stringify({ content: 'escaped "\\targets": []' }),
    targets: [target], meta: { visibility: "public", nested: { targets: {} } } };
  const ordinaryPayload = JSON.stringify(ordinary);
  await client.hSet(payloadKey, ordinary.intentId, ordinaryPayload);
  await client.zAdd(delayedKey, { score: dueAt, value: ordinary.intentId });
  assert(await scheduler.promoteDue(dueAt + 1) === 1, "Nonempty targets failed to promote");
  const nonempty = (await client.xRange(readyStreamKey, "-", "+"))[1]?.message;
  assert(nonempty?.targets === JSON.stringify(ordinary.targets), "Nonempty targets changed during promotion");
  assert(nonempty.activity === ordinary.activity, "Nonempty activity payload changed during promotion");

  // cjson accepts {} as a table and duplicate JSON keys; neither can be
  // guessed to mean zero targets. Both must use incumbent corrupt DLQ.
  for (const [id, build] of [
    ["malformed-empty-target-object", (base: string) => base.replace('"targets":[]', '"targets":{}')],
    ["malformed-nonempty-target-object", (base: string) => base.replace('"targets":[]', '"targets":{"0":{}}')],
    ["duplicate-targets", (base: string) => base.replace('"targets":[]', '"targets":[],"targets":[]')],
    ["escaped-duplicate-targets", (base: string) => base.replace('"targets":[]', '"targets":[],"targ\\u0065ts":[]')],
    ["top-level-number", (_base: string) => "5"],
  ] as const) {
    const payload = build(JSON.stringify({ ...intent, intentId: id }));
    await client.hSet(payloadKey, id, payload);
    await client.zAdd(delayedKey, { score: dueAt, value: id });
  }
  assert(await scheduler.promoteDue(dueAt + 1) === 0, "A malformed target shape was promoted");
  assert(await client.xLen(readyStreamKey) === 2, "Malformed target leaked into ready queue");
  assert(await client.xLen(dlqStreamKey) === 5, "Malformed target was not quarantined");

  const corruptId = "corrupt-intent";
  await client.sendCommand(["HSET", payloadKey, corruptId, "{not-json"]);
  await client.sendCommand(["ZADD", delayedKey, String(Date.now() - 1), corruptId]);
  const readyBeforeCorrupt = Number(await client.sendCommand(["XLEN", readyStreamKey]));
  const quarantinedPromotionCount = await scheduler.promoteDue(Date.now());
  const readyAfterCorrupt = Number(await client.sendCommand(["XLEN", readyStreamKey]));
  const dlqLen = Number(await client.sendCommand(["XLEN", dlqStreamKey]));

  assert(quarantinedPromotionCount === 0, "Corrupt delayed payload was counted as a successful promotion");
  assert(readyAfterCorrupt === readyBeforeCorrupt, "Corrupt delayed payload leaked into ready Stream");
  assert(dlqLen === 6, `Corrupt delayed payload was not quarantined to DLQ: XLEN=${dlqLen}`);
  assert(await client.sendCommand(["ZSCORE", delayedKey, corruptId]) === null, "Corrupt schedule entry was not removed after DLQ quarantine");

  console.log(JSON.stringify({
    ok: true,
    sourceId,
    readyLenAfterPark,
    promoted,
    corruptDlqEntries: dlqLen,
  }));
} finally {
  await scheduler.stop().catch(() => undefined);
  if (client.isOpen) {
    await client.del([readyStreamKey, dlqStreamKey, delayedKey, payloadKey]).catch(() => undefined);
    await client.quit().catch(() => undefined);
  }
}
