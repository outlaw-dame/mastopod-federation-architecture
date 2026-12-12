import sharp from './safeSharp';
import crypto from 'node:crypto';
import { config } from '../config/config';
import { logger } from '../logger';
import { computeBlurhash } from './blurhash';

export interface ProcessedImage {
  buffer: Buffer;
  width?: number;
  height?: number;
  thumbnail?: Buffer;
  blurhash?: string;
  /** Frames kept in the re-encoded image (1 for a still image). */
  frames: number;
  /** The same still image as AVIF, for our own apps (absent for animations). */
  avif?: Buffer;
}

export interface ImageProcessingOptions {
  /** Also encode a still image as AVIF (local uploads; remote media keeps one format). */
  avif?: boolean;
}

export async function processImage(input: Buffer, options: ImageProcessingOptions = {}): Promise<ProcessedImage> {
  return processImageSource(input, options);
}

export async function processImageFile(inputPath: string, options: ImageProcessingOptions = {}): Promise<ProcessedImage> {
  return processImageSource(inputPath, options);
}

/**
 * Re-encodes an image to WebP without its metadata (EXIF, GPS, XMP, ICC
 * comments: sharp writes none unless asked). A still larger than
 * IMAGE_MAX_OUTPUT_PIXELS is scaled down; a flat one (screenshot, chart) is
 * also tried as lossless WebP and the smaller file kept. Animated GIF and WebP stay
 * animated, as animated WebP, with their frame timing and loop count (our own
 * users' opaque animated GIFs never get here: they become video, see
 * processing/gifVideo.ts). An
 * animation whose frames together exceed IMAGE_MAX_INPUT_PIXELS keeps only
 * its first frame rather than being refused.
 */
async function processImageSource(input: Buffer | string, options: ImageProcessingOptions): Promise<ProcessedImage> {
  const probe = await sharp(input, { limitInputPixels: config.imageMaxInputPixels }).metadata();
  const pages = probe.pages && probe.pages > 1 ? probe.pages : 1;
  const frameHeight = probe.pageHeight || probe.height || 0;
  const animationPixels = (probe.width || 0) * frameHeight * pages;
  const animated = pages > 1 && animationPixels <= config.imageMaxInputPixels;
  if (pages > 1 && !animated) {
    logger.warn({ pages, width: probe.width, frameHeight }, 'image-animation-over-pixel-limit-first-frame-kept');
  }

  const outputSize = animated ? undefined : cappedSize(probe.width, probe.height, probe.orientation);
  const base = animated
    ? sharp(input, { limitInputPixels: config.imageMaxInputPixels, animated: true, sequentialRead: true })
    : sharp(input, { limitInputPixels: config.imageMaxInputPixels, sequentialRead: true, pages: 1 }).rotate();
  const pipeline = outputSize ? base.resize({ ...outputSize, fit: 'inside', withoutEnlargement: true }) : base;
  const tryLossless = !animated && config.imageLosslessFlatEnabled && probe.format !== 'jpeg' && await isFlatImage(input);
  // The thumbnail is a still of the first frame.
  const still = sharp(input, { limitInputPixels: config.imageMaxInputPixels, sequentialRead: true, pages: 1 }).rotate();

  const wantAvif = Boolean(options.avif) && config.imageAvifEnabled && pages === 1;
  const [lossy, lossless, thumbnail, blurhash, avif] = await Promise.all([
    pipeline.clone().webp({ quality: 82, ...(animated ? { loop: probe.loop ?? 0, delay: probe.delay } : {}) }).toBuffer({ resolveWithObject: true }),
    tryLossless
      ? pipeline.clone().webp({ lossless: true, effort: 4 }).toBuffer({ resolveWithObject: true }).catch(() => undefined)
      : Promise.resolve(undefined),
    still.clone().resize({ width: 320, withoutEnlargement: true }).webp({ quality: 70 }).toBuffer(),
    computeBlurhash(input),
    // AVIF at 4:4:4 and a low effort: about 30% smaller than the WebP at the
    // same SSIM for ~1.6x its encode time (measured on a 12 MP photo). An
    // AVIF failure only drops the extra format, never the upload.
    wantAvif
      ? pipeline.clone().avif({ quality: config.imageAvifQuality, effort: config.imageAvifEffort, chromaSubsampling: '4:4:4' }).toBuffer()
          .catch((error: unknown) => {
            logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'image-avif-encode-failed');
            return undefined;
          })
      : Promise.resolve(undefined)
  ]);
  // A flat image (screenshot, chart) is often smaller lossless, and exact.
  const { data, info } = lossless && lossless.data.byteLength < lossy.data.byteLength ? lossless : lossy;

  return {
    buffer: data,
    width: info.width,
    // For an animation, sharp reports the height of all frames stacked.
    height: animated ? (info.pageHeight ?? Math.round(info.height / pages)) : info.height,
    thumbnail,
    blurhash,
    frames: animated ? pages : 1,
    // Kept only when it actually saves bytes over the WebP.
    ...(avif && avif.byteLength < data.byteLength ? { avif } : {})
  };
}

/**
 * The size to publish a still image at: scaled down, aspect kept, to at most
 * IMAGE_MAX_OUTPUT_PIXELS (0 turns the cap off). Undefined when it fits.
 * Width and height are as displayed, after the EXIF rotation.
 */
export function cappedSize(
  width: number | undefined,
  height: number | undefined,
  orientation?: number,
  maxPixels = config.imageMaxOutputPixels
): { width: number; height: number } | undefined {
  if (!width || !height || !maxPixels || width * height <= maxPixels) return undefined;
  const [shownWidth, shownHeight] = orientation && orientation >= 5 ? [height, width] : [width, height];
  const scale = Math.sqrt(maxPixels / (width * height));
  return {
    width: Math.max(1, Math.floor(shownWidth * scale)),
    height: Math.max(1, Math.floor(shownHeight * scale))
  };
}

/** Distinct colours at or below which an image counts as flat (screenshots, charts). */
const FLAT_IMAGE_MAX_COLOURS = 1024;

/**
 * True for screenshots, charts, diagrams and other flat-colour images, where
 * lossless WebP usually beats lossy. Counts distinct colours on a 256 px
 * nearest-neighbour sample (photos had 9,000-41,000; a UI screenshot 277).
 */
export async function isFlatImage(input: Buffer | string): Promise<boolean> {
  try {
    const { data } = await sharp(input, { limitInputPixels: config.imageMaxInputPixels, pages: 1 })
      .resize({ width: 256, height: 256, fit: 'inside', kernel: 'nearest', withoutEnlargement: true })
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    const colours = new Set<number>();
    for (let index = 0; index + 2 < data.length; index += 3) {
      colours.add((data[index]! << 16) | (data[index + 1]! << 8) | data[index + 2]!);
      if (colours.size > FLAT_IMAGE_MAX_COLOURS) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function sha256(input: Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}
