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
 * comments: sharp writes none unless asked). Animated GIF and WebP stay
 * animated, as animated WebP, with their frame timing and loop count. An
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

  const pipeline = animated
    ? sharp(input, { limitInputPixels: config.imageMaxInputPixels, animated: true, sequentialRead: true })
    : sharp(input, { limitInputPixels: config.imageMaxInputPixels, sequentialRead: true, pages: 1 }).rotate();
  // The thumbnail is a still of the first frame.
  const still = sharp(input, { limitInputPixels: config.imageMaxInputPixels, sequentialRead: true, pages: 1 }).rotate();

  const wantAvif = Boolean(options.avif) && config.imageAvifEnabled && pages === 1;
  const [{ data, info }, thumbnail, blurhash, avif] = await Promise.all([
    pipeline.clone().webp({ quality: 82, ...(animated ? { loop: probe.loop ?? 0, delay: probe.delay } : {}) }).toBuffer({ resolveWithObject: true }),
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

export function sha256(input: Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}
