import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  indexOrDefer,
  mediaSearchIndexingEnabled,
  startDeferredIndexing,
  type IndexRetryStore
} from '../src/indexing/deferredIndexing.ts';
import type { CanonicalAsset } from '../src/contracts/CanonicalAsset.ts';

function store(): IndexRetryStore & { deferred: string[] } {
  const deferred: string[] = [];
  return {
    deferred,
    async version() { return 1; },
    async defer(id) { deferred.push(id); },
    async settle() {},
    async scan() { return { cursor: 0, tuples: [] }; }
  };
}

const asset = { assetId: 'a', visibility: 'public' } as unknown as CanonicalAsset;
const flush = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };

test('media search is off when no OpenSearch URL is set', () => {
  assert.equal(mediaSearchIndexingEnabled(''), false);
  assert.equal(mediaSearchIndexingEnabled('http://opensearch:9200'), true);
});

test('with search off nothing is indexed or queued', async () => {
  const s = store();
  let calls = 0;
  const result = await indexOrDefer(s, [{ asset, signals: [] }], async () => { calls += 1; }, false);
  assert.equal(result, 'none');
  assert.equal(calls, 0);
  assert.deepEqual(s.deferred, []);
});

test('with search off no retry timer runs', () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  try {
    let calls = 0;
    const stop = startDeferredIndexing(store(), async () => null, 5, {
      enabled: false,
      retry: async () => { calls += 1; return 0; }
    });
    mock.timers.tick(1_000);
    assert.equal(calls, 0);
    stop();
  } finally {
    mock.timers.reset();
  }
});

test('a failing search is retried with a doubling wait, capped, then back to normal', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let calls = 0;
    let down = true;
    const stop = startDeferredIndexing(store(), async () => null, 10, {
      enabled: true,
      maxIntervalMs: 40,
      retry: async () => {
        calls += 1;
        if (down) throw new Error('fetch failed');
        return 0;
      }
    });
    const step = async (ms: number) => { mock.timers.tick(ms); await flush(); };
    await step(10); assert.equal(calls, 1, 'first try after the base wait');
    await step(19); assert.equal(calls, 1, 'second wait doubles to 20');
    await step(1); assert.equal(calls, 2);
    await step(39); assert.equal(calls, 2, 'third wait doubles to 40');
    await step(1); assert.equal(calls, 3);
    await step(40); assert.equal(calls, 4, 'the wait stays at the cap');
    down = false;
    await step(40); assert.equal(calls, 5, 'recovers');
    await step(10); assert.equal(calls, 6, 'and drops back to the base wait');
    stop();
    await step(100); assert.equal(calls, 6, 'stop ends the timer');
  } finally {
    mock.timers.reset();
  }
});

test('a login or private CA is only used over HTTPS, and both parts of a login are needed', async () => {
  const { openSearchAccess } = await import('../src/indexing/openSearchMediaIndexer.ts');
  assert.throws(() => openSearchAccess({ url: 'http://search:9200', username: 'papel-media', password: 'p' }), /require HTTPS/);
  assert.throws(() => openSearchAccess({ url: 'http://search:9200', caPem: 'x' }), /require HTTPS/);
  assert.throws(() => openSearchAccess({ url: 'https://search:9200', username: 'papel-media' }), /Incomplete/);
  const open = openSearchAccess({ url: 'http://localhost:9200' });
  assert.deepEqual(open.headers, {});
  assert.equal(open.dispatcher, undefined);
  const hosted = openSearchAccess({ url: 'https://search:9200', username: 'papel-media', password: 'p' });
  assert.equal(hosted.headers.authorization, `Basic ${Buffer.from('papel-media:p').toString('base64')}`);
});

test('a rotated password is used at once', async () => {
  const { openSearchAccess } = await import('../src/indexing/openSearchMediaIndexer.ts');
  const before = openSearchAccess({ url: 'https://search:9200', username: 'papel-media', password: 'old' });
  const after = openSearchAccess({ url: 'https://search:9200', username: 'papel-media', password: 'new' });
  assert.notEqual(before.headers.authorization, after.headers.authorization);
  assert.equal(after.headers.authorization, `Basic ${Buffer.from('papel-media:new').toString('base64')}`);
});
