import { config } from '../config/config';
import { logger } from '../logger';
import type { CanonicalAsset } from '../contracts/CanonicalAsset';
import { loadAsset } from './assetStore';
import { objectKeyFromCanonicalMediaUrl } from './cdnUrlBuilder';
import {
  deleteFromFilebase,
  downloadFromFilebase,
  headFilebaseObject,
  listFilebaseKeys,
  uploadToFilebase,
  type FilebaseObjectClass
} from './filebaseClient';
import { buildMediaObjectUrl } from './mediaObjectLayout';
import { purgeCdnUrls, type CdnPurgeResult } from './cdnPurge';

/**
 * Takedown of media our own accounts posted: every public object (original,
 * preview, thumbnail, playback, streaming manifests and all their segments)
 * moves out of the public bucket into `private/quarantine/` and the CDN is
 * purged; revoking the takedown moves them back. Without a private store the
 * objects are deleted instead (a takedown must win over keeping bytes for a
 * revoke); the pod still holds the original. Remote media is dropped instead
 * (see remoteMediaCache), since it is fetched again on the next view.
 */

export interface QuarantineRecordStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<string | null>;
  del(keys: string | string[]): Promise<number>;
}

export type QuarantineResult =
  | { status: 'quarantined' | 'deleted'; keys: string[]; cdnPurge: CdnPurgeResult }
  | { status: 'not-local' | 'nothing-public' };

const recordKey = (sha256: string) => `media:takedown:quarantine:${sha256}`;
const quarantineKeyFor = (key: string) => `private/quarantine/${key}`;
/** Bound on objects moved for one asset (a long video at several bitrates has a few thousand segments). */
const MAX_OBJECTS = 20_000;

export function publicObjectUrls(asset: CanonicalAsset): string[] {
  const urls = [asset.canonicalUrl, asset.variants.original, asset.variants.preview, asset.variants.thumbnail];
  for (const playback of asset.variants.playback ?? []) urls.push(playback.url);
  for (const alternate of asset.variants.alternates ?? []) urls.push(alternate.url);
  for (const manifest of asset.variants.streaming ?? []) {
    urls.push(manifest.url);
    for (const variant of manifest.variants ?? []) urls.push(variant.url);
  }
  return [...new Set(urls.filter((url): url is string => typeof url === 'string' && url.length > 0))];
}

/** Every public object key of an asset, streaming segments included. */
export async function publicObjectKeys(asset: CanonicalAsset): Promise<string[]> {
  const keys = new Set<string>();
  for (const url of publicObjectUrls(asset)) {
    const key = objectKeyFromCanonicalMediaUrl(url);
    if (key && !key.startsWith('private/')) keys.add(key);
  }
  for (const manifest of asset.variants.streaming ?? []) {
    const key = objectKeyFromCanonicalMediaUrl(manifest.url);
    if (!key || key.startsWith('private/')) continue;
    // Segments sit under a protocol folder (`<sha>/dash/...`), next to the
    // manifest; HLS shares DASH's segments and folder.
    const match = /\/(hls|dash)\//.exec(key);
    if (!match || match.index <= 0) continue;
    for (const segment of await listFilebaseKeys(key.slice(0, match.index + match[0].length - 1), MAX_OBJECTS)) keys.add(segment);
  }
  return [...keys].slice(0, MAX_OBJECTS);
}

export function objectClassForKey(key: string): FilebaseObjectClass {
  if (/\/(hls|dash)\//.test(key)) return /\.(m3u8|mpd)$/.test(key) ? 'streaming-manifest' : 'streaming-segment';
  if (/-preview\.[a-z0-9]+$/.test(key)) return 'image-preview';
  if (/-thumb\.[a-z0-9]+$/.test(key)) return 'image-thumbnail';
  return 'canonical-original';
}

export async function quarantineLocalAsset(
  store: QuarantineRecordStore,
  sha256: string,
  isRemoteOwner: (owner: string) => boolean
): Promise<QuarantineResult> {
  const asset = await loadAsset(sha256);
  if (!asset) return { status: 'not-local' };
  const owners = asset.ownerIds?.length ? asset.ownerIds : [asset.ownerId];
  if (!owners.some((owner) => !isRemoteOwner(owner))) return { status: 'not-local' };
  const keep = config.mediaPrivateStore !== 'none';
  if (!keep) logger.warn({ sha256 }, 'takedown-deleting-public-objects-no-private-store');

  const existing = await readRecord(store, sha256);
  const moved = new Set(existing.keys);
  const touched: string[] = [];
  for (const key of await publicObjectKeys(asset)) {
    const head = await headFilebaseObject(key);
    if (!head.exists) continue;
    if (keep) {
      const bytes = await downloadFromFilebase(key);
      await uploadToFilebase({
        key: quarantineKeyFor(key),
        body: bytes,
        contentType: head.contentType || asset.mimeType,
        objectClass: 'canonical-original'
      });
    }
    // Record before deleting, so a crash never loses track of moved bytes.
    moved.add(key);
    await store.set(recordKey(sha256), JSON.stringify({ keys: [...moved], deleted: !keep || existing.deleted }));
    await deleteFromFilebase(key);
    touched.push(key);
  }
  if (moved.size === 0) return { status: 'nothing-public' };
  return {
    status: keep ? 'quarantined' : 'deleted',
    keys: [...moved],
    cdnPurge: touched.length > 0 ? await purgeCdnUrls(touched.map((key) => buildMediaObjectUrl(key))) : 'not-configured'
  };
}

export async function restoreLocalAsset(store: QuarantineRecordStore, sha256: string): Promise<string[]> {
  const record = await readRecord(store, sha256);
  const restored: string[] = [];
  for (const key of record.keys) {
    const from = quarantineKeyFor(key);
    if (config.mediaPrivateStore === 'none') break;
    const head = await headFilebaseObject(from);
    if (!head.exists) continue;
    const bytes = await downloadFromFilebase(from);
    await uploadToFilebase({
      key,
      body: bytes,
      contentType: head.contentType || 'application/octet-stream',
      objectClass: objectClassForKey(key)
    });
    await deleteFromFilebase(from);
    restored.push(key);
  }
  if (record.deleted && restored.length < record.keys.length) {
    logger.warn({ sha256, missing: record.keys.length - restored.length }, 'takedown-revoked-objects-were-deleted');
  }
  await store.del(recordKey(sha256));
  return restored;
}

async function readRecord(store: QuarantineRecordStore, sha256: string): Promise<{ keys: string[]; deleted: boolean }> {
  const raw = await store.get(recordKey(sha256));
  if (!raw) return { keys: [], deleted: false };
  try {
    const parsed = JSON.parse(raw) as unknown;
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [];
    if (Array.isArray(parsed)) return { keys: strings(parsed), deleted: false };
    if (parsed && typeof parsed === 'object') {
      const record = parsed as { keys?: unknown; deleted?: unknown };
      return { keys: strings(record.keys), deleted: record.deleted === true };
    }
    return { keys: [], deleted: false };
  } catch {
    return { keys: [], deleted: false };
  }
}
