import sharp from './safeSharp';
import { config } from '../config/config';

/**
 * BlurHash (https://blurha.sh, the algorithm Mastodon, Pleroma/Akkoma and
 * Misskey use for attachment placeholders). A compact string of DCT
 * components that clients decode into a blurred placeholder while the media
 * loads. Implemented here from the published algorithm so the pipeline needs
 * no extra dependency; the output is the standard encoding and decodes with
 * any BlurHash decoder.
 */

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

/** Size of the image the hash is computed from; detail beyond this is lost anyway. */
const SAMPLE_SIZE = 32;

function encode83(value: number, length: number): string {
  let result = '';
  for (let i = 1; i <= length; i += 1) {
    const digit = Math.floor(value / 83 ** (length - i)) % 83;
    result += DIGITS[digit];
  }
  return result;
}

function sRgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToSRgb(value: number): number {
  const v = Math.max(0, Math.min(1, value));
  return v <= 0.0031308 ? Math.trunc(v * 12.92 * 255 + 0.5) : Math.trunc((1.055 * v ** (1 / 2.4) - 0.055) * 255 + 0.5);
}

function signPow(value: number, exponent: number): number {
  return Math.sign(value) * Math.abs(value) ** exponent;
}

/**
 * Encodes raw interleaved pixels (RGB or RGBA, `channels` per pixel).
 * Components are 1..9 on each axis.
 */
export function encodeBlurhash(
  pixels: Uint8Array | Buffer,
  width: number,
  height: number,
  channels: number,
  componentsX = 4,
  componentsY = 3
): string {
  if (componentsX < 1 || componentsX > 9 || componentsY < 1 || componentsY > 9) {
    throw new Error('BlurHash components must be between 1 and 9');
  }
  if (width < 1 || height < 1 || pixels.length < width * height * channels) {
    throw new Error('BlurHash pixel buffer does not match its dimensions');
  }

  // Linearise once; every component reads every pixel.
  const linear = new Float64Array(width * height * 3);
  for (let p = 0; p < width * height; p += 1) {
    linear[p * 3] = sRgbToLinear(pixels[p * channels]);
    linear[p * 3 + 1] = sRgbToLinear(pixels[p * channels + 1]);
    linear[p * 3 + 2] = sRgbToLinear(pixels[p * channels + 2]);
  }

  const factors: Array<[number, number, number]> = [];
  for (let j = 0; j < componentsY; j += 1) {
    for (let i = 0; i < componentsX; i += 1) {
      const normalisation = i === 0 && j === 0 ? 1 : 2;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = 0; y < height; y += 1) {
        const basisY = Math.cos((Math.PI * j * y) / height);
        for (let x = 0; x < width; x += 1) {
          const basis = Math.cos((Math.PI * i * x) / width) * basisY;
          const index = (y * width + x) * 3;
          r += basis * linear[index];
          g += basis * linear[index + 1];
          b += basis * linear[index + 2];
        }
      }
      const scale = normalisation / (width * height);
      factors.push([r * scale, g * scale, b * scale]);
    }
  }

  const [dc, ...ac] = factors;
  let hash = encode83(componentsX - 1 + (componentsY - 1) * 9, 1);

  let maximumValue = 1;
  if (ac.length > 0) {
    const actualMaximum = Math.max(...ac.flat().map(Math.abs));
    const quantisedMaximum = Math.floor(Math.max(0, Math.min(82, Math.floor(actualMaximum * 166 - 0.5))));
    maximumValue = (quantisedMaximum + 1) / 166;
    hash += encode83(quantisedMaximum, 1);
  } else {
    hash += encode83(0, 1);
  }

  hash += encode83((linearToSRgb(dc[0]) << 16) + (linearToSRgb(dc[1]) << 8) + linearToSRgb(dc[2]), 4);

  const quantise = (value: number) => Math.floor(Math.max(0, Math.min(18, Math.floor(signPow(value / maximumValue, 0.5) * 9 + 9.5))));
  for (const [r, g, b] of ac) {
    hash += encode83(quantise(r) * 19 * 19 + quantise(g) * 19 + quantise(b), 2);
  }
  return hash;
}

/**
 * BlurHash of an image file or buffer (first frame of an animation), with
 * 4 components along the longer side and 3 along the shorter, as Mastodon's
 * clients expect. Returns undefined when the image cannot be decoded: a
 * placeholder is never a reason to fail the upload.
 */
export async function computeBlurhash(input: Buffer | string): Promise<string | undefined> {
  try {
    const { data, info } = await sharp(input, { limitInputPixels: config.imageMaxInputPixels, pages: 1 })
      .rotate()
      .resize(SAMPLE_SIZE, SAMPLE_SIZE, { fit: 'inside' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const landscape = info.width >= info.height;
    return encodeBlurhash(data, info.width, info.height, info.channels, landscape ? 4 : 3, landscape ? 3 : 4);
  } catch {
    return undefined;
  }
}
