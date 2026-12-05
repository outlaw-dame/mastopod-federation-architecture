import type { CanonicalAsset } from '../contracts/CanonicalAsset';
import type { SafetySignal } from '../adapters/safetySignals';
import { logger } from '../logger';
import { indexMediaAssets, type MediaAssetIndexRequest } from './openSearchMediaIndexer';

/**
 * The search index is secondary: the asset record is the source of truth and
 * is saved first. When OpenSearch is down or refuses a batch, the assets wait
 * here (asset id -> safety labels) and are indexed again on a timer, so an
 * outage of search never loses or blocks an upload.
 */
export const INDEX_RETRY_KEY = 'media:index:retry';

export interface IndexRetryStore {
  hSet(key: string, field: string, value: string): Promise<number>;
  hDel(key: string, fields: string | string[]): Promise<number>;
  hScan(key: string, cursor: number, options?: { COUNT?: number }): Promise<{ cursor: number; tuples: Array<{ field: string; value: string }> }>;
}

export async function indexOrDefer(
  store: IndexRetryStore,
  items: MediaAssetIndexRequest[],
  index: (items: MediaAssetIndexRequest[]) => Promise<void> = indexMediaAssets
): Promise<'indexed' | 'deferred' | 'none'> {
  if (items.length === 0) return 'none';
  try {
    await index(items);
    return 'indexed';
  } catch (error) {
    logger.warn({
      assets: items.length,
      error: error instanceof Error ? error.message : String(error)
    }, 'media-index-deferred');
    for (const item of items) {
      await store.hSet(INDEX_RETRY_KEY, item.asset.assetId, JSON.stringify(item.signals));
    }
    return 'deferred';
  }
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
    const page = await store.hScan(INDEX_RETRY_KEY, cursor, { COUNT: pageSize });
    tuples.push(...page.tuples);
    cursor = Number(page.cursor);
    if (cursor === 0) break;
  }
  if (tuples.length === 0) return 0;
  const items: MediaAssetIndexRequest[] = [];
  const gone: string[] = [];
  const seen = new Set<string>();
  for (const { field, value } of tuples) {
    // HSCAN may return a field twice; take each once, up to a page.
    if (seen.has(field) || seen.size >= pageSize) continue;
    seen.add(field);
    const asset = await loadAsset(field);
    if (!asset || asset.visibility === 'private') {
      gone.push(field);
      continue;
    }
    let signals: SafetySignal[] = [];
    try {
      signals = JSON.parse(value) as SafetySignal[];
    } catch {
      signals = [];
    }
    items.push({ asset, signals });
  }
  if (gone.length > 0) await store.hDel(INDEX_RETRY_KEY, gone);
  if (items.length === 0) return 0;
  await index(items); // throws while search is still down; the queue stays
  await store.hDel(INDEX_RETRY_KEY, items.map((item) => item.asset.assetId));
  return items.length;
}

/** Runs retryDeferredIndexing on a timer; returns a stop function. */
export function startDeferredIndexing(
  store: IndexRetryStore,
  loadAsset: (assetId: string) => Promise<CanonicalAsset | null>,
  intervalMs: number
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    retryDeferredIndexing(store, loadAsset)
      .then((indexed) => {
        if (indexed > 0) logger.info({ indexed }, 'media-index-deferred-caught-up');
      })
      .catch((error) => {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'media-index-retry-failed');
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
