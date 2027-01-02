import type { CanonicalAsset } from '../contracts/CanonicalAsset';
import type { SafetySignal } from '../adapters/safetySignals';
import { config } from '../config/config';
import { logger } from '../logger';
import { indexMediaAssets, type MediaAssetIndexRequest } from './openSearchMediaIndexer';

/**
 * The search index is secondary: the asset record is the source of truth and
 * is saved first. When OpenSearch is down or refuses a batch, the assets wait
 * here (asset id -> safety labels and version) and are indexed again on a
 * timer, so an outage of search never loses or blocks an upload.
 *
 * Every write to the index carries a version taken from the Redis server's
 * clock when its labels were computed, and OpenSearch keeps the newest
 * (external versioning). So a retry of labels deferred during an outage can
 * never overwrite labels that a later ingest of the same bytes indexed fresh,
 * whichever of the two writes reaches OpenSearch last. The queue follows the
 * same rule: an older entry never replaces a newer one, and an entry is only
 * removed by a write at least as new.
 */
export const INDEX_RETRY_KEY = 'media:index:retry';

export interface IndexRetryStore {
  /** A version for a write made now: one clock for every worker. */
  version(): Promise<number>;
  /** Stores the entry unless a newer one is already waiting. */
  defer(assetId: string, value: string, version: number): Promise<void>;
  /** Removes the entry unless it is newer than `version`. */
  settle(assetId: string, version: number): Promise<void>;
  scan(cursor: number, count: number): Promise<{ cursor: number; tuples: Array<{ field: string; value: string }> }>;
}

interface DeferredEntry {
  signals: SafetySignal[];
  version: number;
}

// Entries are JSON {signals, version}; an entry written before versions
// existed is a bare array and counts as version 0 (never newer than a write).
const ENTRY_VERSION_LUA = `
local function entryVersion(raw)
  if not raw then return nil end
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and type(decoded) == 'table' and tonumber(decoded['version']) then
    return tonumber(decoded['version'])
  end
  return 0
end
`;
const DEFER_IF_NOT_OLDER_LUA = `${ENTRY_VERSION_LUA}
local current = entryVersion(redis.call('HGET', KEYS[1], ARGV[1]))
if current and current > tonumber(ARGV[3]) then return 0 end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
return 1
`;
const SETTLE_IF_NOT_NEWER_LUA = `${ENTRY_VERSION_LUA}
local current = entryVersion(redis.call('HGET', KEYS[1], ARGV[1]))
if current and current <= tonumber(ARGV[2]) then
  redis.call('HDEL', KEYS[1], ARGV[1])
  return 1
end
return 0
`;

interface RedisLike {
  sendCommand(args: string[]): Promise<unknown>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  hScan(key: string, cursor: number, options?: { COUNT?: number }): Promise<{ cursor: number; tuples: Array<{ field: string; value: string }> }>;
}

/** The retry queue in Redis or Valkey (a hash; conditional writes run as Lua). */
export function redisIndexRetryStore(redis: RedisLike): IndexRetryStore {
  return {
    async version() {
      const [seconds, micros] = (await redis.sendCommand(['TIME'])) as [string, string];
      return Number(seconds) * 1_000_000 + Number(micros);
    },
    async defer(assetId, value, version) {
      await redis.eval(DEFER_IF_NOT_OLDER_LUA, { keys: [INDEX_RETRY_KEY], arguments: [assetId, value, String(version)] });
    },
    async settle(assetId, version) {
      await redis.eval(SETTLE_IF_NOT_NEWER_LUA, { keys: [INDEX_RETRY_KEY], arguments: [assetId, String(version)] });
    },
    async scan(cursor, count) {
      const page = await redis.hScan(INDEX_RETRY_KEY, cursor, { COUNT: count });
      return { cursor: Number(page.cursor), tuples: page.tuples };
    }
  };
}

/** Media search is off when no OpenSearch is configured (see config). */
export function mediaSearchIndexingEnabled(url: string = config.opensearchUrl): boolean {
  return url.length > 0;
}

export async function indexOrDefer(
  store: IndexRetryStore,
  items: MediaAssetIndexRequest[],
  index: (items: MediaAssetIndexRequest[]) => Promise<void> = indexMediaAssets,
  enabled: boolean = mediaSearchIndexingEnabled()
): Promise<'indexed' | 'deferred' | 'none'> {
  // With search off nothing is queued: the index is rebuilt from the asset
  // records when search is connected, so a queue would only grow.
  if (items.length === 0 || !enabled) return 'none';
  // Redis is needed to save the asset anyway; the local clock is only a fallback.
  const version = await store.version().catch(() => Date.now() * 1000);
  const versioned = items.map((item) => ({ ...item, version }));
  try {
    await index(versioned);
  } catch (error) {
    logger.warn({
      assets: items.length,
      error: error instanceof Error ? error.message : String(error)
    }, 'media-index-deferred');
    for (const item of versioned) {
      const entry: DeferredEntry = { signals: item.signals, version };
      await store.defer(item.asset.assetId, JSON.stringify(entry), version);
    }
    return 'deferred';
  }
  // These labels supersede any older ones still waiting for a retry.
  await settleAll(store, versioned);
  return 'indexed';
}

/**
 * Indexes one page of deferred assets. Assets deleted or made private since
 * are dropped from the queue without indexing. Returns how many were indexed.
 */
export async function retryDeferredIndexing(
  store: IndexRetryStore,
  loadAsset: (assetId: string) => Promise<CanonicalAsset | null>,
  index: (items: MediaAssetIndexRequest[]) => Promise<void> = indexMediaAssets,
  pageSize = 100
): Promise<number> {
  // Follow the cursor: after deletions an HSCAN page can come back empty
  // with more to read, so an empty page is not the end. Bounded per run.
  const tuples: Array<{ field: string; value: string }> = [];
  let cursor = 0;
  for (let round = 0; round < 64 && tuples.length < pageSize; round += 1) {
    const page = await store.scan(cursor, pageSize);
    tuples.push(...page.tuples);
    cursor = Number(page.cursor);
    if (cursor === 0) break;
  }
  if (tuples.length === 0) return 0;
  const items: Array<MediaAssetIndexRequest & { version: number }> = [];
  const gone: Array<{ assetId: string; version: number }> = [];
  const seen = new Set<string>();
  for (const { field, value } of tuples) {
    // HSCAN may return a field twice; take each once, up to a page.
    if (seen.has(field) || seen.size >= pageSize) continue;
    seen.add(field);
    const entry = parseEntry(value);
    const asset = await loadAsset(field);
    if (!asset || asset.visibility === 'private') {
      gone.push({ assetId: field, version: entry.version });
      continue;
    }
    items.push({ asset, signals: entry.signals, version: entry.version });
  }
  for (const { assetId, version } of gone) await store.settle(assetId, version);
  if (items.length === 0) return 0;
  await index(items); // throws while search is still down; the queue stays
  await settleAll(store, items);
  return items.length;
}

function parseEntry(value: string): DeferredEntry {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) return { signals: parsed as SafetySignal[], version: 0 };
    if (parsed && typeof parsed === 'object') {
      const entry = parsed as Partial<DeferredEntry>;
      return {
        signals: Array.isArray(entry.signals) ? entry.signals : [],
        version: typeof entry.version === 'number' && Number.isFinite(entry.version) ? entry.version : 0
      };
    }
  } catch {
    // fall through
  }
  return { signals: [], version: 0 };
}

async function settleAll(store: IndexRetryStore, items: Array<MediaAssetIndexRequest & { version?: number }>): Promise<void> {
  for (const item of items) {
    try {
      await store.settle(item.asset.assetId, item.version ?? 0);
    } catch (error) {
      // The write is in the index; a leftover older entry is retried and
      // refused by OpenSearch as superseded.
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'media-index-retry-settle-failed');
    }
  }
}

export const MAX_RETRY_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Runs retryDeferredIndexing on a timer; returns a stop function.
 *
 * While search keeps failing the wait doubles, up to ten minutes, and the
 * failure is logged when it starts or its reason changes, not on every try.
 * The first success after a failure is logged, and the wait drops back.
 * With search off there is nothing to retry, so no timer runs.
 */
export function startDeferredIndexing(
  store: IndexRetryStore,
  loadAsset: (assetId: string) => Promise<CanonicalAsset | null>,
  intervalMs: number,
  options: {
    enabled?: boolean;
    retry?: typeof retryDeferredIndexing;
    maxIntervalMs?: number;
  } = {}
): () => void {
  const enabled = options.enabled ?? mediaSearchIndexingEnabled();
  if (!enabled) {
    logger.info({ reason: 'OPENSEARCH_URL not set' }, 'media-search-indexing-off');
    return () => undefined;
  }
  const retry = options.retry ?? retryDeferredIndexing;
  const maxIntervalMs = Math.max(intervalMs, options.maxIntervalMs ?? MAX_RETRY_INTERVAL_MS);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = intervalMs;
  let failing: string | null = null;
  let failures = 0;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(run, delay);
    timer.unref?.();
  };
  const run = () => {
    retry(store, loadAsset)
      .then((indexed) => {
        if (failing !== null) logger.info({ failures, indexed }, 'media-index-retry-recovered');
        else if (indexed > 0) logger.info({ indexed }, 'media-index-deferred-caught-up');
        failing = null;
        failures = 0;
        delay = intervalMs;
      })
      .catch((error) => {
        const reason = error instanceof Error ? error.message : String(error);
        failures += 1;
        if (reason !== failing) {
          logger.warn({ error: reason, nextRetryMs: Math.min(delay * 2, maxIntervalMs) }, 'media-index-retry-failed');
        }
        failing = reason;
        delay = Math.min(delay * 2, maxIntervalMs);
      })
      .finally(schedule);
  };
  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
