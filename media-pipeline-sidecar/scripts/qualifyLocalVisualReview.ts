import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import sharp from '../src/processing/safeSharp';
import { reviewPublicImage, reviewPublicVideo, VISUAL_MODEL } from '../src/processing/localVisualReview';
import { getFfmpegPath } from '../src/utils/videoTooling';

const dir = await mkdtemp(join(tmpdir(), 'local-visual-proof-'));
try {
  assert.ok(process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH, 'Pinned model file required');
  const rgb = Buffer.alloc(224 * 224 * 3);
  for (let y = 0; y < 224; y++) for (let x = 0; x < 224; x++) {
    const offset = (y * 224 + x) * 3;
    rgb[offset] = (x * 7 + y * 3) % 256;
    rgb[offset + 1] = (y * 11) % 256;
    rgb[offset + 2] = (x * 5) % 256;
  }
  const png = await sharp(rgb, { raw: { width: 224, height: 224, channels: 3 } }).png().toBuffer();
  const start = performance.now();
  const image = await reviewPublicImage(png, 'public');
  assert.equal(image.length, 2, JSON.stringify(image));
  assert.equal(image[0].source, 'local-visual-review-v1');
  assert.ok(!image[0].labels.includes('review-unavailable'));
  assert.equal(image[1].source, 'local-pdq-candidate-v1');
  const imageMs = performance.now() - start;
  const ffmpeg = process.env.FFMPEG_PATH || getFfmpegPath();
  assert.ok(ffmpeg);
  const videoPath = join(dir, 'fixture.mp4');
  await promisify(execFile)(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=12',
    '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', videoPath], { timeout: 15000 });
  const videoStart = performance.now();
  const video = await reviewPublicVideo(videoPath, 'public');
  assert.equal(video.length, 2, JSON.stringify(video));
  assert.ok(!video[0].labels.includes('review-unavailable'));
  assert.equal((video[0].raw as { sampled: number }).sampled, 3);
  console.log('VISUAL_PROOF=' + JSON.stringify({ model: VISUAL_MODEL, imageMs, videoMs: performance.now() - videoStart, rssBytes: process.memoryUsage().rss, image, video }));
} finally { await rm(dir, { recursive: true, force: true }); }
