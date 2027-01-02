/**
 * Compression: one encode per video size packaged for HLS and DASH by
 * copying, the AV1 step finding an ffmpeg that has SVT-AV1, the published
 * image size cap, lossless WebP for flat images, deflated asset records in
 * Redis, and compressed media events.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';

const run = promisify(execFile);
const FFMPEG = ffmpegPath as unknown as string;
const PREFIX = `test-compression-${process.pid}`;

let tmpDir = '';
let redisUp = false;

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-compression-'));
  redisUp = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 6379 }, () => { socket.end(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
  Object.assign(process.env, {
    REDIS_URL: 'redis://127.0.0.1:6379/13',
    ASSET_STORE_BACKEND: 'redis',
    ASSET_STORE_REDIS_PREFIX: PREFIX,
    MEDIA_DATA_DIR: tmpDir
  });
  process.env.FFPROBE_PATH ||= (await import('ffprobe-static')).default.path;
});

after(async () => {
  if (redisUp) {
    const { redis } = await import('../src/queue/redisClient.ts');
    if (redis.isOpen) {
      const keys = await redis.keys(`${PREFIX}:*`);
      if (keys.length > 0) await redis.del(keys);
      await redis.quit();
    }
  }
  await rm(tmpDir, { recursive: true, force: true });
});

async function keyframeTimes(file: string): Promise<number[]> {
  const { stdout } = await run(process.env.FFPROBE_PATH!, [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', file
  ]);
  return stdout.split('\n').filter((line) => /,K/.test(line)).map((line) => Number(line.split(',')[0]));
}

test('HLS and DASH share one set of copied segments, cut from keyframe-aligned playback MP4s', { timeout: 240_000 }, async () => {
  const { renderVideoRenditions } = await import('../src/processing/video.ts');
  const dir = path.join(tmpDir, 'video');
  await mkdir(dir);
  const input = path.join(dir, 'in.mp4');
  await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine',
    '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '300', '-c:a', 'aac', '-shortest', input]);
  const out = path.join(dir, 'out');
  await mkdir(out);
  const result = await renderVideoRenditions(input, out, 'video/mp4');

  // Another server's video: its poster and length, and nothing is encoded.
  const copyOut = path.join(dir, 'copy');
  await mkdir(copyOut);
  const copy = await renderVideoRenditions(input, copyOut, 'video/mp4', { playback: false });
  assert.deepEqual([copy.width, copy.height, Boolean(copy.previewPath), copy.playbackVariants, copy.streamingManifests], [1280, 720, true, undefined, undefined]);
  assert.deepEqual((await readdir(copyOut)).filter((name) => !name.startsWith('video-p') && !name.startsWith('video-t')), []);

  const playback = result.playbackVariants ?? [];
  assert.equal(playback.length, 2);
  for (const variant of playback) {
    const times = await keyframeTimes(variant.filePath);
    for (const boundary of [0, 4, 8]) {
      assert.ok(times.some((time) => Math.abs(time - boundary) < 0.05), `${variant.label}: keyframe at ${boundary}s (${times.join(', ')})`);
    }
  }

  const hls = result.streamingManifests?.find((manifest) => manifest.protocol === 'hls');
  const dash = result.streamingManifests?.find((manifest) => manifest.protocol === 'dash');
  assert.ok(hls && dash);
  assert.equal(hls.storageProtocol, 'dash', 'HLS is stored beside the segments it shares with DASH');
  assert.deepEqual(hls.artifactFiles, [], 'nothing uploaded twice');
  assert.deepEqual(hls.variants.map((variant) => `${variant.width}x${variant.height}`), ['480x270', '720x406']);

  const files = (await readdir(path.join(out, 'dash'))).sort();
  assert.ok(files.includes('stream.mpd') && files.includes('master.m3u8'));
  assert.ok(!files.some((name) => name.endsWith('.ts')), 'CMAF only, no MPEG-TS copy');
  const uploaded = dash.artifactFiles.map((artifact) => artifact.relativePath).sort();
  assert.deepEqual(uploaded, files, 'every file of both protocols goes up once, with DASH');
  for (const variant of hls.variants) {
    const playlist = await readFile(variant.filePath, 'utf8');
    assert.match(playlist, /#EXT-X-MAP:URI="init-\d\.m4s"/);
    const lengths = playlist.match(/#EXTINF:([\d.]+)/g)!.map((line) => Number(line.slice(8)));
    assert.ok(lengths.slice(0, -1).every((length) => Math.abs(length - 4) < 0.05), `${variant.label}: ${lengths.join(', ')}`);
    for (const segment of playlist.split('\n').filter((line) => line.endsWith('.m4s'))) {
      assert.ok(files.includes(segment), `${segment} is in the shared folder`);
    }
  }
  const mpd = await readFile(dash.filePath, 'utf8');
  assert.equal((mpd.match(/<Representation /g) ?? []).length, 3, 'both sizes and the audio in DASH');
  assert.equal((mpd.match(/<AdaptationSet [^>]*contentType="video"/g) ?? []).length, 1, 'one switchable video set');
  assert.match(mpd, /segmentAlignment="true"/);
  assert.doesNotMatch(await readFile(path.join(out, 'dash', 'master.m3u8'), 'utf8'), /\.\.\//);
});

test('a phone video stored rotated keeps its portrait shape in every rendition and stream', { timeout: 240_000 }, async () => {
  const { renderVideoRenditions } = await import('../src/processing/video.ts');
  const dir = path.join(tmpDir, 'rotated');
  await mkdir(dir);
  const flat = path.join(dir, 'flat.mp4');
  const input = path.join(dir, 'rotated.mp4');
  await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine',
    '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', flat]);
  // Coded 1280x720, shown 720x1280: the rotation matrix phones write.
  await run(FFMPEG, ['-loglevel', 'error', '-y', '-display_rotation', '90', '-i', flat, '-c', 'copy', input]);
  const out = path.join(dir, 'out');
  await mkdir(out);
  const result = await renderVideoRenditions(input, out, 'video/mp4');
  const variants = result.playbackVariants ?? [];
  assert.ok(variants.length > 0);
  for (const variant of variants) {
    const { stdout } = await run(process.env.FFPROBE_PATH!, ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,sample_aspect_ratio', '-of', 'json', variant.filePath]);
    const stream = JSON.parse(stdout).streams[0] as { width: number; height: number; sample_aspect_ratio?: string };
    const [num, den] = (stream.sample_aspect_ratio && stream.sample_aspect_ratio !== '0:1' ? stream.sample_aspect_ratio : '1:1').split(':').map(Number);
    const shown = (stream.width * num!) / (stream.height * den!);
    assert.ok(Math.abs(shown - 720 / 1280) < 0.01, `${variant.label}: ${stream.width}x${stream.height} sar ${stream.sample_aspect_ratio} shows ${shown}`);
  }
  assert.ok(result.streamingManifests?.some((manifest) => manifest.protocol === 'dash'), 'packaged');
});

test('streaming files are stored under the shared folder and classed by kind', async () => {
  const { mediaObjectLayout } = await import('../src/storage/mediaObjectLayout.ts');
  const { objectClassForKey } = await import('../src/storage/assetQuarantine.ts');
  const sha = 'a'.repeat(64);
  assert.equal(mediaObjectLayout(sha, 'public').streamingBase('dash'), `${sha}/dash`);
  assert.equal(objectClassForKey(`${sha}/dash/master.m3u8`), 'streaming-manifest');
  assert.equal(objectClassForKey(`${sha}/dash/media_0.m3u8`), 'streaming-manifest');
  assert.equal(objectClassForKey(`${sha}/dash/stream.mpd`), 'streaming-manifest');
  assert.equal(objectClassForKey(`${sha}/dash/chunk-0-00001.m4s`), 'streaming-segment');
});

test('the AV1 step uses an ffmpeg that has SVT-AV1 when the configured one does not', async () => {
  const { ffmpegEncoders, ffmpegWithEncoders } = await import('../src/processing/encoders.ts');
  assert.equal(await ffmpegWithEncoders(['libx264'], 'test', [FFMPEG]), FFMPEG);
  assert.equal(await ffmpegWithEncoders(['no-such-encoder'], 'test', [FFMPEG, '/nonexistent/ffmpeg']), undefined);
  const system = '/usr/bin/ffmpeg';
  const hasSystem = await access(system).then(() => true, () => false);
  const systemEncoders = hasSystem ? await ffmpegEncoders(system) : new Set<string>();
  const expected = systemEncoders.has('libsvtav1') && systemEncoders.has('libopus') ? system : undefined;
  assert.equal(await ffmpegWithEncoders(['libsvtav1', 'libopus'], 'test', [FFMPEG, '/nonexistent/ffmpeg', system]), expected);
});

test('published stills are capped in pixels, aspect and EXIF rotation kept', async () => {
  const { cappedSize } = await import('../src/processing/image.ts');
  assert.equal(cappedSize(4000, 3000, undefined, 16_777_216), undefined, '12 MP passes');
  assert.deepEqual(cappedSize(8000, 6000, undefined, 16_777_216), { width: 4729, height: 3547 });
  assert.deepEqual(cappedSize(8000, 6000, 6, 16_777_216), { width: 3547, height: 4729 }, 'rotated: shown portrait');
  assert.equal(cappedSize(8000, 6000, undefined, 0), undefined, '0 turns the cap off');
  for (const size of [cappedSize(8000, 6000, undefined, 8_294_400)!, cappedSize(12345, 789, undefined, 8_294_400)!]) {
    assert.ok(size.width * size.height <= 8_294_400);
  }

  const { config } = await import('../src/config/config.ts');
  const { processImage } = await import('../src/processing/image.ts');
  const sharp = (await import('../src/processing/safeSharp.ts')).default;
  const previous = config.imageMaxOutputPixels;
  config.imageMaxOutputPixels = 1_000_000;
  try {
    const noise = randomBytes(2400 * 1600 * 3);
    const big = await sharp(noise, { raw: { width: 2400, height: 1600, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
    const result = await processImage(big, { avif: true });
    assert.ok(result.width! * result.height! <= 1_000_000, `${result.width}x${result.height}`);
    assert.equal(Math.round((result.width! / result.height!) * 100), 150);
  } finally {
    config.imageMaxOutputPixels = previous;
  }
});

test('flat images (screenshots, charts) publish lossless when that is smaller; photos stay lossy', async () => {
  const { processImage, isFlatImage } = await import('../src/processing/image.ts');
  const sharp = (await import('../src/processing/safeSharp.ts')).default;
  // A chart-like image: flat background, a title bar and bars in a few colours.
  const block = (width: number, height: number, rgb: [number, number, number]) =>
    sharp({ create: { width, height, channels: 3, background: { r: rgb[0], g: rgb[1], b: rgb[2] } } }).png().toBuffer();
  const chart = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#ffffff' } })
    .composite([
      { input: await block(1200, 60, [17, 24, 39]), left: 0, top: 0 },
      { input: await block(200, 600, [59, 130, 246]), left: 100, top: 100 },
      { input: await block(200, 400, [239, 68, 68]), left: 400, top: 300 },
      { input: await block(200, 500, [16, 185, 129]), left: 700, top: 200 }
    ])
    .png()
    .toBuffer();
  assert.equal(await isFlatImage(chart), true);
  const result = await processImage(chart);
  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.format, 'webp');
  const lossy = await sharp(chart).webp({ quality: 82 }).toBuffer();
  assert.ok(result.buffer.byteLength < lossy.byteLength, `${result.buffer.byteLength} < ${lossy.byteLength}`);
  // Lossless: decoding gives back the exact pixels.
  const [a, b] = await Promise.all([sharp(chart).removeAlpha().raw().toBuffer(), sharp(result.buffer).removeAlpha().raw().toBuffer()]);
  assert.ok(a.equals(b), 'pixel-exact');

  const noise = randomBytes(512 * 512 * 3);
  const photo = await sharp(noise, { raw: { width: 512, height: 512, channels: 3 } }).png().toBuffer();
  assert.equal(await isFlatImage(photo), false);
  const gray = await sharp(chart).grayscale().png().toBuffer();
  assert.equal(await isFlatImage(gray), true, 'one-channel images are read too');
});

test('asset records are stored deflated, read back exactly, and JSON records from before still load', async () => {
  const { encodeAssetRecord, decodeAssetRecord } = await import('../src/storage/assetRecordCodec.ts');
  const asset = {
    assetId: 'b'.repeat(64), ownerId: 'https://pod.example/alice', ownerIds: ['https://pod.example/alice'], sha256: 'b'.repeat(64),
    mimeType: 'image/webp', size: 123456, width: 1440, height: 1080, visibility: 'public' as const,
    canonicalUrl: `https://media.example/${'b'.repeat(64)}.webp`,
    variants: {
      original: `https://media.example/${'b'.repeat(64)}.webp`,
      preview: `https://media.example/${'b'.repeat(64)}-preview.webp`,
      thumbnail: `https://media.example/${'b'.repeat(64)}-thumb.webp`,
      alternates: [{ url: `https://media.example/${'b'.repeat(64)}-avif.avif`, mimeType: 'image/avif', width: 1440, height: 1080 }]
    },
    alt: 'A cat asleep on a keyboard ✨', blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj', isSensitive: false,
    createdAt: '2026-12-05T08:00:00.000Z', firstSeenAt: '2026-12-05T08:00:00.000Z', lastSeenAt: '2026-12-05T08:00:00.000Z', ingestCount: 1
  };
  const packed = encodeAssetRecord(asset, true);
  const json = encodeAssetRecord(asset, false);
  assert.deepEqual([packed[0], packed[1], packed[2]], [0x00, 0x5a, 1]);
  assert.ok(packed.byteLength < json.byteLength * 0.5, `${packed.byteLength} vs ${json.byteLength}`);
  assert.deepEqual(decodeAssetRecord(packed), asset);
  assert.deepEqual(decodeAssetRecord(json), asset);
  assert.deepEqual(decodeAssetRecord(json.toString('utf8')), asset);
  assert.throws(() => decodeAssetRecord(Buffer.from([0x00, 0x5a, 9, 1, 2, 3])), /unknown dictionary version 9/);

  if (!redisUp) return;
  const { saveAsset, loadAsset, loadAllAssets, replaceAsset } = await import('../src/storage/assetStore.ts');
  const { redis } = await import('../src/queue/redisClient.ts');
  await saveAsset(asset);
  const { commandOptions } = await import('redis');
  const stored = await redis.get(commandOptions({ returnBuffers: true }), `${PREFIX}:${asset.assetId}`);
  assert.equal(stored?.[0], 0x00, 'stored deflated');
  assert.deepEqual(await loadAsset(asset.assetId), asset);

  // A second ingest merges into the deflated record.
  const merged = await saveAsset({ ...asset, ingestCount: 1, ownerId: 'https://pod.example/bob', ownerIds: ['https://pod.example/bob'] });
  assert.deepEqual((await loadAsset(asset.assetId))?.ownerIds?.sort(), merged.ownerIds?.sort());

  // A record written as JSON (compression off, or before this change) still loads and merges.
  const legacy = { ...asset, assetId: 'c'.repeat(64), sha256: 'c'.repeat(64) };
  await redis.set(`${PREFIX}:${legacy.assetId}`, JSON.stringify(legacy));
  await redis.sAdd(`${PREFIX}:ids`, legacy.assetId);
  assert.deepEqual(await loadAsset(legacy.assetId), legacy);
  const all = await loadAllAssets();
  assert.deepEqual(all.map((item) => item.assetId).sort(), [asset.assetId, legacy.assetId].sort());
  await replaceAsset({ ...legacy, alt: 'rewritten' });
  assert.equal((await loadAsset(legacy.assetId))?.alt, 'rewritten');
});

test('media events are zstd by default where Node can do it, gzip otherwise', async () => {
  const { resolveMediaEventCompression } = await import('../src/events/redpandaProducer.ts');
  const kafkaJs = (await import('kafkajs')).default;
  assert.deepEqual(resolveMediaEventCompression('gzip'), { name: 'gzip', type: kafkaJs.CompressionTypes.GZIP });
  assert.deepEqual(resolveMediaEventCompression('none'), { name: 'none' });
  const { config } = await import('../src/config/config.ts');
  assert.equal(config.redpanda.compression, process.env.REDPANDA_COMPRESSION ? config.redpanda.compression : 'zstd');
  const zstd = resolveMediaEventCompression('zstd');
  const zlib = await import('node:zlib') as unknown as { zstdCompressSync?: unknown };
  if (typeof zlib.zstdCompressSync === 'function') {
    assert.equal(zstd.type, kafkaJs.CompressionTypes.ZSTD);
    const codec = kafkaJs.CompressionCodecs[kafkaJs.CompressionTypes.ZSTD]!();
    const body = Buffer.from(JSON.stringify({ hello: 'world'.repeat(50) }));
    assert.ok((await codec.decompress(await codec.compress({ buffer: body } as never))).equals(body));
  } else {
    assert.equal(zstd.type, kafkaJs.CompressionTypes.GZIP);
  }
});
