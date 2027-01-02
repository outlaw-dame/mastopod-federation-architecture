import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from './safeSharp';
import { config } from '../config/config';
import { runFfmpeg } from './ffmpeg';
import { processImage } from './image';
import { probeVideoCodecs } from './video';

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

/** Fits a frame within 1920 by 1920 (1080p, either way up), at even sizes, never larger than it was. */
const TRANSCODE_FILTER =
  "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2";

/**
 * MP4 for app.bsky.embed.video with container metadata (including location)
 * removed. An H.264 picture and AAC sound are copied without re-encoding; HEVC
 * and anything else is transcoded, at no more than 1080p, as Bluesky's and Blacksky's video services do.
 */
export async function renderVideoFileForAtproto(
  source: string,
  mimeType: string,
  workDir: string
): Promise<{ path: string; size: number; mimeType: string }> {
  const output = path.join(workDir, 'output.mp4');
  const streams = await probeVideoCodecs(source);
  // Only what every Bluesky app plays is copied: iPhones record HEVC, often in 10 bits, which many browsers can't show.
  const copyVideo = streams.video === 'h264' && ['yuv420p', 'yuvj420p'].includes(streams.pixelFormat ?? '');
  const audio = streams.audio === 'aac' ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k'];
  const render = (video: string[]) => runFfmpeg([
    '-y', '-v', 'error', '-i', source, '-map', '0:v:0', '-map', '0:a:0?', ...video, ...audio,
    '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', output
  ]);
  let copied = false;
  if (copyVideo) {
    try {
      await render(['-c:v', 'copy']);
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (!copied) {
    await render([
      '-vf', TRANSCODE_FILTER,
      '-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'veryfast'
    ]);
  }
  const { size } = await stat(output);
  if (size > ATPROTO_PROFILE_LIMITS['post-video']) throw new RenditionTooLargeError('post-video');
  return { path: output, size, mimeType: 'video/mp4' };
}

/** The same from and to memory, for callers that hold the bytes already. */
async function renderVideo(input: Buffer, mimeType: string): Promise<AtprotoRendition> {
  const workDir = await mkdtemp(path.join(tmpdir(), 'atproto-video-'));
  try {
    const source = path.join(workDir, 'source');
    await writeFile(source, input);
    const rendition = await renderVideoFileForAtproto(source, mimeType, workDir);
    return { buffer: await readFile(rendition.path), mimeType: rendition.mimeType };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
