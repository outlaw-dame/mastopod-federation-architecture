import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { CanonicalAsset } from '../contracts/CanonicalAsset';

/**
 * Asset records in Redis, deflated against a preset dictionary.
 *
 * A record is a few hundred bytes of the same field names, MIME types and URL
 * shapes over and over, too short for plain deflate to find much to share.
 * A preset dictionary holding those strings gives deflate something to point
 * back to from the first byte: records came out ~77% smaller (1,761 -> 411 B
 * on average) against ~64% for plain deflate, at ~35 us each, measured.
 *
 * Layout: 0x00 'Z' <version> <raw deflate>. A JSON record starts with '{', so
 * both kinds read back, and records written with compression off still load.
 *
 * NEVER EDIT A DICTIONARY ONCE RELEASED: records written with it can only be
 * read with the same bytes. To change it, add a new version and keep the old.
 */
const MAGIC_0 = 0x00;
const MAGIC_1 = 0x5a; // 'Z'

// Most frequent strings last: deflate reaches the end of the dictionary in
// the fewest bits.
const DICTIONARY_V1 = Buffer.from([
  '"signals":[],"labels":[],"confidence":,"source":"google-vision","source":"pdq-hash",',
  '"focalPoint":[,"contentWarning":"","duration":"","mimeType":"audio/mpeg","mimeType":"audio/ogg; codecs=opus",',
  '"protocol":"dash","url":"https://","/dash/stream.mpd","mimeType":"application/dash+xml","defaultVariantLabel":"mp4-720w","variants":[{"label":"mp4-720w","url":"https://",',
  '"protocol":"hls","url":"https://","/dash/master.m3u8","mimeType":"application/vnd.apple.mpegurl","defaultVariantLabel":"mp4-720w","variants":[{"label":"mp4-480w","url":"https://","/dash/media_0.m3u8","mimeType":"application/vnd.apple.mpegurl","width":480,"height":270,"bitrateKbps":},{"label":"mp4-720w","url":"https://","/dash/media_1.m3u8",',
  '"playback":[{"label":"mp4-480w","url":"https://","-mp4-480w.mp4","mimeType":"video/mp4","width":480,"height":270,"bitrateKbps":},',
  '{"label":"mp4-720w","url":"https://","-mp4-720w.mp4","mimeType":"video/mp4","width":720,"height":406,"bitrateKbps":},',
  '{"label":"av1-720w","url":"https://","-av1-720w.webm","mimeType":"video/webm; codecs=\\"av01.0.04M.08, opus\\"","width":720,"height":406,"bitrateKbps":}],',
  '"streaming":[{"protocol":"hls","mimeType":"video/mp4","mimeType":"image/gif","mimeType":"image/png","mimeType":"image/jpeg",',
  '"alternates":[{"url":"https://","-avif.avif","mimeType":"image/avif","width":,"height":}],',
  '"sourceUrls":["https://","/media_attachments/files/","/original/",".jpeg",".png",".mp4","/data/"],',
  '"variants":{"original":"https://","preview":"https://","-preview.webp","thumbnail":"https://","-thumb.webp"},',
  '"visibility":"private","gatewayUrl":"https://ipfs.filebase.io/ipfs/bafybei","cid":"bafybei","digestMultibase":"uEiA",',
  '"alt":"","blurhash":"L","isSensitive":false,"isSensitive":true,',
  '"createdAt":"2026-12-05T00:00:00.000Z","firstSeenAt":"2026-12-05T00:00:00.000Z","lastSeenAt":"2026-12-05T00:00:00.000Z","ingestCount":1}',
  '{"assetId":"","ownerId":"remote:https://","ownerIds":["remote:https://"],"ownerId":"https://","ownerIds":["https://"],"sha256":"","cid":"","mimeType":"image/webp","size":,"width":,"height":,"canonicalUrl":"https://",".webp","visibility":"public",'
].join(''));

const DICTIONARIES: Record<number, Buffer> = { 1: DICTIONARY_V1 };
const CURRENT_VERSION = 1;
/** No asset record comes near this; a larger inflate is refused. */
const MAX_RECORD_BYTES = 4 * 1024 * 1024;

/** The bytes to store for an asset: deflated, or JSON when compress is false. */
export function encodeAssetRecord(asset: CanonicalAsset, compress: boolean): Buffer {
  const json = Buffer.from(JSON.stringify(asset), 'utf8');
  if (!compress) return json;
  const body = deflateRawSync(json, { level: 6, dictionary: DICTIONARIES[CURRENT_VERSION] });
  return Buffer.concat([Buffer.from([MAGIC_0, MAGIC_1, CURRENT_VERSION]), body]);
}

/** Reads a stored asset record of either kind. */
export function decodeAssetRecord(raw: Buffer | string): CanonicalAsset {
  if (typeof raw === 'string') return JSON.parse(raw) as CanonicalAsset;
  if (raw.length >= 3 && raw[0] === MAGIC_0 && raw[1] === MAGIC_1) {
    const dictionary = DICTIONARIES[raw[2]!];
    if (!dictionary) throw new Error(`asset record uses unknown dictionary version ${raw[2]}`);
    return JSON.parse(inflateRawSync(raw.subarray(3), { dictionary, maxOutputLength: MAX_RECORD_BYTES }).toString('utf8')) as CanonicalAsset;
  }
  return JSON.parse(raw.toString('utf8')) as CanonicalAsset;
}
