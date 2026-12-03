import { randomUUID } from 'node:crypto';

/**
 * Coordination between removing an asset's objects (remote-media eviction,
 * takedown, suspension) and writing the same bytes for a local upload.
 *
 * Objects are keyed by content hash, so a local upload of bytes that a
 * remote post also used writes to the same keys. Without coordination a
 * removal could delete objects a local upload just wrote, and drop its
 * record. The protocol:
 *
 *   writer:  set pin(sha)          then wait while lock(sha) is held, then upload
 *   remover: take lock(sha) (NX)   then skip if pin(sha) exists, else remove
 *
 * Either the writer's pin is set before the remover checks it (the removal
 * is skipped) or the remover already holds the lock when the writer checks
 * it (the writer waits, and uploads after the removal, recreating the
 * objects). Pins expire on their own; they only delay garbage collection.
 */

export interface AssetGcStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { NX?: boolean; EX?: number }): Promise<string | null>;
  del(keys: string | string[]): Promise<number>;
}

export interface AssetGcOptions {
  prefix?: string;
  pinSeconds?: number;
  lockSeconds?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaults = { prefix: 'media:asset-gc', pinSeconds: 1800, lockSeconds: 120, pollMs: 200 };

function keys(sha256: string, prefix: string) {
  return { pin: `${prefix}:pin:${sha256}`, lock: `${prefix}:lock:${sha256}` };
}

/** Called by a writer before it uploads objects for these bytes. */
export async function pinAssetForWrite(store: AssetGcStore, sha256: string, options: AssetGcOptions = {}): Promise<void> {
  const { prefix, pinSeconds, lockSeconds, pollMs } = { ...defaults, ...options };
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const { pin, lock } = keys(sha256, prefix);
  await store.set(pin, '1', { EX: pinSeconds });
  const deadline = Date.now() + (lockSeconds + 5) * 1000;
  while ((await store.get(lock)) !== null && Date.now() < deadline) await sleep(pollMs);
}

/** Runs a removal unless a writer holds these bytes. Returns whether it ran. */
export async function withAssetGcLock(
  store: AssetGcStore,
  sha256: string,
  remove: () => Promise<void>,
  options: AssetGcOptions = {}
): Promise<boolean> {
  const { prefix, lockSeconds } = { ...defaults, ...options };
  const { pin, lock } = keys(sha256, prefix);
  const token = randomUUID();
  if ((await store.set(lock, token, { NX: true, EX: lockSeconds })) !== 'OK') return false;
  try {
    if ((await store.get(pin)) !== null) return false;
    await remove();
    return true;
  } finally {
    if ((await store.get(lock)) === token) await store.del(lock);
  }
}

/**
 * The writer side, never failing the upload: a removal needs the lock in the
 * same Redis, so when Redis cannot be reached no removal can be running.
 */
export async function pinAssetForWriteBestEffort(store: AssetGcStore, sha256: string, options: AssetGcOptions = {}): Promise<void> {
  try {
    await pinAssetForWrite(store, sha256, options);
  } catch {
    // No Redis, no concurrent removal.
  }
}

/**
 * ATProto blobs of local accounts share the key space of pipeline objects
 * (`<sha>.<ext>`). Their keys are recorded here so that removing remote media
 * with byte-identical bytes never deletes a local account's blob.
 */
export const LOCAL_BLOB_KEYS = 'media:asset-gc:local-blob-keys';
