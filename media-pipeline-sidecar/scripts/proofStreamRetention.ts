/**
 * Real-server proof for media work-queue retention (issues #144 / #152).
 * Runs against a disposable Valkey or Redis: a full stream refuses work, a
 * pending entry survives producer pressure, acknowledgement deletes, and due
 * retries are promoted atomically only while there is room.
 */
import { initRedis, redis } from '../src/queue/redisClient';
import {
  ackAndDelete,
  appendWithAdmission,
  isStreamCapacityError,
  promoteDueRetries
} from '../src/queue/streamRetention';

const suffix = `${process.pid}-${Date.now()}`;
const stream = `proof:media:${suffix}`;
const retrySet = `${stream}:retry`;
const group = 'media';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`PROOF FAILED: ${message}`);
}

async function refused(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return false;
  } catch (error) {
    if (isStreamCapacityError(error)) return true;
    throw error;
  }
}

try {
  await initRedis();
  await redis.xGroupCreate(stream, group, '0', { MKSTREAM: true });

  for (let index = 0; index < 3; index += 1) {
    await appendWithAdmission(stream, { n: String(index) }, 3);
  }
  assert(await refused(() => appendWithAdmission(stream, { n: 'overflow' }, 3)), 'full stream accepted work');

  const read = await redis.xReadGroup(group, 'proof', [{ key: stream, id: '>' }], { COUNT: 1 });
  const pendingId = read?.[0]?.messages[0]?.id;
  assert(typeof pendingId === 'string', 'no entry delivered');
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert(await refused(() => appendWithAdmission(stream, { n: `p${attempt}` }, 3)), 'pressure accepted work');
  }
  const ids = (await redis.xRange(stream, '-', '+')).map((entry) => entry.id);
  assert(ids.length === 3 && ids.includes(pendingId), 'pressure removed pending or unread work');

  await ackAndDelete(stream, group, [pendingId]);
  assert(await redis.xLen(stream) === 2, 'ack did not delete the entry');

  const future = Date.now() + 60_000;
  const futureMember = JSON.stringify({ id: 'future', message: { n: 'future' } });
  await redis.zAdd(retrySet, [{ score: future, value: futureMember }]);
  // Dedicated CI database: inspect command deltas, not wall-clock microbenchmarks.
  const capacityCalls = async (): Promise<number> => {
    const info = String(await redis.sendCommand(["INFO", "commandstats"]));
    return Number(/(?:^|\n)cmdstat_xlen:calls=(\d+)/.exec(info)?.[1] ?? 0);
  };
  const beforeIdle = await capacityCalls();
  for (let i = 0; i < 100; i++) {
    assert(await promoteDueRetries(retrySet, stream, 3, 10, future - 1) === 0, "future work promoted early");
  }
  const idleCapacityChecks = await capacityCalls() - beforeIdle;
  assert(idleCapacityChecks === 0, "idle promotion performed stream capacity checks");
  console.log(JSON.stringify({ idlePromotionCalls: 100, idleCapacityChecks }));
  assert(await redis.zScore(retrySet, futureMember) === future, 'future retry changed');
  await redis.zRem(retrySet, futureMember);

  const due = Date.now() - 1;
  await redis.zAdd(retrySet, [
    { score: due, value: JSON.stringify({ id: 'r1', message: { n: 'retry-1' } }) },
    { score: due, value: JSON.stringify({ id: 'r2', message: { n: 'retry-2' } }) }
  ]);
  const promoted = await promoteDueRetries(retrySet, stream, 3, 10);
  assert(promoted === 1, `expected one promotion into the single free slot, got ${promoted}`);
  assert(await redis.zCard(retrySet) === 1, 'retry that did not fit was lost');
  assert(await redis.xLen(stream) === 3, 'stream exceeded capacity');

  console.log(JSON.stringify({ ok: true, capacity: 3, pendingSurvived: true, retryKeptWhenFull: true }));
} finally {
  if (redis.isOpen) {
    await redis.del([stream, retrySet]).catch(() => undefined);
    await redis.quit().catch(() => undefined);
  }
}
