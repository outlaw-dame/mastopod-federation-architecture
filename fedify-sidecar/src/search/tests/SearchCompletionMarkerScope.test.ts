import { describe, expect, it, vi } from 'vitest';
import { createSearchIndexerService } from '../service/SearchIndexerService.js';

/**
 * The outbox intent worker publishes a public lifecycle Delete to both the
 * firehose and the tombstone topic with the same outboxIntentId. The firehose
 * copy is a projection no-op, so its completion marker must not suppress the
 * paired tombstone (which is what actually removes the document).
 */

function makeRedisLikeStore() {
  const data = new Map<string, string>();
  return {
    data,
    get: vi.fn(async (key: string) => data.get(key) ?? null),
    set: vi.fn(async (key: string, value: string, ..._args: Array<string | number>) => {
      if (data.has(key)) return null;
      data.set(key, value);
      return 'OK';
    }),
  };
}

function payloadFor(topic: string, offset: string, raw: string, intentId: string) {
  return {
    batch: {
      topic,
      partition: 0,
      messages: [{
        offset,
        value: Buffer.from(raw, 'utf8'),
        headers: { 'outbox-intent-id': Buffer.from(intentId, 'utf8') },
      }],
    },
    resolveOffset: vi.fn(),
    heartbeat: vi.fn(async () => undefined),
    isRunning: () => true,
    isStale: () => false,
    pause: vi.fn(() => vi.fn()),
  } as any;
}

function buildService(redis: ReturnType<typeof makeRedisLikeStore> | null) {
  const service = createSearchIndexerService({
    brokers: ['localhost:9092'],
    redis,
    backpressureRetryDelayMs: 60_000,
  });
  const onApFirehoseEvent = vi.fn(async () => undefined);
  const onApTombstoneEvent = vi.fn(async () => undefined);
  (service as any).projector = { onApFirehoseEvent, onApTombstoneEvent };
  (service as any).producer = { send: vi.fn(async () => []) };
  return { service, onApFirehoseEvent, onApTombstoneEvent };
}

const deleteEvent = JSON.stringify({
  outboxIntentId: 'intent-delete-1',
  activity: {
    id: 'https://pod.example/alice/activities/delete-1',
    type: 'Delete',
    actor: 'https://pod.example/alice',
    object: 'https://pod.example/alice/notes/1',
  },
});

describe.each([
  ['in-memory markers', () => null],
  ['shared Redis markers', () => makeRedisLikeStore()],
])('search completion markers are scoped per topic (%s)', (_label, makeStore) => {
  it('applies the tombstone even when the firehose copy of the same intent completed first', async () => {
    const { service, onApFirehoseEvent, onApTombstoneEvent } = buildService(makeStore());

    const firehose = payloadFor('ap.firehose.v1', '10', deleteEvent, 'intent-delete-1');
    await (service as any).processBatch(firehose);
    expect(onApFirehoseEvent).toHaveBeenCalledOnce();
    expect(firehose.resolveOffset).toHaveBeenCalledWith('10');

    const tombstone = payloadFor('ap.tombstones.v1', '20', deleteEvent, 'intent-delete-1');
    await (service as any).processBatch(tombstone);
    expect(onApTombstoneEvent).toHaveBeenCalledOnce();
    expect(tombstone.resolveOffset).toHaveBeenCalledWith('20');
  });

  it('still skips a replay of the same tombstone intent', async () => {
    const { service, onApTombstoneEvent } = buildService(makeStore());

    await (service as any).processBatch(payloadFor('ap.tombstones.v1', '20', deleteEvent, 'intent-delete-1'));
    const replay = payloadFor('ap.tombstones.v1', '21', deleteEvent, 'intent-delete-1');
    await (service as any).processBatch(replay);

    expect(onApTombstoneEvent).toHaveBeenCalledOnce();
    expect(replay.resolveOffset).toHaveBeenCalledWith('21');
  });

  it('still skips a replay of the same firehose intent', async () => {
    const { service, onApFirehoseEvent } = buildService(makeStore());

    await (service as any).processBatch(payloadFor('ap.firehose.v1', '10', deleteEvent, 'intent-delete-1'));
    await (service as any).processBatch(payloadFor('ap.firehose.v1', '11', deleteEvent, 'intent-delete-1'));

    expect(onApFirehoseEvent).toHaveBeenCalledOnce();
  });
});
