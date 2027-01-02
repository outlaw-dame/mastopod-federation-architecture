import { promises as fs } from 'node:fs';
import path from 'node:path';
import { CanonicalAsset, type MediaAlternate } from '../contracts/CanonicalAsset';
import { config } from '../config/config';
import { commandOptions } from 'redis';
import { initRedis, redis } from '../queue/redisClient';
import { decodeAssetRecord, encodeAssetRecord } from './assetRecordCodec';
import { mergePlaybackVariants, mergeStreamingManifests } from '../utils/playbackVariants';
import { objectKeyFromCanonicalMediaUrl } from './cdnUrlBuilder';

const redisIndexKey = `${config.assetStoreRedisPrefix}:ids`;
const redisReadBatchSize = 128;
const pruneStaleIndexLua = `
for i = 2, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 0 then
    redis.call('SREM', KEYS[1], ARGV[i - 1])
  end
end
return 1
`;

function getFilePath(): string {
  return path.join(config.mediaDataDir, 'canonical-assets.json');
}

async function ensureStore(): Promise<void> {
  const filePath = getFilePath();
  await fs.mkdir(config.mediaDataDir, { recursive: true });
  try {
    await fs.access(filePath);
  } catch {
    await fs.writeFile(filePath, JSON.stringify({ assets: [] }, null, 2), 'utf-8');
  }
}

function mergeOptionalString(primary?: string, secondary?: string): string | undefined {
  return primary || secondary || undefined;
}

function mergeOptionalNumber(primary?: number, secondary?: number): number | undefined {
  return typeof primary === 'number' ? primary : secondary;
}

export function assetVisibility(asset: CanonicalAsset): 'public' | 'private' {
  return asset.visibility === 'private' ? 'private' : 'public';
}

export function mergeCanonicalAsset(existing: CanonicalAsset, incoming: CanonicalAsset): CanonicalAsset {
  // Same bytes, different audience. Public wins: once any post has made the
  // bytes public, the public tier serves them, and a later private ingest of
  // identical bytes reveals nothing new by reusing it. A private record is
  // promoted when a public ingest of the same bytes arrives.
  if (assetVisibility(existing) === 'private' && assetVisibility(incoming) === 'public') {
    return mergeCanonicalAsset({
      ...existing,
      visibility: 'public',
      canonicalUrl: incoming.canonicalUrl,
      cid: incoming.cid,
      gatewayUrl: incoming.gatewayUrl,
      variants: incoming.variants
    }, incoming);
  }

  // A public record keeps public URLs only: a private ingest of the same bytes
  // can't fill its gaps with private-tier objects, which unsigned delivery
  // refuses, and which would then block a later public copy of that variant.
  if (assetVisibility(existing) === 'public' && assetVisibility(incoming) === 'private') {
    incoming = withoutPrivateTierUrls(incoming);
  }

  const firstSeenAt = existing.firstSeenAt || existing.createdAt || incoming.firstSeenAt || incoming.createdAt;
  const ownerIds = [...new Set([
    ...(Array.isArray(existing.ownerIds) ? existing.ownerIds : []),
    existing.ownerId,
    ...(Array.isArray(incoming.ownerIds) ? incoming.ownerIds : []),
    incoming.ownerId
  ].filter(Boolean))];
  const sourceUrls = [...new Set([
    ...(Array.isArray(existing.sourceUrls) ? existing.sourceUrls : []),
    ...(Array.isArray(incoming.sourceUrls) ? incoming.sourceUrls : []),
  ].filter(Boolean))];

  return {
    ...existing,
    visibility: assetVisibility(existing),
    ownerIds,
    sourceUrls: sourceUrls.length > 0 ? sourceUrls : undefined,
    cid: mergeOptionalString(existing.cid, incoming.cid),
    digestMultibase: mergeOptionalString(existing.digestMultibase, incoming.digestMultibase),
    duration: existing.duration ?? incoming.duration,
    width: mergeOptionalNumber(existing.width, incoming.width),
    height: mergeOptionalNumber(existing.height, incoming.height),
    focalPoint: existing.focalPoint ?? incoming.focalPoint,
    gatewayUrl: mergeOptionalString(existing.gatewayUrl, incoming.gatewayUrl),
    variants: {
      original: existing.variants.original || incoming.variants.original,
      preview: mergeOptionalString(existing.variants.preview, incoming.variants.preview),
      thumbnail: mergeOptionalString(existing.variants.thumbnail, incoming.variants.thumbnail),
      playback: mergePlaybackVariants(existing.variants.playback, incoming.variants.playback),
      alternates: mergeAlternates(existing.variants.alternates, incoming.variants.alternates),
      streaming: mergeStreamingManifests(existing.variants.streaming, incoming.variants.streaming)
    },
    alt: mergeOptionalString(existing.alt, incoming.alt),
    blurhash: mergeOptionalString(existing.blurhash, incoming.blurhash),
    contentWarning: mergeOptionalString(existing.contentWarning, incoming.contentWarning),
    isSensitive: Boolean(existing.isSensitive || incoming.isSensitive),
    visualReview: incoming.visualReview ?? existing.visualReview,
    firstSeenAt,
    lastSeenAt: incoming.lastSeenAt || incoming.createdAt,
    ingestCount: (existing.ingestCount ?? 1) + 1
  };
}

/** True for a URL of an object in the private tier (private/ or private-transient/). */
export function isPrivateTierUrl(url: string | undefined): boolean {
  if (!url) return false;
  const privateBase = config.mediaPrivateBaseUrl?.replace(/\/$/, '');
  const publicBase = config.mediaObjectPublicBaseUrl?.replace(/\/$/, '');
  if (privateBase && privateBase !== publicBase && url.startsWith(`${privateBase}/`)) return true;
  const key = objectKeyFromCanonicalMediaUrl(url);
  if (key) return key.startsWith('private/') || key.startsWith('private-transient/');
  try {
    return /(^|\/)private(-transient)?\//.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function publicUrl(url: string | undefined): string | undefined {
  return url && !isPrivateTierUrl(url) ? url : undefined;
}

function withoutPrivateTierUrls(asset: CanonicalAsset): CanonicalAsset {
  const { variants } = asset;
  return {
    ...asset,
    gatewayUrl: publicUrl(asset.gatewayUrl),
    variants: {
      ...variants,
      original: publicUrl(variants.original) ?? '',
      preview: publicUrl(variants.preview),
      thumbnail: publicUrl(variants.thumbnail),
      playback: variants.playback?.filter((item) => !isPrivateTierUrl(item.url)),
      alternates: variants.alternates?.filter((item) => !isPrivateTierUrl(item.url)),
      streaming: variants.streaming?.filter(
        (item) => !isPrivateTierUrl(item.url) && !(item.variants ?? []).some((variant) => isPrivateTierUrl(variant.url))
      )
    }
  };
}

/** One alternate per format; the first one recorded for a format stays. */
function mergeAlternates(existing?: MediaAlternate[], incoming?: MediaAlternate[]): MediaAlternate[] | undefined {
  const byType = new Map<string, MediaAlternate>();
  for (const alternate of [...(existing ?? []), ...(incoming ?? [])]) {
    if (alternate?.url && alternate.mimeType && !byType.has(alternate.mimeType)) byType.set(alternate.mimeType, alternate);
  }
  return byType.size > 0 ? [...byType.values()] : undefined;
}

// Records are bytes: deflated (see assetRecordCodec) or, from before, JSON.
const asBuffers = () => commandOptions({ returnBuffers: true });
const encodeRecord = (asset: CanonicalAsset): Buffer => encodeAssetRecord(asset, config.assetStoreCompression);

function redisAssetKey(assetId: string): string {
  return `${config.assetStoreRedisPrefix}:${assetId}`;
}

async function pruneStaleRedisAssetIds(assetIds: string[]): Promise<void> {
  if (assetIds.length === 0) return;

  // The initial MGET is only a hint that an index member may be stale. A writer
  // can recreate the backing asset before cleanup runs, so re-check key
  // existence and remove the set member in one atomic Lua execution. If a
  // writer wins first, EXISTS is true and the restored index member survives;
  // if cleanup wins first, the writer's subsequent SADD restores it.
  await redis.eval(pruneStaleIndexLua, {
    keys: [redisIndexKey, ...assetIds.map(redisAssetKey)],
    arguments: assetIds,
  });
}

async function saveRedisAsset(asset: CanonicalAsset): Promise<CanonicalAsset> {
  const key = redisAssetKey(asset.assetId);
  const payload = encodeRecord(asset);
  const setResult = await redis.set(key, payload, { NX: true });
  if (setResult === 'OK') {
    await redis.sAdd(redisIndexKey, asset.assetId);
    return asset;
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await redis.watch(key);
    const existingRaw = await redis.get(asBuffers(), key);
    if (!existingRaw) {
      await redis.unwatch();
      const retryResult = await redis.set(key, payload, { NX: true });
      if (retryResult === 'OK') {
        await redis.sAdd(redisIndexKey, asset.assetId);
        return asset;
      }
      continue;
    }

    const merged = mergeCanonicalAsset(decodeAssetRecord(existingRaw), asset);
    const transaction = redis.multi();
    transaction.set(key, encodeRecord(merged));
    transaction.sAdd(redisIndexKey, asset.assetId);
    const execResult = await transaction.exec();
    if (execResult !== null) {
      return merged;
    }
  }

  const existing = await redis.get(asBuffers(), key);
  if (!existing) {
    return asset;
  }

  const merged = mergeCanonicalAsset(decodeAssetRecord(existing), asset);
  await redis.set(key, encodeRecord(merged));
  return merged;
}

async function replaceRedisAsset(asset: CanonicalAsset): Promise<CanonicalAsset> {
  const key = redisAssetKey(asset.assetId);
  await redis.set(key, encodeRecord(asset));
  await redis.sAdd(redisIndexKey, asset.assetId);
  return asset;
}

export async function saveAsset(asset: CanonicalAsset): Promise<CanonicalAsset> {
  if (config.assetStoreBackend === 'redis') {
    await initRedis();
    return saveRedisAsset(asset);
  }

  await ensureStore();
  const filePath = getFilePath();
  const raw = await fs.readFile(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as { assets: CanonicalAsset[] };
  const exists = parsed.assets.find((item) => item.assetId === asset.assetId);
  if (!exists) {
    parsed.assets.push(asset);
    await fs.writeFile(filePath, JSON.stringify(parsed, null, 2), 'utf-8');
    return asset;
  }

  const merged = mergeCanonicalAsset(exists, asset);
  parsed.assets = parsed.assets.map((item) => item.assetId === asset.assetId ? merged : item);
  await fs.writeFile(filePath, JSON.stringify(parsed, null, 2), 'utf-8');
  return merged;
}

export async function replaceAsset(asset: CanonicalAsset): Promise<CanonicalAsset> {
  if (config.assetStoreBackend === 'redis') {
    await initRedis();
    return replaceRedisAsset(asset);
  }

  await ensureStore();
  const filePath = getFilePath();
  const raw = await fs.readFile(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as { assets: CanonicalAsset[] };
  const existingIndex = parsed.assets.findIndex((item) => item.assetId === asset.assetId);

  if (existingIndex === -1) {
    parsed.assets.push(asset);
  } else {
    parsed.assets[existingIndex] = asset;
  }

  await fs.writeFile(filePath, JSON.stringify(parsed, null, 2), 'utf-8');
  return asset;
}

export async function loadAsset(assetId: string): Promise<CanonicalAsset | null> {
  if (config.assetStoreBackend === 'redis') {
    await initRedis();
    const row = await redis.get(asBuffers(), redisAssetKey(assetId));
    return row ? decodeAssetRecord(row) : null;
  }

  await ensureStore();
  const filePath = getFilePath();
  const raw = await fs.readFile(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as { assets: CanonicalAsset[] };
  return parsed.assets.find((asset) => asset.assetId === assetId) ?? null;
}

/** The records of these ids that exist, up to a few thousand at a time. */
export async function loadAssets(assetIds: readonly string[]): Promise<CanonicalAsset[]> {
  if (assetIds.length === 0) return [];
  if (config.assetStoreBackend === 'redis') {
    await initRedis();
    const assets: CanonicalAsset[] = [];
    for (let start = 0; start < assetIds.length; start += redisReadBatchSize) {
      const keys = assetIds.slice(start, start + redisReadBatchSize).map(redisAssetKey);
      for (const row of await redis.mGet(asBuffers(), keys)) if (row) assets.push(decodeAssetRecord(row));
    }
    return assets;
  }
  const wanted = new Set(assetIds);
  return (await loadAllAssets()).filter((asset) => wanted.has(asset.assetId));
}

export async function loadAllAssets(): Promise<CanonicalAsset[]> {
  if (config.assetStoreBackend === 'redis') {
    await initRedis();
    const assets: CanonicalAsset[] = [];
    const seenIds = new Set<string>();
    let batch: string[] = [];

    const flushBatch = async (): Promise<void> => {
      if (batch.length === 0) return;
      const ids = batch;
      batch = [];
      const rows = await redis.mGet(asBuffers(), ids.map(redisAssetKey));
      const staleIds: string[] = [];

      for (let index = 0; index < ids.length; index += 1) {
        const row = rows[index];
        if (!row) {
          staleIds.push(ids[index]);
          continue;
        }
        assets.push(decodeAssetRecord(row));
      }

      await pruneStaleRedisAssetIds(staleIds);
    };

    for await (const assetId of redis.sScanIterator(redisIndexKey, { COUNT: redisReadBatchSize })) {
      if (seenIds.has(assetId)) continue;
      seenIds.add(assetId);
      batch.push(assetId);
      if (batch.length >= redisReadBatchSize) {
        await flushBatch();
      }
    }

    await flushBatch();
    return assets;
  }

  await ensureStore();
  const filePath = getFilePath();
  const raw = await fs.readFile(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as { assets: CanonicalAsset[] };
  return parsed.assets;
}

/** Removes an asset record (its objects are deleted by the caller). */
export async function deleteAsset(assetId: string): Promise<void> {
  if (config.assetStoreBackend === 'redis') {
    await initRedis();
    await redis.del(redisAssetKey(assetId));
    await redis.sRem(redisIndexKey, assetId);
    return;
  }

  await ensureStore();
  const filePath = getFilePath();
  const raw = await fs.readFile(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as { assets: CanonicalAsset[] };
  const remaining = parsed.assets.filter((asset) => asset.assetId !== assetId);
  if (remaining.length !== parsed.assets.length) {
    await fs.writeFile(filePath, JSON.stringify({ ...parsed, assets: remaining }, null, 2), 'utf-8');
  }
}
