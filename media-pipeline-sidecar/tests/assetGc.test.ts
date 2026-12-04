/**
 * Removing a remote asset's objects never deletes bytes a local upload is
 * writing: whichever of the two starts first, the other yields.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pinAssetForWrite, withAssetGcLock, type AssetGcStore } from '../src/storage/assetGc.ts';

class MemoryStore implements AssetGcStore {
  values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async set(key: string, value: string, options?: { NX?: boolean }) {
    if (options?.NX && this.values.has(key)) return null;
    this.values.set(key, value);
    return 'OK';
  }
  async del(keys: string | string[]) {
    let removed = 0;
    for (const key of Array.isArray(keys) ? keys : [keys]) if (this.values.delete(key)) removed += 1;
    return removed;
  }
}

const SHA = 'd'.repeat(64);

test('a removal is skipped while a local upload of the same bytes is in flight', async () => {
  const store = new MemoryStore();
  await pinAssetForWrite(store, SHA);
  let removed = false;
  assert.equal(await withAssetGcLock(store, SHA, async () => { removed = true; }), false);
  assert.equal(removed, false);
});

test('a writer that arrives during a removal waits for it, then uploads', async () => {
  const store = new MemoryStore();
  const order: string[] = [];
  let releaseRemoval!: () => void;
  const removalRunning = new Promise<void>((resolve) => { releaseRemoval = resolve; });
  let removalStarted!: () => void;
  const started = new Promise<void>((resolve) => { removalStarted = resolve; });
  const removal = withAssetGcLock(store, SHA, async () => {
    order.push('remove:start');
    removalStarted();
    await removalRunning;
    order.push('remove:end');
  });
  await started;
  const writer = pinAssetForWrite(store, SHA, { pollMs: 5 }).then(() => order.push('upload'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(order, ['remove:start'], 'the writer is still waiting');
  releaseRemoval();
  assert.equal(await removal, true);
  await writer;
  assert.deepEqual(order, ['remove:start', 'remove:end', 'upload']);
});

test('only one removal runs at a time', async () => {
  const store = new MemoryStore();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const first = withAssetGcLock(store, SHA, () => hold);
  assert.equal(await withAssetGcLock(store, SHA, async () => undefined), false);
  release();
  assert.equal(await first, true);
  assert.equal(await withAssetGcLock(store, SHA, async () => undefined), true);
});
