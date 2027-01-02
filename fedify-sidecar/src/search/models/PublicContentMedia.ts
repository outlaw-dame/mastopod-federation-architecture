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

export const MAX_INDEXED_MEDIA_ITEMS = 10;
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
    // Link previews (text/html), FEP-0ea0 payment links, PropertyValues and
    // other non-media attachments are not media.
    if (!isMediaEntry(record)) continue;
    const picked = pickMediaLink(record['url']) ?? pickMediaLink(record['href']);
    if (!picked) continue;
    items.push(compact({
      url: picked.url,
      mimeType: shortText(record['mediaType'], 128) ?? picked.mimeType,
      width: dimension(record['width'] ?? record['as:width']),
      height: dimension(record['height'] ?? record['as:height']),
      alt: shortText(record['name'], MAX_ALT_LENGTH),
    }));
  }
  return items;
}

/** Our media pipeline takes files up to this size; the shorter side of the largest version taken. */
const MAX_FILE_BYTES = 99_000_000;
const MAX_VIDEO_SIDE = 1080;

const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
const linksOf = (value: unknown): Record<string, unknown>[] =>
  asList(value).filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null && !Array.isArray(entry));

/** A post that is a video or a sound itself (PeerTube, Funkwhale), rather than one that attaches some. */
export const isMediaPost = (object: Record<string, unknown>): boolean => object['type'] === 'Video' || object['type'] === 'Audio';

/**
 * The file of such a post: it names several in `url` (PeerTube also inside a playlist's `tag`), of which the largest
 * one a feed can use is taken. Null when each is too large or only a playlist.
 */
export function ownMediaItem(object: Record<string, unknown>): PublicContentMediaItem | null {
  const wanted = object['type'] === 'Video' ? /^video\/(mp4|webm)$/i : /^audio\//i;
  const codecs = (link: Record<string, unknown>) => linksOf(link['attachment'])
    .flatMap((property) => property['name'] === 'ffprobe_codec_type' ? [property['value']] : []);
  const side = (link: Record<string, unknown>) => Math.min(dimension(link['height']) ?? 0, dimension(link['width']) ?? Infinity);
  const files = linksOf(object['url'])
    .flatMap((link) => [link, ...linksOf(link['tag'])])
    .filter((link) => typeof link['mediaType'] === 'string' && wanted.test(link['mediaType']) && safeHttpUrl(link['href']) !== null);
  // Picture and sound can be separate files, for players that join them: neither is the video on its own.
  const isSound = (link: Record<string, unknown>) => object['type'] === 'Video' &&
    (link['height'] === 0 || (codecs(link).includes('audio') && !codecs(link).includes('video')));
  const apart = files.some(isSound);
  const best = files
    .filter((link) => !isSound(link) && !(apart && codecs(link).length > 0 && !codecs(link).includes('audio')))
    .filter((link) => side(link) <= MAX_VIDEO_SIDE && !(typeof link['size'] === 'number' && link['size'] > MAX_FILE_BYTES))
    .sort((a, b) => side(b) - side(a))[0];
  if (!best) return null;
  return compact({
    url: safeHttpUrl(best['href'])!,
    mimeType: shortText(best['mediaType'], 128),
    width: dimension(best['width']),
    height: dimension(best['height']),
  });
}

/** The page a post is on: PeerTube and Funkwhale name it among the files. */
export function pageOfPost(object: Record<string, unknown>): string | undefined {
  const value = object['url'];
  if (typeof value === 'string') return value;
  for (const entry of asList(value)) {
    const page = typeof entry === 'string' ? entry : linksOf(entry).find((link) => link['mediaType'] === 'text/html')?.['href'];
    const url = safeHttpUrl(page);
    if (url) return url;
  }
  return undefined;
}

/** Media items from an app.bsky.feed.post record's embed. */
export function mediaItemsFromAtprotoPost(did: string, record: Record<string, unknown>): PublicContentMediaItem[] {
  if (!DID_PATTERN.test(did)) return [];
  const items: PublicContentMediaItem[] = [];
  const visit = (embed: unknown): void => {
    if (!embed || typeof embed !== 'object') return;
    const value = embed as Record<string, unknown>;
    const type = value['$type'];
    const pictures = type === 'app.bsky.embed.images' ? value['images'] : type === 'app.bsky.embed.gallery' ? value['items'] : null;
    if (Array.isArray(pictures)) {
      for (const image of pictures) {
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
    if (items.length >= MAX_INDEXED_MEDIA_ITEMS) return;
    const item = mediaItemFromAtBlob(did, blob, alt, aspectRatio);
    if (item) items.push(item);
  };
  visit(record['embed']);
  return items;
}

/** Native Standard.site cover image; arbitrary app-specific body unions
 * require their own supported reader adapter, not generic recursive blob
 * extraction (which would risk mistaking non-media references for images).
 */
export function mediaItemsFromStandardSiteDocument(did: string, record: Record<string, unknown>): PublicContentMediaItem[] {
  const item = mediaItemFromAtBlob(did, record['coverImage']);
  return item?.mimeType?.startsWith('image/') ? [item] : [];
}

/** Shared AT blob reference projection for posts, covers and native article bodies. */
export function mediaItemFromAtBlob(
  did: string, blob: unknown, alt?: unknown, aspectRatio?: unknown,
): PublicContentMediaItem | null {
  if (!DID_PATTERN.test(did) || !blob || typeof blob !== 'object' || Array.isArray(blob)) return null;
  const record = blob as Record<string, unknown>;
  const cid = blobCid(record);
  if (!cid) return null;
  const ratio = aspectRatio && typeof aspectRatio === 'object' ? aspectRatio as Record<string, unknown> : {};
  return compact({
    atDid: did, atCid: cid,
    mimeType: shortText(record['mimeType'], 128),
    width: dimension(ratio['width']), height: dimension(ratio['height']),
    alt: shortText(alt, MAX_ALT_LENGTH),
  });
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

const MEDIA_TYPES = new Set(['Image', 'Video', 'Audio', 'Document']);
const MEDIA_MIME = /^(image|video|audio)\//i;
// Manifests name their segments on the remote server: the proxy can't serve them.
const STREAM_MANIFEST_MIME = /^application\/(x-mpegurl|vnd\.apple\.mpegurl|dash\+xml)$/i;

function typesOf(record: Record<string, unknown>): string[] {
  const type = record['type'];
  return (Array.isArray(type) ? type : [type]).filter((value): value is string => typeof value === 'string');
}

/** A media attachment: a media type, or a media MIME type; an untyped object with neither still counts. */
function isMediaEntry(record: Record<string, unknown>): boolean {
  const types = typesOf(record);
  const mediaType = typeof record['mediaType'] === 'string' ? record['mediaType'] : '';
  if (types.some((type) => MEDIA_TYPES.has(type)) || MEDIA_MIME.test(mediaType)) return true;
  return types.length === 0 && !mediaType;
}

/**
 * The link to index from a `url`/`href` value: among Link objects, the first
 * with a media MIME type (an MP4 before the next), skipping page links and
 * streaming manifests; a bare string otherwise.
 */
function pickMediaLink(value: unknown): { url: string; mimeType?: string } | null {
  const entries = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  let fallback: { url: string } | null = null;
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const url = safeHttpUrl(entry);
      if (url && !fallback) fallback = { url };
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const link = entry as Record<string, unknown>;
    const mimeType = typeof link['mediaType'] === 'string' ? link['mediaType'] : '';
    const url = safeHttpUrl(link['href']) ?? safeHttpUrl(link['url']);
    if (!url || STREAM_MANIFEST_MIME.test(mimeType)) continue;
    if (MEDIA_MIME.test(mimeType)) return { url, mimeType: shortText(mimeType, 128) };
    if (!mimeType && !fallback) fallback = { url };
  }
  return fallback;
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
