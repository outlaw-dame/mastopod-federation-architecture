/**
 * Royalty-free formats for our own apps beside the ones federation reads:
 * AVIF beside WebP, AV1/Opus WebM beside H.264/AAC MP4, Opus beside MP3.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import sharp from '../src/processing/safeSharp.ts';
import { processImage } from '../src/processing/image.ts';
import { encodeOpusAlternate, probeMediaStreams } from '../src/processing/audio.ts';
import { ffmpegEncoders } from '../src/processing/encoders.ts';
import { mediaObjectLayout } from '../src/storage/mediaObjectLayout.ts';
import { mergeCanonicalAsset } from '../src/storage/assetStore.ts';
import { projectToActivityPubMedia, selectPreferredDelivery } from '../src/projection/activitypubMedia.ts';
import { parseMediaAlternates } from '../src/utils/playbackVariants.ts';
import type { CanonicalAsset } from '../src/contracts/CanonicalAsset.ts';

const run = promisify(execFile);
const FFMPEG = ffmpegStatic as unknown as string;

async function photo(): Promise<Buffer> {
  // Noise with edges, so the encoders have something to compress.
  const width = 640;
  const height = 480;
  const pixels = Buffer.alloc(width * height * 3);
  let seed = 7;
  for (let i = 0; i < pixels.length; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const x = Math.floor(i / 3) % width;
    pixels[i] = (x < width / 2 ? 60 : 190) + (seed % 40);
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

test('a still image also gets an AVIF, smaller than the WebP, without metadata; only when asked', async () => {
  const jpeg = await sharp(await photo()).withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } }).toBuffer();
  const plain = await processImage(jpeg);
  assert.equal(plain.avif, undefined, 'remote media keeps one format');

  const processed = await processImage(jpeg, { avif: true });
  assert.ok(processed.avif, 'AVIF made');
  const meta = await sharp(processed.avif!).metadata();
  assert.equal(meta.format, 'heif');
  assert.equal(meta.compression, 'av1');
  assert.deepEqual([meta.width, meta.height], [processed.width, processed.height]);
  assert.equal(meta.exif, undefined, 'no EXIF or GPS');
  assert.ok(processed.avif!.byteLength < processed.buffer.byteLength, `${processed.avif!.byteLength} < ${processed.buffer.byteLength}`);
});

test('an animation stays one animated WebP (no AVIF)', async () => {
  const frames = await Promise.all(['#f00', '#0f0'].map((background) =>
    sharp({ create: { width: 20, height: 20, channels: 3, background } }).png().toBuffer()));
  const gif = await sharp(frames, { join: { animated: true } }).gif().toBuffer();
  const processed = await processImage(gif, { avif: true });
  assert.equal(processed.frames, 2);
  assert.equal(processed.avif, undefined);
});

test('audio we re-encode also gets Opus in Ogg, without tags', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'opus-'));
  try {
    const wav = path.join(dir, 'in.wav');
    await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-metadata', 'artist=Someone', wav]);
    const opus = await encodeOpusAlternate(wav, dir);
    assert.ok(opus, 'made with ffmpeg-static, which has libopus');
    const streams = await probeMediaStreams(opus!);
    assert.deepEqual([streams.hasVideo, streams.hasAudio, streams.audioCodec], [false, true, 'opus']);
    const { stdout } = await run(FFMPEG.replace(/ffmpeg$/, 'ffmpeg'), ['-hide_banner', '-i', opus!, '-f', 'ffmetadata', '-'], { encoding: 'utf8' }).catch((error) => error);
    assert.doesNotMatch(String(stdout), /Someone/);
    assert.ok((await stat(opus!)).size < (await stat(wav)).size / 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('video gets an AV1/Opus WebM for our own apps, and federation still gets the H.264 MP4', { timeout: 300_000 }, async (t) => {
  // ffmpeg-static has no SVT-AV1; CI points TEST_FFMPEG_SVTAV1 at a build that does.
  const svt = process.env.TEST_FFMPEG_SVTAV1;
  const encoders = svt ? await ffmpegEncoders(svt) : new Set<string>();
  if (!encoders.has('libsvtav1')) {
    assert.notEqual(process.env.MEDIA_TEST_REQUIRE_AV1, 'true', 'CI requires an ffmpeg with SVT-AV1');
    t.skip('no ffmpeg with SVT-AV1 here');
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'av1-'));
  const previous = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = svt;
  process.env.FFPROBE_PATH ||= (await import('ffprobe-static')).default.path;
  try {
    const { renderVideoRenditions } = await import('../src/processing/video.ts');
    const input = path.join(dir, 'in.mp4');
    await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine',
      '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', '-metadata', 'title=secret', input]);
    const out = path.join(dir, 'out');
    await mkdir(out);
    const remote = await renderVideoRenditions(input, out, 'video/mp4');
    assert.ok(!(remote.playbackVariants ?? []).some((variant) => variant.mimeType.startsWith('video/webm')), 'only when asked');

    const out2 = path.join(dir, 'out2');
    await mkdir(out2);
    const result = await renderVideoRenditions(input, out2, 'video/mp4', { av1: true });
    const playback = result.playbackVariants ?? [];
    assert.deepEqual(playback.map((variant) => variant.mimeType.split(';')[0]), ['video/mp4', 'video/mp4', 'video/webm'], 'AV1 last');
    const av1 = playback.at(-1)!;
    assert.match(av1.mimeType, /^video\/webm; codecs="av01\.0\.\d\dM\.08, opus"$/);
    assert.equal(av1.width, 720);
    const streams = await probeMediaStreams(av1.filePath);
    assert.deepEqual([streams.hasVideo, streams.hasAudio], [true, true]);
    const { stdout } = await run(process.env.FFPROBE_PATH!, ['-v', 'error', '-show_entries', 'stream=codec_name:format_tags', '-of', 'json', av1.filePath]);
    assert.deepEqual(JSON.parse(stdout).streams.map((stream: { codec_name: string }) => stream.codec_name), ['av1', 'opus']);
    assert.doesNotMatch(stdout, /secret/);
    const h264 = playback.find((variant) => variant.width === 720)!;
    assert.ok((await readFile(av1.filePath)).byteLength < (await readFile(h264.filePath)).byteLength, 'smaller than the H.264 at the same size');
    const hls = result.streamingManifests?.find((manifest) => manifest.protocol === 'hls');
    assert.equal(hls?.variants.length, 2, 'the streaming ladder stays H.264');
  } finally {
    if (previous === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

const video = (playback: Array<{ label: string; mimeType: string }>): CanonicalAsset => ({
  assetId: 'a', ownerId: 'o', sha256: 'a', mimeType: 'video/mp4', size: 1, canonicalUrl: 'https://cdn.example/a.mp4', createdAt: '',
  variants: { original: 'https://cdn.example/a.mp4', playback: playback.map((variant) => ({ ...variant, url: `https://cdn.example/a-${variant.label}` })) }
}) as CanonicalAsset;

test('federation is offered H.264 MP4 even when an AV1 WebM is listed first', () => {
  const asset = video([{ label: 'av1-720w', mimeType: 'video/webm; codecs="av01.0.04M.08, opus"' }, { label: 'mp4-480w', mimeType: 'video/mp4' }]);
  assert.equal(selectPreferredDelivery(asset, 'activitypub').url, 'https://cdn.example/a-mp4-480w');
  const onlyAv1 = video([{ label: 'av1-720w', mimeType: 'video/webm' }]);
  assert.equal(selectPreferredDelivery(onlyAv1, 'activitypub').url, 'https://cdn.example/a.mp4', 'falls back to the original');
  assert.equal(projectToActivityPubMedia(asset).playback?.length, 2, 'our apps still see every rendition');
});

test('alternates: stored keys, merging and parsing', () => {
  const layout = mediaObjectLayout('abc', 'public');
  assert.equal(layout.alternate('avif', 'avif'), 'abc-avif.avif');
  assert.equal(layout.playback('av1-720w', 'webm'), 'abc-av1-720w.webm');
  assert.equal(layout.playback('mp4-480w'), 'abc-mp4-480w.mp4');
  assert.throws(() => layout.alternate('../x', 'avif'));

  assert.deepEqual(parseMediaAlternates(JSON.stringify([
    { url: 'https://cdn.example/a-avif.avif', mimeType: 'image/avif', width: 10, height: 5 },
    { url: 'https://cdn.example/x', mimeType: 'text/html' },
    { url: 3, mimeType: 'image/avif' }
  ])), [{ url: 'https://cdn.example/a-avif.avif', mimeType: 'image/avif', width: 10, height: 5 }]);
  assert.equal(parseMediaAlternates(''), undefined);

  const base = { assetId: 'a', ownerId: 'o', sha256: 'a', mimeType: 'image/webp', size: 1, canonicalUrl: 'u', createdAt: '' };
  const merged = mergeCanonicalAsset(
    { ...base, variants: { original: 'u' } } as CanonicalAsset,
    { ...base, ownerId: 'p', variants: { original: 'u', alternates: [{ url: 'v', mimeType: 'image/avif' }] } } as CanonicalAsset
  );
  assert.deepEqual(merged.variants.alternates, [{ url: 'v', mimeType: 'image/avif' }], 'a later upload adds the format');
});
