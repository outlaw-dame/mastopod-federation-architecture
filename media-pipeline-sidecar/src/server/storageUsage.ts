import type { IncomingMessage, ServerResponse } from 'node:http';
import { logger } from '../logger';
import { redis } from '../queue/redisClient';
import { measureObjectStores, type ObjectStoreUsage } from '../storage/filebaseClient';
import { isInternalBearerAuthorized } from './internalBlobs';

/**
 * GET /internal/storage-usage -> { "usage": { bytes, objects, measuredAt } | null }
 *
 * What the media buckets hold, for the provider's Storage card in the Pod
 * dashboard. Listing a bucket costs one request per 1,000 objects, so the
 * reading is kept in Redis and taken again only once it is 20 hours old. An
 * old reading is answered at once while the new one is taken; the first one is
 * waited for briefly, and is null when the bucket takes longer to list.
 */
const PATH = '/internal/storage-usage';
const FRESH_MS = 20 * 3_600_000;
const FIRST_WAIT_MS = 8_000;
/** One process lists at a time; a listing that died is tried again after this. */
const LOCK_SECONDS = 3_600;

export interface StorageUsage extends ObjectStoreUsage {
  measuredAt: string;
}
export interface StorageUsageStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { NX?: boolean; EX?: number }): Promise<string | null>;
  del(key: string): Promise<number>;
}

const KEY = 'media:storage-usage';

/** The kept reading, taken again when it is old. Errors of the bucket are thrown only when there is no reading. */
export async function currentStorageUsage({
  store,
  measure = measureObjectStores,
  now = () => Date.now(),
  firstWaitMs = FIRST_WAIT_MS
}: {
  store: StorageUsageStore;
  measure?: () => Promise<ObjectStoreUsage>;
  now?: () => number;
  firstWaitMs?: number;
}): Promise<StorageUsage | null> {
  const raw = await store.get(KEY);
  const kept = raw ? (JSON.parse(raw) as StorageUsage) : null;
  if (kept && now() - Date.parse(kept.measuredAt) < FRESH_MS) return kept;
  if ((await store.set(`${KEY}:lock`, '1', { NX: true, EX: LOCK_SECONDS })) === null) return kept;

  const measuring = (async () => {
    try {
      const usage: StorageUsage = { ...(await measure()), measuredAt: new Date(now()).toISOString() };
      await store.set(KEY, JSON.stringify(usage));
      return usage;
    } finally {
      await store.del(`${KEY}:lock`);
    }
  })();
  if (kept) {
    measuring.catch(logFailure);
    return kept;
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), firstWaitMs);
  });
  try {
    return await Promise.race([measuring, late]);
  } finally {
    clearTimeout(timer);
    measuring.catch(logFailure);
  }
}

function logFailure(error: unknown): void {
  logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'storage-usage-not-measured');
}

export async function handleStorageUsage(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>
): Promise<boolean> {
  if ((request.url || '').split('?')[0] !== PATH) return false;
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
    return true;
  };
  const authorization = typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
  if (!isInternalBearerAuthorized(authorization)) return answer(401, { error: 'unauthorized' });
  if (request.method !== 'GET') return answer(405, { error: 'method-not-allowed' });
  try {
    return answer(200, { usage: await currentStorageUsage({ store: redis as unknown as StorageUsageStore }) });
  } catch {
    // Logged by currentStorageUsage when the bucket refused; Redis logs its own errors.
    return answer(502, { error: 'storage-usage-unavailable' });
  }
}
