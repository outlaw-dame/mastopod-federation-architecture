/**
 * Real-server proof for media work-queue retention (issues #144 / #152).
 * Runs against a disposable Valkey or Redis: a full stream refuses work, a
 * pending entry survives producer pressure, acknowledgement deletes, and due
 * retries are promoted atomically only while there is room.
 */
import { config } from '../src/config/config';
import { scheduleRetry } from '../src/queue/retryScheduler';
import { initRedis, redis } from '../src/queue/redisClient';
import {
  ackAndDelete,
  ackOwnedAndDelete,
  parkOwnedRetry,
  moveOwnedToDlq,
  ensureSingleWorkGroup,
  appendWithAdmission,
  isStreamCapacityError,
  promoteDueRetries
} from '../src/queue/streamRetention';

const suffix = `${process.pid}-${Date.now()}`;
const stream = `proof:media:${suffix}`;
const retrySet = `${stream}:retry`;
const group = 'media';
const owned = `${stream}:owned`;
const scheduled = `${owned}:retry`;
const dlq = `${owned}:dlq`;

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

  await Promise.all([ensureSingleWorkGroup(owned, group), ensureSingleWorkGroup(owned, group)]);
  let otherGroupDenied = false;
  try { await ensureSingleWorkGroup(owned, 'wrong'); } catch { otherGroupDenied = true; }
  assert(otherGroupDenied && (await redis.xInfoGroups(owned)).length === 1, 'second group created');
  const id = await appendWithAdmission(owned, { n: 'retry-source' }, 10);
  await redis.xReadGroup(group, 'old', [{ key: owned, id: '>' }], { COUNT: 1 });
  await redis.xAutoClaim(owned, group, 'new', 0, '0-0', { COUNT: 1 });
  const dueAt = Date.now() - 1;
  const retryMember = JSON.stringify({ id: 'stable', message: { n: 'retry-source', _retryAttempt: '1' } });
  assert(await ackOwnedAndDelete(owned, group, 'old', [id]) === 0, 'stale owner acknowledged');
  assert(!await parkOwnedRetry(owned, group, 'old', id, scheduled, dueAt, retryMember), 'stale owner parked retry');
  assert(!await moveOwnedToDlq(owned, group, 'old', id, dlq, 1, { n: 'wrong' }), 'stale owner moved to DLQ');
  assert(await redis.xLen(owned) === 1 && await redis.zCard(scheduled) === 0 && await redis.xLen(dlq) === 0, 'stale transition changed state');

  // Ignore the first response: server applied the transition, retrying the
  // source with a different random serialization cannot enqueue twice.
  const start = Date.now();
  const scheduledResult = await scheduleRetry(owned, group, 'new', id, { n: 'retry-source' }, Error('transient'));
  assert(scheduledResult && scheduledResult.attempt === 1 && scheduledResult.dueAtMs >= start &&
    scheduledResult.dueAtMs <= Date.now() + Math.min(config.workerRetryBaseDelayMs, config.workerRetryMaxDelayMs),
    'first retry not within configured jitter bounds');
  assert(!await parkOwnedRetry(owned, group, 'new', id, scheduled, dueAt + 1,
    JSON.stringify({ id: 'another', message: { n: 'duplicate' } })), 'repeated parking succeeded');
  assert(await redis.xLen(owned) === 0 && await redis.zCard(scheduled) === 1, 'retry parking not atomic');
  assert(await promoteDueRetries(scheduled, owned, 10, 10, scheduledResult.dueAtMs) === 1 && await redis.zCard(scheduled) === 0, 'retry promotion failed');
  const retryRead = await redis.xReadGroup(group, 'new', [{ key: owned, id: '>' }], { COUNT: 1 });
  const retryEntry = retryRead?.[0]?.messages[0];
  assert(retryEntry && retryEntry.message.n === 'retry-source' && retryEntry.message._retryAttempt === '1', 'retry payload changed');

  await appendWithAdmission(dlq, { n: 'full' }, 1);
  assert(await refused(() => moveOwnedToDlq(owned, group, 'new', retryEntry.id, dlq, 1, { n: 'final' })), 'full DLQ accepted work');
  assert(await redis.xLen(owned) === 1 && (await redis.xPending(owned, group)).pending === 1, 'full DLQ removed pending source');
  await redis.del(dlq);
  await moveOwnedToDlq(owned, group, 'new', retryEntry.id, dlq, 1, { n: 'final' });
  assert(!await moveOwnedToDlq(owned, group, 'new', retryEntry.id, dlq, 1, { n: 'duplicate' }), 'repeated DLQ transition succeeded');
  assert(await redis.xLen(owned) === 0 && await redis.xLen(dlq) === 1 && (await redis.xPending(owned, group)).pending === 0, 'DLQ transition not atomic');

  console.log(JSON.stringify({ ownerFencing: true, duplicateParking: 0, duplicateDlq: 0, retainedAtCapacity: true,
    retryPayloadExact: true, secondGroupDenied: true, remainingPending: 0 }));
} finally {
  if (redis.isOpen) {
    await redis.del([stream, retrySet, owned, scheduled, dlq]).catch(() => undefined);
    await redis.quit().catch(() => undefined);
  }
}
