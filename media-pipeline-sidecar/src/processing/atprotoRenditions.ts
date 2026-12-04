import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from './safeSharp';
import { config } from '../config/config';
import { runFfmpeg, runFfmpegWithEncoderFallback } from './ffmpeg';
import { processImage } from './image';

/**
 * ATProto renditions of canonical media.
 *
 * ActivityPub and ATProto should publish the same canonical bytes, so the
 * first choice is always the pipeline's own canonical rendition (the WebP that
 * processImage makes for ActivityPub: orientation applied, all metadata
 * dropped). Only when a lexicon limit rules it out is a smaller rendition
 * made, with the same privacy processing. Encoding is deterministic for the
 * same input and libvips/ffmpeg build, so the same source maps to the same
 * object key.
 *
 * Limits from the app.bsky lexicons (bluesky-social/bsky, @atproto/api 0.33.0):
 *   post-image      image/*               2,000,000 bytes
 *   external-thumb  image/*               1,000,000 bytes
 *   profile-image   image/png|image/jpeg  1,000,000 bytes
 *   post-video      video/mp4           300,000,000 bytes
 */
export type AtprotoRenditionProfile = 'post-image' | 'external-thumb' | 'profile-image' | 'post-video';

export const ATPROTO_PROFILE_LIMITS: Record<AtprotoRenditionProfile, number> = {
  'post-image': 2_000_000,
  'external-thumb': 1_000_000,
  'profile-image': 1_000_000,
  'post-video': 300_000_000
};

export function isAtprotoRenditionProfile(value: unknown): value is AtprotoRenditionProfile {
  return typeof value === 'string' && value in ATPROTO_PROFILE_LIMITS;
}

export interface AtprotoRendition {
  buffer: Buffer;
  mimeType: string;
  width?: number;
  height?: number;
}

export class RenditionTooLargeError extends Error {
  constructor(profile: AtprotoRenditionProfile) {
    super(`media cannot be made to fit the ${profile} limit`);
    this.name = 'RenditionTooLargeError';
  }
}

const IMAGE_EDGE_LADDER = [4000, 3000, 2000, 1600, 1200, 1000, 800];
const QUALITY_LADDER = [82, 72, 62, 52];

export async function renderForAtproto(
  input: Buffer,
  mimeType: string,
  profile: AtprotoRenditionProfile
): Promise<AtprotoRendition> {
  if (profile === 'post-video') return renderVideo(input, mimeType);
  const maxBytes = ATPROTO_PROFILE_LIMITS[profile];

  if (profile !== 'profile-image') {
    // Same bytes as the ActivityPub canonical original when they fit.
    const canonical = await processImage(input);
    if (canonical.buffer.byteLength <= maxBytes) {
      return { buffer: canonical.buffer, mimeType: 'image/webp', width: canonical.width, height: canonical.height };
    }
  }

  const source = sharp(input, { limitInputPixels: config.imageMaxInputPixels, failOn: 'none' }).rotate();
  const { hasAlpha } = await source.clone().metadata();
  const profilePng = profile === 'profile-image' && hasAlpha === true;
  const edges = profile === 'profile-image' ? [3000, ...IMAGE_EDGE_LADDER.filter((edge) => edge < 3000)] : IMAGE_EDGE_LADDER;

  for (const edge of edges) {
    const resized = source.clone().resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true });
    if (profilePng) {
      const { data, info } = await resized.clone().png({ compressionLevel: 9, palette: true }).toBuffer({ resolveWithObject: true });
      if (data.byteLength <= maxBytes) return { buffer: data, mimeType: 'image/png', width: info.width, height: info.height };
      continue;
    }
    for (const quality of QUALITY_LADDER) {
      const encoder = profile === 'profile-image'
        ? resized.clone().jpeg({ quality, mozjpeg: true })
        : resized.clone().webp({ quality });
      const { data, info } = await encoder.toBuffer({ resolveWithObject: true });
      if (data.byteLength <= maxBytes) {
        return {
          buffer: data,
          mimeType: profile === 'profile-image' ? 'image/jpeg' : 'image/webp',
          width: info.width,
          height: info.height
        };
      }
    }
  }
  throw new RenditionTooLargeError(profile);
}

/**
 * MP4 for app.bsky.embed.video with container metadata (including location)
 * removed. H.264/AAC sources are remuxed without re-encoding; anything else
 * is transcoded, as Bluesky's and Blacksky's video services do.
 */
async function renderVideo(input: Buffer, mimeType: string): Promise<AtprotoRendition> {
  const workDir = await mkdtemp(path.join(tmpdir(), 'atproto-video-'));
  try {
    const source = path.join(workDir, 'source');
    const output = path.join(workDir, 'output.mp4');
    await writeFile(source, input);
    const strip = ['-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart'];
    let remuxed = false;
    if (mimeType === 'video/mp4' || mimeType === 'video/quicktime') {
      try {
        await runFfmpeg(['-y', '-v', 'error', '-i', source, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', ...strip, output]);
        remuxed = true;
      } catch {
        remuxed = false;
      }
    }
    if (!remuxed) {
      await runFfmpegWithEncoderFallback({
        preferredEncoder: 'libx264',
        buildArgs: (encoder) => [
          '-y', '-v', 'error', '-i', source,
          '-map', '0:v:0', '-map', '0:a?',
          '-c:v', encoder, '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'veryfast',
          '-c:a', 'aac', '-b:a', '128k',
          ...strip, output
        ]
      });
    }
    const buffer = await readFile(output);
    if (buffer.byteLength > ATPROTO_PROFILE_LIMITS['post-video']) throw new RenditionTooLargeError('post-video');
    return { buffer, mimeType: 'video/mp4' };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
