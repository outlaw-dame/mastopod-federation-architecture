import { config } from '../config/config';
import { logger } from '../logger';
import type { CanonicalAsset } from '../contracts/CanonicalAsset';
import { loadAsset } from './assetStore';
import { objectKeyFromCanonicalMediaUrl } from './cdnUrlBuilder';
import { deleteFromFilebase, downloadFromFilebase, headFilebaseObject, uploadToFilebase } from './filebaseClient';
import { purgeCdnUrls, type CdnPurgeResult } from './cdnPurge';

/**
 * Takedown of media our own accounts posted: the public objects (original,
 * preview, thumbnail, playback, streaming manifest) move out of the public
 * bucket into `private/quarantine/` and the CDN is purged; revoking the
 * takedown moves them back. Remote media is dropped instead (see
 * remoteMediaCache), since it is fetched again on the next view.
 */

export interface QuarantineRecordStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<string | null>;
  del(keys: string | string[]): Promise<number>;
}

export type QuarantineResult =
  | { status: 'quarantined'; keys: string[]; cdnPurge: CdnPurgeResult }
  | { status: 'not-local' | 'no-private-store' | 'nothing-public' };

const recordKey = (sha256: string) => `media:takedown:quarantine:${sha256}`;
const quarantineKeyFor = (key: string) => `private/quarantine/${key}`;

export function publicObjectUrls(asset: CanonicalAsset): string[] {
  const urls = [asset.canonicalUrl, asset.variants.original, asset.variants.preview, asset.variants.thumbnail];
  for (const playback of asset.variants.playback ?? []) urls.push(playback.url);
  for (const manifest of asset.variants.streaming ?? []) urls.push(manifest.url);
  return [...new Set(urls.filter((url): url is string => typeof url === 'string' && url.length > 0))];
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
  if (config.mediaPrivateStore === 'none') {
    // Without a private store there is nowhere to keep the bytes for a
    // revoke; the pod still refuses to serve or redirect to them.
    logger.warn({ sha256 }, 'takedown-quarantine-unavailable');
    return { status: 'no-private-store' };
  }

  const existing = await readRecord(store, sha256);
  const moved = new Set(existing);
  const urls: string[] = [];
  for (const url of publicObjectUrls(asset)) {
    const key = objectKeyFromCanonicalMediaUrl(url);
    if (!key || key.startsWith('private/')) continue;
    const head = await headFilebaseObject(key);
    if (!head.exists) continue;
    const bytes = await downloadFromFilebase(key);
    await uploadToFilebase({
      key: quarantineKeyFor(key),
      body: bytes,
      contentType: head.contentType || asset.mimeType,
      objectClass: 'canonical-original'
    });
    // Record before deleting, so a crash never loses track of moved bytes.
    moved.add(key);
    await store.set(recordKey(sha256), JSON.stringify([...moved]));
    await deleteFromFilebase(key);
    urls.push(url);
  }
  if (moved.size === 0) return { status: 'nothing-public' };
  return { status: 'quarantined', keys: [...moved], cdnPurge: await purgeCdnUrls(urls) };
}

export async function restoreLocalAsset(store: QuarantineRecordStore, sha256: string): Promise<string[]> {
  const keys = await readRecord(store, sha256);
  const restored: string[] = [];
  for (const key of keys) {
    const from = quarantineKeyFor(key);
    const head = await headFilebaseObject(from);
    if (!head.exists) continue;
    const bytes = await downloadFromFilebase(from);
    await uploadToFilebase({ key, body: bytes, contentType: head.contentType || 'application/octet-stream', objectClass: 'canonical-original' });
    await deleteFromFilebase(from);
    restored.push(key);
  }
  await store.del(recordKey(sha256));
  return restored;
}

async function readRecord(store: QuarantineRecordStore, sha256: string): Promise<string[]> {
  const raw = await store.get(recordKey(sha256));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : [];
  } catch {
    return [];
  }
}
