/** Disposable local-broker-only persistence proof. Two process invocations
 * bracket a SIGKILL / restart of the same AOF-backed broker. The guaranteed
 * prefix is explicitly fsynced: this is not zero-loss proof for everysec. */
import { performance } from 'node:perf_hooks';
import { config } from '../src/config/config';
import { initRedis, redis } from '../src/queue/redisClient';
import { ackOwnedAndDelete, appendWithAdmission, ensureSingleWorkGroup, moveOwnedToDlq, promoteDueRetries } from '../src/queue/streamRetention';
import { scheduleRetry } from '../src/queue/retryScheduler';

const mode = process.argv[2];
const scope = process.env.MEDIA_AOF_PROOF_ID;
if (!scope || !/^[a-zA-Z0-9-]{1,80}$/.test(scope) ||
    config.redisUrl !== 'redis://127.0.0.1:16379' || !['prepare', 'verify'].includes(mode || '')) {
  throw Error('Disposable proof requires exact local broker, scope and phase');
}
const prefix = 'proof:media:aof:' + scope;
const ready = prefix + ':ready';
const retry = prefix + ':retry-source';
const retrySet = retry + ':retry';
const dead = prefix + ':dead';
const dlq = prefix + ':dlq';
const witnessKey = prefix + ':witness';
const group = 'media';

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw Error('PROOF FAILED: ' + label);
}
interface Witness { pending: string; unread: string; retrySource: string; dueAt: number; deadSource: string; }

try {
  await initRedis();
  if (mode === 'prepare') {
    assert(await redis.exists(witnessKey) === 0, 'proof scope already exists');
    for (const stream of [ready, retry, dead]) await ensureSingleWorkGroup(stream, group);
    const pending = await appendWithAdmission(ready, { n: 'pending' }, 8);
    await redis.xReadGroup(group, 'lost-worker', [{ key: ready, id: '>' }], { COUNT: 1 });
    const unread = await appendWithAdmission(ready, { n: 'unread' }, 8);
    const retrySource = await appendWithAdmission(retry, { n: 'scheduled' }, 8);
    await redis.xReadGroup(group, 'old', [{ key: retry, id: '>' }], { COUNT: 1 });
    const parked = await scheduleRetry(retry, group, 'old', retrySource, { n: 'scheduled' }, Error('synthetic transient'));
    assert(parked?.attempt === 1, 'parked retry missing');
    const deadSource = await appendWithAdmission(dead, { n: 'dead' }, 8);
    await redis.xReadGroup(group, 'old', [{ key: dead, id: '>' }], { COUNT: 1 });
    assert(await moveOwnedToDlq(dead, group, 'old', deadSource, dlq, 8, { n: 'dead', originalId: deadSource }), 'DLQ preparation failed');
    const witness: Witness = { pending, unread, retrySource, dueAt: parked.dueAtMs, deadSource };
    await redis.set(witnessKey, JSON.stringify(witness));
    const start = performance.now();
    const durable = await redis.sendCommand(['WAITAOF', '1', '0', '5000']);
    assert(Array.isArray(durable) && Number(durable[0]) === 1, 'durable prefix not confirmed');
    console.log(JSON.stringify({ phase: mode, confirmedLocalFsync: true, fsyncWaitMs: Math.round(performance.now() - start),
      pending: 1, unread: 1, scheduled: 1, deadLetters: 1 }));
  } else {
    const saved = await redis.get(witnessKey);
    assert(saved, 'durable witness missing after restart');
    const witness = JSON.parse(saved) as Witness;
    assert((await redis.xPending(ready, group)).pending === 1, 'pending PEL changed across restart');
    const all = await redis.xRange(ready, '-', '+');
    assert(all.length === 2 && all[0]?.id === witness.pending && all[1]?.id === witness.unread, 'ready entries changed across restart');
    const claimed = await redis.xAutoClaim(ready, group, 'new-worker', 0, '0-0', { COUNT: 1 });
    const oldPending = claimed.messages[0];
    assert(oldPending?.id === witness.pending && oldPending.message.n === 'pending', 'pending payload not recovered');
    assert(await ackOwnedAndDelete(ready, group, 'lost-worker', [witness.pending]) === 0, 'stale owner could acknowledge');
    assert(await ackOwnedAndDelete(ready, group, 'new-worker', [witness.pending]) === 1, 'recovered pending ack failed');
    const newRead = await redis.xReadGroup(group, 'new-worker', [{ key: ready, id: '>' }], { COUNT: 1 });
    assert(newRead?.[0]?.messages[0]?.id === witness.unread && newRead[0]?.messages[0]?.message.n === 'unread', 'unread delivery mismatch');
    assert(await ackOwnedAndDelete(ready, group, 'new-worker', [witness.unread]) === 1, 'unread acknowledgement failed');
    assert(await redis.xLen(retry) === 0 && await redis.zCard(retrySet) === 1, 'atomic park did not survive restart');
    assert(await scheduleRetry(retry, group, 'old', witness.retrySource, { n: 'scheduled' }, Error('repeat')) === null, 'replayed parked source duplicated');
    assert(await promoteDueRetries(retrySet, retry, 8, 8, witness.dueAt) === 1, 'retry not recovered');
    const retryRead = await redis.xReadGroup(group, 'new-worker', [{ key: retry, id: '>' }], { COUNT: 1 });
    const job = retryRead?.[0]?.messages[0];
    assert(job?.message.n === 'scheduled' && job.message._retryAttempt === '1', 'retry payload or attempt changed');
    assert(await ackOwnedAndDelete(retry, group, 'new-worker', [job.id]) === 1, 'retry ack failed');
    assert(await redis.xLen(dead) === 0 && await redis.xLen(dlq) === 1, 'atomic DLQ did not survive restart');
    const dlqEntries = await redis.xRange(dlq, '-', '+');
    assert(dlqEntries[0]?.message.originalId === witness.deadSource && dlqEntries[0]?.message.n === 'dead', 'DLQ payload changed');
    assert(!await moveOwnedToDlq(dead, group, 'old', witness.deadSource, dlq, 8, { n: 'duplicate' }), 'duplicate DLQ after restart');
    assert(await redis.xLen(ready) === 0 && await redis.xLen(retry) === 0 && await redis.zCard(retrySet) === 0 &&
      (await redis.xPending(ready, group)).pending === 0 && (await redis.xPending(retry, group)).pending === 0,
      'unexpected residual work');
    console.log(JSON.stringify({ phase: mode, recoveredExact: 4, duplicateTransitions: 0, remainingPending: 0,
      staleAckRefused: true, confirmedPrefixOnly: true, everysecUnfsyncedLossNotExcluded: true }));
  }
} finally {
  if (redis.isOpen) await redis.quit();
}
