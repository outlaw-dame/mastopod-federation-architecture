/** Bounded synthetic metadata-only allocation specimen; not production traffic. */
import { config } from '../src/config/config';
import { initRedis, redis } from '../src/queue/redisClient';
import { appendWithAdmission, ensureSingleWorkGroup, moveOwnedToDlq } from '../src/queue/streamRetention';
import { scheduleRetry } from '../src/queue/retryScheduler';

const scope = process.env.MEDIA_AOF_PROOF_ID;
if (!scope || !/^[a-zA-Z0-9-]{1,80}$/.test(scope) || config.redisUrl !== 'redis://127.0.0.1:16379') {
  throw Error('Disposable local broker required');
}
function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw Error('PROOF FAILED: ' + label);
}
const memory = async (key: string): Promise<number> =>
  Number(await redis.sendCommand(['MEMORY', 'USAGE', key, 'SAMPLES', '0'])) || 0;
try {
  await initRedis();
  for (const bytes of [256, 1024, 4096, 16384]) {
    const stream = 'proof:media:bytes:' + scope + ':' + bytes;
    const delayed = stream + ':retry', dlq = stream + ':dlq';
    const group = 'measure', consumer = 'worker', count = 100;
    await ensureSingleWorkGroup(stream, group);
    let logicalBytes = 0;
    for (let i = 0; i < count; i++) {
      const payload = { mediaId: 'asset-' + i, objectKey: 'examples/' + i, metadata: ('metadata-' + i + '-').repeat(bytes).slice(0, bytes) };
      logicalBytes += Buffer.byteLength(JSON.stringify(payload));
      await appendWithAdmission(stream, payload, count);
    }
    const readyBytes = await memory(stream);
    const result = await redis.xReadGroup(group, consumer, [{ key: stream, id: '>' }], { COUNT: 50 });
    const pending = result?.[0]?.messages ?? [];
    assert(pending.length === 50, 'unexpected pending count');
    const readyAndPendingBytes = await memory(stream);
    for (const [index, entry] of pending.entries()) {
      if (index < 25) {
        assert(await scheduleRetry(stream, group, consumer, entry.id, entry.message, Error('synthetic failure')), 'retry park failed');
      } else {
        assert(await moveOwnedToDlq(stream, group, consumer, entry.id, dlq, count,
          { originalId: entry.id, payload: JSON.stringify(entry.message), code: 'synthetic' }), 'DLQ park failed');
      }
    }
    const retryBytes = await memory(delayed), dlqBytes = await memory(dlq), remainingReadyBytes = await memory(stream);
    assert(await redis.xLen(stream) === 50 && await redis.zCard(delayed) === 25 && await redis.xLen(dlq) === 25 &&
      (await redis.xPending(stream, group)).pending === 0, 'mixed queue count mismatch');
    console.log(JSON.stringify({ synthetic: true, payloadFieldBytes: bytes, entries: count, logicalBytes,
      readyBytes, readyAndPendingBytes, pendingOverheadBytes: readyAndPendingBytes - readyBytes,
      remainingReadyBytes, retryBytes, dlqBytes, mixedBytes: remainingReadyBytes + retryBytes + dlqBytes,
      perReadyEntryBytes: readyBytes / count, perRetryEntryBytes: retryBytes / 25, perDlqEntryBytes: dlqBytes / 25 }));
    await redis.del([stream, delayed, dlq]);
  }
} finally {
  if (redis.isOpen) await redis.quit();
}
