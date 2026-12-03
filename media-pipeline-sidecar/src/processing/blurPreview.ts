import sharp from './safeSharp';
import { config } from '../config/config';

export async function generateBlurPreview(input: Buffer): Promise<Buffer> {
  return sharp(input, { limitInputPixels: config.imageMaxInputPixels })
    .resize(32, 32, { fit: 'inside' })
    .blur(10)
    .webp({ quality: 40 })
    .toBuffer();
}
