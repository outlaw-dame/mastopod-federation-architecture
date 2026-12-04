/**
 * Media of a public post, as stored in the search/feed document.
 *
 * Sources are stored, never delivery links: an ActivityPub attachment keeps
 * its URL, an ATProto embed keeps the author's DID and the blob CID. The feed
 * turns them into reader links at hydration time (FeedMediaLinker), so a
 * change of CDN, proxy key or PDS never leaves stale links in the index.
 */
export interface PublicContentMediaItem {
  /** ActivityPub: the attachment URL. */
  url?: string;
  /** ATProto: the repo DID and the blob CID. */
  atDid?: string;
  atCid?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  alt?: string;
}

export const MAX_INDEXED_MEDIA_ITEMS = 8;
const MAX_ALT_LENGTH = 1500;
const CID_PATTERN = /^b[a-z2-7]{20,200}$/;
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2048}$/;

/** Media items from an ActivityPub object's `attachment` (and Link `href`s). */
export function mediaItemsFromActivityPub(attachment: unknown): PublicContentMediaItem[] {
  const entries = Array.isArray(attachment) ? attachment : attachment === undefined || attachment === null ? [] : [attachment];
  const items: PublicContentMediaItem[] = [];
  for (const entry of entries) {
    if (items.length >= MAX_INDEXED_MEDIA_ITEMS) break;
    if (typeof entry === 'string') {
      const url = safeHttpUrl(entry);
      if (url) items.push({ url });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const url = firstUrl(record['url']) ?? safeHttpUrl(record['href']);
    if (!url) continue;
    items.push(compact({
      url,
      mimeType: shortText(record['mediaType'], 128),
      width: dimension(record['width']),
      height: dimension(record['height']),
      alt: shortText(record['name'], MAX_ALT_LENGTH),
    }));
  }
  return items;
}

/** Media items from an app.bsky.feed.post record's embed. */
export function mediaItemsFromAtprotoPost(did: string, record: Record<string, unknown>): PublicContentMediaItem[] {
  if (!DID_PATTERN.test(did)) return [];
  const items: PublicContentMediaItem[] = [];
  const visit = (embed: unknown): void => {
    if (!embed || typeof embed !== 'object') return;
    const value = embed as Record<string, unknown>;
    const type = value['$type'];
    if (type === 'app.bsky.embed.images' && Array.isArray(value['images'])) {
      for (const image of value['images']) {
        if (!image || typeof image !== 'object') continue;
        const entry = image as Record<string, unknown>;
        pushBlob(entry['image'], entry['alt'], entry['aspectRatio']);
      }
    } else if (type === 'app.bsky.embed.video') {
      pushBlob(value['video'], value['alt'], value['aspectRatio']);
    } else if (type === 'app.bsky.embed.recordWithMedia') {
      visit(value['media']);
    }
  };
  const pushBlob = (blob: unknown, alt: unknown, aspectRatio: unknown): void => {
    if (items.length >= MAX_INDEXED_MEDIA_ITEMS || !blob || typeof blob !== 'object') return;
    const ref = blobCid(blob as Record<string, unknown>);
    if (!ref) return;
    const ratio = aspectRatio && typeof aspectRatio === 'object' ? (aspectRatio as Record<string, unknown>) : {};
    items.push(compact({
      atDid: did,
      atCid: ref,
      mimeType: shortText((blob as Record<string, unknown>)['mimeType'], 128),
      width: dimension(ratio['width']),
      height: dimension(ratio['height']),
      alt: shortText(alt, MAX_ALT_LENGTH),
    }));
  };
  visit(record['embed']);
  return items;
}

/** A blob ref's CID, whether decoded as `{ $link }` (JSON) or as a CID object (CBOR). */
function blobCid(blob: Record<string, unknown>): string | null {
  const ref = blob['ref'];
  let cid: unknown = null;
  if (ref && typeof ref === 'object') {
    const link = (ref as Record<string, unknown>)['$link'];
    cid = typeof link === 'string' ? link : typeof (ref as { toString?: unknown }).toString === 'function' ? String(ref) : null;
  } else if (typeof blob['cid'] === 'string') {
    cid = blob['cid']; // legacy blob refs
  }
  return typeof cid === 'string' && CID_PATTERN.test(cid) ? cid : null;
}

function firstUrl(value: unknown): string | null {
  if (typeof value === 'string') return safeHttpUrl(value);
  if (Array.isArray(value)) {
    for (const entry of value) {
      const url = firstUrl(entry);
      if (url) return url;
    }
    return null;
  }
  if (value && typeof value === 'object') return safeHttpUrl((value as Record<string, unknown>)['href']);
  return null;
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function shortText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, max);
  return cleaned.length > 0 ? cleaned : undefined;
}

function dimension(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 20_000 ? value : undefined;
}

function compact(item: PublicContentMediaItem): PublicContentMediaItem {
  return Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)) as PublicContentMediaItem;
}
