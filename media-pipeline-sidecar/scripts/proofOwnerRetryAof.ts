/** Disposable local-broker-only persistence proof. Two process invocations
 * bracket a SIGKILL / restart of the same AOF-backed broker. The guaranteed
 * prefix is explicitly fsynced: this is not zero-loss proof for everysec. */
import { performance } from 'node:perf_hooks';
import { config } from '../src/config/config';
import { initRedis, redis } from '../src/queue/redisClient';
import { processMessage } from '../src/queue/secureWorker';
import { fetchMediaResponseOnce } from '../src/utils/remoteFetchRetry';
import { ackOwnedAndDelete, appendWithAdmission, ensureSingleWorkGroup, moveOwnedToDlq, promoteDueRetries,
  claimPendingWithCleanup, pendingTerminalKey, readPendingTerminal, isStreamCapacityError } from '../src/queue/streamRetention';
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
const terminal = prefix + ':terminal';
const terminalDlq = terminal + ':dlq';
const witnessKey = prefix + ':witness';
const group = 'media';

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw Error('PROOF FAILED: ' + label);
}
interface Witness { pending: string; unread: string; retrySource: string; dueAt: number; deadSource: string; terminalSource: string; terminalMetadata: string; }
async function capacityRefused(action: () => Promise<unknown>): Promise<boolean> {
  try { await action(); return false; } catch (error) {
    if (isStreamCapacityError(error)) return true;
    throw error;
  }
}

try {
  await initRedis();
  if (mode === 'prepare') {
    assert(await redis.exists(witnessKey) === 0, 'proof scope already exists');
    for (const stream of [ready, retry, dead, terminal]) await ensureSingleWorkGroup(stream, group);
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
    const terminalSource = await appendWithAdmission(terminal, { n: 'origin-terminal' }, 8);
    const first = (await redis.xReadGroup(group, 'old', [{ key: terminal, id: '>' }], { COUNT: 1 }))?.[0]?.messages[0];
    assert(first?.id === terminalSource, 'terminal source not delivered');
    await appendWithAdmission(terminalDlq, { n: 'full' }, 1);
    let originCalls = 0;
    const terminalObserved = Date.now();
    assert(await capacityRefused(() => processMessage(terminal, group, 'old', first, async () => {
      await fetchMediaResponseOnce(async () => {
        originCalls++;
        return { status: 429, headers: { get: () => '7200' } };
      }, () => terminalObserved);
    }, false, { stream: terminalDlq, capacity: 1 })), 'full DLQ did not retain terminal source');
    const terminalMetadata = await readPendingTerminal(terminal, terminalSource);
    assert(originCalls === 1 && terminalMetadata && JSON.parse(terminalMetadata).retryNotBeforeMs === String(terminalObserved + 7200000)
      && (await redis.xPending(terminal, group)).pending === 1, 'terminal deadline not recorded before crash');
    const witness: Witness = { pending, unread, retrySource, dueAt: parked.dueAtMs, deadSource, terminalSource, terminalMetadata };
    await redis.set(witnessKey, JSON.stringify(witness));
    const start = performance.now();
    const durable = await redis.sendCommand(['WAITAOF', '1', '0', '5000']);
    assert(Array.isArray(durable) && Number(durable[0]) === 1, 'durable prefix not confirmed');
    console.log(JSON.stringify({ phase: mode, confirmedLocalFsync: true, fsyncWaitMs: Math.round(performance.now() - start),
      pending: 1, unread: 1, scheduled: 1, deadLetters: 1, terminalPending: 1, terminalOriginCalls: originCalls }));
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
    assert(await readPendingTerminal(terminal, witness.terminalSource) === witness.terminalMetadata &&
      (await redis.xPending(terminal, group)).pending === 1 && await redis.xLen(terminalDlq) === 1,
      'terminal marker or full DLQ not recovered exactly');
    const terminalClaim = await claimPendingWithCleanup(terminal, group, 'new-worker', 0, '0-0', 1);
    const terminalEntry = terminalClaim.messages[0];
    assert(terminalEntry?.id === witness.terminalSource && terminalEntry.message.n === 'origin-terminal', 'terminal source not recovered');
    const destination = { stream: terminalDlq, capacity: 1 };
    let recontacted = 0;
    const mustNotFetch = async (): Promise<void> => { recontacted++; throw Error('terminal origin recontact'); };
    assert(await capacityRefused(() => processMessage(terminal, group, 'new-worker', terminalEntry, mustNotFetch, true, destination)),
      'recovered full DLQ did not backpressure');
    assert(recontacted === 0 && await readPendingTerminal(terminal, witness.terminalSource) === witness.terminalMetadata &&
      await ackOwnedAndDelete(terminal, group, 'old', [witness.terminalSource]) === 0, 'post-crash reclaim contacted origin or rewrote deadline');
    await redis.del(terminalDlq); // Isolated fixture capacity recovery.
    await processMessage(terminal, group, 'new-worker', terminalEntry, mustNotFetch, true, destination);
    const terminalOutcome = await redis.xRange(terminalDlq, '-', '+');
    const expectedTerminal = JSON.parse(witness.terminalMetadata) as Record<string, string>;
    const terminalMessage = terminalOutcome[0]?.message;
    assert(recontacted === 0 && terminalOutcome.length === 1 && terminalMessage?.messageId === witness.terminalSource &&
      terminalMessage.retryNotBeforeMs === expectedTerminal.retryNotBeforeMs && terminalMessage.failedAt === expectedTerminal.failedAt &&
      terminalMessage.errorCode === expectedTerminal.errorCode && JSON.parse(terminalMessage.payload).n === 'origin-terminal' &&
      (await redis.xPending(terminal, group)).pending === 0 && await redis.xLen(terminal) === 0 &&
      await redis.hLen(pendingTerminalKey(terminal)) === 0, 'recovered terminal did not converge to one exact DLQ entry');
    assert(!await moveOwnedToDlq(terminal, group, 'new-worker', witness.terminalSource, terminalDlq, 1,
      { n: 'duplicate' }, witness.terminalMetadata), 'replayed terminal transition duplicated');
    console.log(JSON.stringify({ phase: mode, recoveredExact: 5, terminalRecontacted: recontacted, terminalMetadataRemaining: 0, duplicateTransitions: 0, remainingPending: 0,
      staleAckRefused: true, confirmedPrefixOnly: true, everysecUnfsyncedLossNotExcluded: true }));
  }
} finally {
  if (redis.isOpen) await redis.quit();
}
