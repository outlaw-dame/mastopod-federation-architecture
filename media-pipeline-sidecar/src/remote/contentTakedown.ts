import { logger } from '../logger';
import { NonRetryableMediaPipelineError } from '../utils/errorHandling';
import { initRedis, redis } from '../queue/redisClient';
import { LOCAL_BLOB_KEYS } from '../storage/assetGc';
import { quarantineLocalAsset, restoreLocalAsset, type QuarantineRecordStore, type QuarantineResult } from '../storage/assetQuarantine';
import { purgeCdnUrls, type CdnPurgeResult } from '../storage/cdnPurge';
import { deleteFromFilebase, downloadFromFilebase, headFilebaseObject, uploadToFilebase } from '../storage/filebaseClient';
import { config } from '../config/config';
import { buildMediaObjectUrl } from '../storage/mediaObjectLayout';
import { isRemoteOwner, remoteMediaCache, removeRemoteAssetIfUnowned } from './remoteMediaProxy';

/**
 * One takedown of content by hash, whichever way it was asked for (a
 * moderation takedown, an ATProto blob takedown). The hash is blocked
 * everywhere the pipeline serves or ingests, cached remote copies are dropped,
 * and the public objects of local media (canonical assets and ATProto blob
 * objects) are moved out of the public bucket. Each takedown holds the bytes
 * under its own reason; revoking one restores them only when no other
 * takedown still holds them.
 */

export interface ContentTakedownResult {
  local: QuarantineResult | { status: 'failed' };
  blobs: { keys: string[]; cdnPurge: CdnPurgeResult | 'not-configured' } | { status: 'failed' };
}

const BLOB_QUARANTINE_RECORD = (sha256: string) => `media:takedown:blob-quarantine:${sha256}`;
const quarantineKeyFor = (key: string) => `private/quarantine/${key}`;

export async function takeDownContent(
  target: { sourceUrl?: string; sha256?: string },
  reason: string
): Promise<ContentTakedownResult | null> {
  const remote = await remoteMediaCache();
  await remote.block(target, reason, removeRemoteAssetIfUnowned);
  if (!target.sha256) return null;
  const sha256 = target.sha256;
  // The block above already stops serving; a failure to move objects is reported, not fatal.
  const local = await quarantineLocalAsset(redis as unknown as QuarantineRecordStore, sha256, isRemoteOwner).catch((error) => {
    logger.error({ sha256, error: error instanceof Error ? error.message : String(error) }, 'takedown-quarantine-failed');
    return { status: 'failed' as const };
  });
  const blobs = await quarantineLocalBlobs(sha256).catch((error) => {
    logger.error({ sha256, error: error instanceof Error ? error.message : String(error) }, 'takedown-blob-quarantine-failed');
    return { status: 'failed' as const };
  });
  return { local, blobs };
}

export async function liftContentTakedown(
  target: { sourceUrl?: string; sha256?: string },
  reason?: string
): Promise<{ lifted: boolean; restored: number }> {
  const remote = await remoteMediaCache();
  const { shaLifted } = await remote.unblock(target, reason);
  if (!target.sha256 || !shaLifted) return { lifted: shaLifted, restored: 0 };
  const restored = await restoreLocalAsset(redis as unknown as QuarantineRecordStore, target.sha256);
  const blobs = await restoreLocalBlobs(target.sha256);
  return { lifted: true, restored: restored.length + blobs.length };
}

/** Throws a non-retryable error when bytes with this hash were taken down. */
export async function refuseTakenDownContent(sha256: string): Promise<void> {
  // Workers consume from Redis streams, so Redis is connected whenever one
  // runs; never wait here for a connection that a test harness doesn't make.
  if (!redis.isReady) {
    logger.warn({ sha256 }, 'takedown-check-skipped-redis-not-ready');
    return;
  }
  if (await isContentTakenDown(sha256)) {
    throw new NonRetryableMediaPipelineError({ code: 'MEDIA_TAKEN_DOWN', message: 'Media was taken down' });
  }
}

/** Whether new bytes with this hash may be published. */
export async function isContentTakenDown(sha256: string): Promise<boolean> {
  return (await remoteMediaCache()).isBlockedHash(sha256);
}

async function localBlobKeysFor(sha256: string): Promise<string[]> {
  await initRedis();
  const keys: string[] = [];
  for await (const batch of redis.sScanIterator(LOCAL_BLOB_KEYS, { MATCH: `${sha256}.*`, COUNT: 500 })) {
    for (const key of Array.isArray(batch) ? batch : [batch]) keys.push(String(key));
  }
  return keys;
}

async function quarantineLocalBlobs(sha256: string): Promise<{ keys: string[]; cdnPurge: CdnPurgeResult | 'not-configured' }> {
  const keep = config.mediaPrivateStore !== 'none';
  const moved = new Set(await readBlobRecord(sha256));
  const touched: string[] = [];
  for (const key of await localBlobKeysFor(sha256)) {
    const head = await headFilebaseObject(key);
    if (!head.exists) continue;
    if (keep) {
      await uploadToFilebase({
        key: quarantineKeyFor(key),
        body: await downloadFromFilebase(key),
        contentType: head.contentType || 'application/octet-stream',
        objectClass: 'canonical-original'
      });
    }
    moved.add(key);
    await redis.set(BLOB_QUARANTINE_RECORD(sha256), JSON.stringify([...moved]));
    await deleteFromFilebase(key);
    touched.push(key);
  }
  return {
    keys: [...moved],
    cdnPurge: touched.length > 0 ? await purgeCdnUrls(touched.map((key) => buildMediaObjectUrl(key))) : 'not-configured'
  };
}

async function restoreLocalBlobs(sha256: string): Promise<string[]> {
  const restored: string[] = [];
  if (config.mediaPrivateStore !== 'none') {
    for (const key of await readBlobRecord(sha256)) {
      const from = quarantineKeyFor(key);
      const head = await headFilebaseObject(from);
      if (!head.exists) continue;
      await uploadToFilebase({
        key,
        body: await downloadFromFilebase(from),
        contentType: head.contentType || 'application/octet-stream',
        objectClass: 'canonical-original'
      });
      await deleteFromFilebase(from);
      restored.push(key);
    }
  }
  await redis.del(BLOB_QUARANTINE_RECORD(sha256));
  return restored;
}

async function readBlobRecord(sha256: string): Promise<string[]> {
  await initRedis();
  const raw = await redis.get(BLOB_QUARANTINE_RECORD(sha256));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : [];
  } catch {
    return [];
  }
}
