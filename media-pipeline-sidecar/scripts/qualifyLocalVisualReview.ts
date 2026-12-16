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
  // Reference generated from the same raw RGB buffers with ThreatExchange
  // 744244bd4ed2dcf64861fa7dee833e947abc2591, fillFloatLumaFromRGB
  // (row stride 672, column stride 3), pdqHash256FromFloatLuma and format().
  function checkReference(signal: typeof image[number], hash: string) {
    assert.equal(signal.source, 'local-pdq-candidate-v1');
    assert.deepEqual(signal.raw, { format: 'pdq-resized-224-candidate-v2', frames: [{ at: 0, hash, quality: 100 }] });
  }
  checkReference(image[1], '18014d5dfabb0d7ffabb0aa85811cfff5aaa8fff5aaaf000a555f000a555f008');
  const references = [
    'bfefbde075c5fcf6ffff4df04100eea554e540a1fcc9086075411044fcaa80a0',
    '1e91de867451d6842339f054c3b999cec719edce76f5d912db20d036cb21d836',
  ];
  for (const [index, expected] of references.entries()) {
    for (let y = 0; y < 224; y++) for (let x = 0; x < 224; x++) {
      rgb.set(index === 0 ? [x*y+x, y*y+13*x, 3*y*x+27] : [x*x+3*y, y*11+x, 7*x+y*y], (y*224+x)*3);
    }
    const input = await sharp(rgb, { raw: { width: 224, height: 224, channels: 3 } }).png().toBuffer();
    checkReference((await reviewPublicImage(input, 'public'))[1], expected);
  }
  console.log('NATIVE_PDQ_RGB_VECTORS=3');
  // Warm bounded CPU baseline: no private data, no production capacity claim.
  const durations: number[] = [];
  const rssStart = process.memoryUsage().rss;
  let rssPeak = rssStart;
  const cpuStart = process.cpuUsage();
  const benchmarkStart = performance.now();
  for (let i = 0; i < 24; i++) {
    const started = performance.now();
    const result = await reviewPublicImage(png, 'public');
    assert.equal(result.length, 2);
    assert.ok(!result[0].labels.includes('review-unavailable'));
    durations.push(performance.now() - started);
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  }
  const elapsed = performance.now() - benchmarkStart;
  const cpu = process.cpuUsage(cpuStart);
  durations.sort((a, b) => a - b);
  const percentile = (q: number) => durations[Math.ceil(durations.length * q) - 1];
  const burst = await Promise.all(Array.from({ length: 4 }, () => reviewPublicImage(png, 'public')));
  assert.equal(burst.filter(result => result.length === 2).length, 1);
  assert.equal(burst.filter(result => result[0]?.labels.includes('review-unavailable') &&
    (result[0].raw as { reason?: string }).reason === 'busy').length, 3);
  const recovered = await reviewPublicImage(png, 'public');
  assert.equal(recovered.length, 2);
  console.log('VISUAL_WARM_LOAD_PROOF=' + JSON.stringify({
    samples: durations.length, p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: durations.at(-1),
    elapsedMs: elapsed, imagesPerSecond: durations.length * 1000 / elapsed,
    cpuMicros: cpu.user + cpu.system, rssStart, rssPeak, rssEnd: process.memoryUsage().rss,
    burstAdmitted: 1, burstBusy: 3, recovered: true, scope: 'single synthetic RGB image, warmed model, one process'
  }));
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
