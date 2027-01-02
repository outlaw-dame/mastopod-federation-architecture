import { createReadStream } from 'node:fs';
import sharp from './safeSharp';

/**
 * Detects location metadata in media bytes without decoding pixels.
 *
 * - Images: an EXIF GPS IFD pointer (tag 0x8825) in IFD0. sharp exposes the
 *   raw EXIF block for JPEG, PNG (eXIf), WebP, AVIF and HEIF.
 * - Video (MP4/QuickTime): the ISO 6709 location atoms Apple, Android and
 *   most cameras write: `©xyz` or `com.apple.quicktime.location.ISO6709`, and
 *   the 3GPP `loci` box.
 *
 * The ATProto blob spec notes GPS in EXIF and allows a server to refuse such
 * uploads (https://atproto.com/specs/blob). A PDS must keep blobs byte-exact,
 * so refusing is the only way to keep a location out of an ATProto-authored
 * blob; media authored on the ActivityPods side is re-encoded instead.
 */
export async function hasLocationMetadata(bytes: Buffer, mimeType: string): Promise<boolean> {
  const normalized = mimeType.toLowerCase();
  if (normalized.startsWith('image/')) {
    try {
      const { exif } = await sharp(bytes, { failOn: 'none' }).metadata();
      return exif ? exifHasGps(exif) : false;
    } catch {
      return false;
    }
  }
  if (normalized.startsWith('video/') || normalized.startsWith('audio/')) {
    return containsAny(bytes, VIDEO_LOCATION_MARKERS);
  }
  return false;
}

/** The same check for media on disk: an image's header, or a video in chunks, never the whole file in memory. */
export async function hasLocationMetadataInFile(filePath: string, mimeType: string): Promise<boolean> {
  const normalized = mimeType.toLowerCase();
  if (normalized.startsWith('image/')) {
    try {
      const { exif } = await sharp(filePath, { failOn: 'none' }).metadata();
      return exif ? exifHasGps(exif) : false;
    } catch {
      return false;
    }
  }
  if (!normalized.startsWith('video/') && !normalized.startsWith('audio/')) return false;
  // A marker may straddle two chunks: keep the end of each for the next.
  const overlap = Math.max(...VIDEO_LOCATION_MARKERS.map((marker) => marker.length)) - 1;
  let tail: Buffer = Buffer.alloc(0);
  for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    const window = Buffer.concat([tail, chunk as Buffer]);
    if (containsAny(window, VIDEO_LOCATION_MARKERS)) return true;
    tail = Buffer.from(window.subarray(-overlap));
  }
  return false;
}

const VIDEO_LOCATION_MARKERS = [
  Buffer.from([0xa9, 0x78, 0x79, 0x7a]), // ©xyz
  Buffer.from('com.apple.quicktime.location.ISO6709', 'latin1'),
  Buffer.from('loci', 'latin1')
];

function containsAny(haystack: Buffer, needles: Buffer[]): boolean {
  return needles.some((needle) => haystack.indexOf(needle) >= 0);
}

/** True when IFD0 of an EXIF block points to a GPS IFD with at least one entry. */
export function exifHasGps(exif: Buffer): boolean {
  // sharp returns the block with or without the "Exif\0\0" APP1 header.
  let tiff = exif;
  if (tiff.subarray(0, 6).toString('latin1') === 'Exif\u0000\u0000') tiff = tiff.subarray(6);
  if (tiff.length < 8) return false;
  const order = tiff.subarray(0, 2).toString('latin1');
  const little = order === 'II';
  if (!little && order !== 'MM') return false;
  const u16 = (offset: number) => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const u32 = (offset: number) => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (u16(2) !== 42) return false;
  const ifd0 = u32(4);
  if (ifd0 + 2 > tiff.length) return false;
  const entries = u16(ifd0);
  for (let index = 0; index < entries; index += 1) {
    const entry = ifd0 + 2 + index * 12;
    if (entry + 12 > tiff.length) return false;
    if (u16(entry) === 0x8825) {
      const gpsIfd = u32(entry + 8);
      return gpsIfd + 2 <= tiff.length && u16(gpsIfd) > 0;
    }
  }
  return false;
}
