/**
 * The size of the media stores, for the provider's Storage card: listed at
 * most once a day, by one process, and never waited for once one is kept.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { currentStorageUsage, type StorageUsageStore } from '../src/server/storageUsage.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-27T12:00:00Z');

function memoryStore(): StorageUsageStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (key) => data.get(key) ?? null,
    set: async (key, value, options) => {
      if (options?.NX && data.has(key)) return null;
      data.set(key, value);
      return 'OK';
    },
    del: async (key) => (data.delete(key) ? 1 : 0)
  };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

test('measures once, then answers from the kept reading for 20 hours', async () => {
  const store = memoryStore();
  let listings = 0;
  const measure = async () => ({ bytes: 100 * ++listings, objects: listings });
  const first = await currentStorageUsage({ store, measure, now: () => NOW });
  assert.deepEqual(first, { bytes: 100, objects: 1, measuredAt: '2026-12-27T12:00:00.000Z' });
  assert.deepEqual(await currentStorageUsage({ store, measure, now: () => NOW + 19 * HOUR }), first);
  assert.equal(listings, 1);
  // An old one is still answered while the new one is taken.
  assert.deepEqual(await currentStorageUsage({ store, measure, now: () => NOW + 21 * HOUR }), first);
  await settled();
  assert.equal((await currentStorageUsage({ store, measure, now: () => NOW + 21 * HOUR }))?.bytes, 200);
});

test('a listing under way is not started again, and a slow first one is not waited for', async () => {
  const store = memoryStore();
  let finish: (usage: { bytes: number; objects: number }) => void = () => undefined;
  let listings = 0;
  const measure = () => {
    listings += 1;
    return new Promise<{ bytes: number; objects: number }>((resolve) => {
      finish = resolve;
    });
  };
  assert.equal(await currentStorageUsage({ store, measure, now: () => NOW, firstWaitMs: 5 }), null);
  assert.equal(await currentStorageUsage({ store, measure, now: () => NOW, firstWaitMs: 5 }), null);
  assert.equal(listings, 1);
  finish({ bytes: 7, objects: 1 });
  await settled();
  assert.equal((await currentStorageUsage({ store, measure, now: () => NOW }))?.bytes, 7);
});

test('a refused listing is an error the first time, tried again, and never loses a kept reading', async () => {
  const store = memoryStore();
  const refuse = async () => {
    throw new Error('AccessDenied');
  };
  await assert.rejects(currentStorageUsage({ store, measure: refuse, now: () => NOW }), /AccessDenied/);
  const kept = await currentStorageUsage({ store, measure: async () => ({ bytes: 5, objects: 1 }), now: () => NOW });
  assert.equal(kept?.bytes, 5);
  assert.deepEqual(await currentStorageUsage({ store, measure: refuse, now: () => NOW + 30 * HOUR }), kept);
});

test('adds up what a store holds', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-usage-'));
  Object.assign(process.env, { MEDIA_OBJECT_STORE_BACKEND: 'file', MEDIA_DATA_DIR: root, MEDIA_OBJECT_ROOT: root });
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();
  const { measureObjectStores, uploadToFilebase } = await import('../src/storage/filebaseClient.ts');
  try {
    assert.deepEqual(await measureObjectStores(), { bytes: 0, objects: 0 });
    await uploadToFilebase({ key: 'a.webp', body: Buffer.alloc(1200), contentType: 'image/webp' });
    await uploadToFilebase({ key: 'b/hls/master.m3u8', body: Buffer.alloc(300), contentType: 'application/vnd.apple.mpegurl' });
    assert.deepEqual(await measureObjectStores(), { bytes: 1500, objects: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
