import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from './safeSharp';
import { config } from '../config/config';
import { logger } from '../logger';
import { boundedExecOptions, withLocalInputsOnly } from './ffmpegArgs';
import { getFfmpegPath } from '../utils/videoTooling';
import { probeMediaStreams } from './audio';

const rawExecFileAsync = promisify(execFile);

/**
 * How an animated GIF is published: as a short silent video, or (when it has
 * transparency, which H.264 and AV1 cannot carry) as animated WebP.
 *
 * Video is 62-94% smaller than animated WebP for the same look and costs
 * 7-21x less CPU to play back (measured on five GIFs), and it is how
 * Mastodon ("gifv") and Bluesky (video embed, presentation "gif") show GIFs.
 */
export type GifPublishing = 'video' | 'image';

export interface GifInspection {
  publishAs: GifPublishing;
  /** Why it stays an image, when it does. */
  reason?: 'disabled' | 'not-animated-gif' | 'transparent' | 'too-large' | 'too-small' | 'unreadable';
}

/**
 * Decides how one uploaded file is published. Only animated GIFs with no
 * transparent pixel in any frame, as a browser composites them, become video.
 * The check decodes every frame, so it runs only within IMAGE_MAX_INPUT_PIXELS
 * (all frames together); a larger GIF keeps today's image path.
 */
export async function inspectGif(inputPath: string, mimeType: string): Promise<GifInspection> {
  if (mimeType !== 'image/gif') return { publishAs: 'image', reason: 'not-animated-gif' };
  if (!config.gifAsVideoEnabled) return { publishAs: 'image', reason: 'disabled' };
  try {
    const probe = await sharp(inputPath, { limitInputPixels: config.imageMaxInputPixels }).metadata();
    const pages = probe.pages ?? 1;
    if (probe.format !== 'gif' || pages < 2) return { publishAs: 'image', reason: 'not-animated-gif' };
    const width = probe.width ?? 0;
    const frameHeight = probe.pageHeight ?? probe.height ?? 0;
    // H.264 4:2:0 needs at least 2 x 2 after cropping to even sizes.
    if (width < 2 || frameHeight < 2) return { publishAs: 'image', reason: 'too-small' };
    if (width * frameHeight * pages > config.imageMaxInputPixels || width * frameHeight > config.videoMaxPixels) {
      return { publishAs: 'image', reason: 'too-large' };
    }
    if (await hasTransparency(inputPath)) return { publishAs: 'image', reason: 'transparent' };
    return { publishAs: 'video' };
  } catch (error) {
    // The image path reports what is wrong with the file.
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'gif-inspection-failed');
    return { publishAs: 'image', reason: 'unreadable' };
  }
}

/** True when any composited frame has a pixel that is not fully opaque. */
async function hasTransparency(inputPath: string): Promise<boolean> {
  const image = sharp(inputPath, { limitInputPixels: config.imageMaxInputPixels, animated: true, sequentialRead: true });
  const metadata = await image.metadata();
  if (!metadata.hasAlpha) return false;
  const { channels } = await image.stats();
  const alpha = channels[channels.length - 1];
  return alpha === undefined || alpha.min < 255;
}

/**
 * Encodes an opaque animated GIF as a silent H.264 MP4 that every fediverse
 * and Bluesky client plays: 4:2:0, sizes cropped to even numbers (at most one
 * pixel, as Mastodon does), each frame keeping the GIF's own delay. ffmpeg's
 * GIF reader treats delays under 20 ms as 100 ms, as browsers do. No metadata
 * is written. The result is the asset's canonical original.
 */
export async function convertGifToMp4(inputPath: string, outputPath: string): Promise<void> {
  const ffmpegBinary = getFfmpegPath();
  if (!ffmpegBinary) throw new Error('ffmpeg is required to convert GIFs to video');
  await rawExecFileAsync(ffmpegBinary, withLocalInputsOnly(gifToMp4Args(inputPath, outputPath)), boundedExecOptions(config.videoRenditionTimeoutMs));
}

export function gifToMp4Args(inputPath: string, outputPath: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'gif',
    '-i', inputPath,
    '-map', '0:v:0',
    '-an', '-sn', '-dn',
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', 'crop=floor(iw/2)*2:floor(ih/2)*2,format=yuv420p',
    '-fps_mode', 'passthrough',
    '-enc_time_base', 'demux',
    '-c:v', 'libx264',
    '-preset', config.videoPlaybackPreset,
    '-crf', String(config.gifVideoCrf),
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-f', 'mp4',
    outputPath
  ];
}

/** Longest silent video shown as a GIF: a longer one (a time lapse, a screen recording) needs its controls. */
const SILENT_LOOP_MAX_SECONDS = 60;

/**
 * A short video with no sound. Fediverse servers send the GIFs their users
 * post as plain video/mp4 with nothing that says so; Mastodon shows every
 * remote video without sound as a GIF, and so do we when it is short.
 */
export async function isSilentLoop(inputPath: string): Promise<boolean> {
  try {
    const { hasVideo, hasAudio, duration } = await probeMediaStreams(inputPath);
    return hasVideo && !hasAudio && duration !== undefined && duration > 0 && duration <= SILENT_LOOP_MAX_SECONDS;
  } catch {
    return false; // shown as a video, with its controls
  }
}
