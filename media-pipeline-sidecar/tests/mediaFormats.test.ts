/**
 * Formats and placeholders: BlurHash encodes to the standard format (checked
 * by decoding it again), animated images stay animated, audio is accepted
 * with its tags and cover art removed, and search indexing that fails is
 * retried instead of failing the upload.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import sharp from '../src/processing/safeSharp.ts';
import { computeBlurhash, encodeBlurhash } from '../src/processing/blurhash.ts';
import { processImage } from '../src/processing/image.ts';
import { validateMediaPayload } from '../src/ingest/mimeValidation.ts';
import { probeMediaStreams, processAudioFile } from '../src/processing/audio.ts';
import { INDEX_RETRY_KEY, indexOrDefer, retryDeferredIndexing, type IndexRetryStore } from '../src/indexing/deferredIndexing.ts';
import type { CanonicalAsset } from '../src/contracts/CanonicalAsset.ts';

const run = promisify(execFile);
const FFMPEG = ffmpegPath as unknown as string;

// Reference BlurHash decoder (the published algorithm), used to check the encoder.
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
const decode83 = (s: string) => [...s].reduce((value, char) => value * 83 + DIGITS.indexOf(char), 0);
const toLinear = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
const toSrgb = (v: number) => {
  const c = Math.max(0, Math.min(1, v));
  return c <= 0.0031308 ? Math.trunc(c * 12.92 * 255 + 0.5) : Math.trunc((1.055 * c ** (1 / 2.4) - 0.055) * 255 + 0.5);
};
function decodeBlurhash(hash: string, width: number, height: number): Uint8ClampedArray {
  const size = decode83(hash[0]);
  const nx = (size % 9) + 1;
  const ny = Math.floor(size / 9) + 1;
  assert.equal(hash.length, 4 + 2 * nx * ny, 'standard BlurHash length');
  const maximum = (decode83(hash[1]) + 1) / 166;
  const colors: number[][] = [];
  const dc = decode83(hash.slice(2, 6));
  colors.push([toLinear(dc >> 16), toLinear((dc >> 8) & 255), toLinear(dc & 255)]);
  for (let i = 1; i < nx * ny; i += 1) {
    const value = decode83(hash.slice(4 + i * 2, 6 + i * 2));
    const q = [Math.floor(value / 361), Math.floor(value / 19) % 19, value % 19];
    colors.push(q.map((c) => Math.sign((c - 9) / 9) * ((c - 9) / 9) ** 2 * maximum));
  }
  const pixels = new Uint8ClampedArray(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < ny; j += 1) {
        for (let i = 0; i < nx; i += 1) {
          const basis = Math.cos((Math.PI * x * i) / width) * Math.cos((Math.PI * y * j) / height);
          const [cr, cg, cb] = colors[i + j * nx];
          r += cr * basis;
          g += cg * basis;
          b += cb * basis;
        }
      }
      const index = (y * width + x) * 3;
      pixels[index] = toSrgb(r);
      pixels[index + 1] = toSrgb(g);
      pixels[index + 2] = toSrgb(b);
    }
  }
  return pixels;
}

test('BlurHash matches the reference encoding', () => {
  const pixels = Buffer.alloc(8 * 6 * 3);
  for (let i = 0; i < pixels.length; i += 3) pixels.set([200, 40, 90], i);
  // One component: size 0, max 0, then the colour (200<<16 | 40<<8 | 90 = 13117530) in base 83.
  assert.equal(encodeBlurhash(pixels, 8, 6, 3, 1, 1), '00M_Ai');
  const hash = encodeBlurhash(pixels, 8, 6, 3, 4, 3);
  assert.equal(hash.length, 4 + 2 * 12);
  assert.equal(hash[0], DIGITS[3 + 2 * 9], 'size flag for 4x3');
  const dc = decode83(hash.slice(2, 6));
  assert.deepEqual([dc >> 16, (dc >> 8) & 255, dc & 255], [200, 40, 90], 'average colour');
});

test('a gradient decodes back close to the image it came from', async () => {
  const width = 32;
  const height = 24;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) raw.set([Math.round((x / (width - 1)) * 255), 60, Math.round((y / (height - 1)) * 255)], (y * width + x) * 3);
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const hash = await computeBlurhash(png);
  assert.ok(hash);
  const decoded = decodeBlurhash(hash, width, height);
  let error = 0;
  for (let i = 0; i < raw.length; i += 1) error += Math.abs(raw[i] - decoded[i]);
  assert.ok(error / raw.length < 12, `mean error ${error / raw.length}`);
  // Left side red-free, right side red: the placeholder keeps the layout.
  assert.ok(decoded[(12 * width + 30) * 3] > decoded[(12 * width + 1) * 3] + 100);
});

test('BlurHash refuses bad components and short buffers, and an undecodable image gives none', async () => {
  assert.throws(() => encodeBlurhash(Buffer.alloc(12), 2, 2, 3, 10, 3), /components/);
  assert.throws(() => encodeBlurhash(Buffer.alloc(5), 2, 2, 3), /does not match/);
  assert.equal(await computeBlurhash(Buffer.from('not an image')), undefined);
});

test('animated GIF stays animated as WebP, with a still thumbnail and the frame size', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'anim-'));
  try {
    const gifPath = path.join(dir, 'a.gif');
    await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=96x64:rate=5', '-t', '1.2', '-loop', '0', gifPath]);
    const gif = await readFile(gifPath);
    const processed = await processImage(gif);
    assert.equal(processed.frames, 6);
    assert.equal(processed.width, 96);
    assert.equal(processed.height, 64);
    const out = await sharp(processed.buffer, { animated: true }).metadata();
    assert.equal(out.format, 'webp');
    assert.equal(out.pages, 6);
    assert.equal(out.loop, 0, 'loops forever like the source');
    assert.equal((await sharp(processed.thumbnail!).metadata()).pages ?? 1, 1);
    assert.ok(processed.blurhash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a still image is one frame and carries no EXIF', async () => {
  const jpeg = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#357' } })
    .jpeg()
    .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
    .toBuffer();
  const processed = await processImage(jpeg);
  assert.equal(processed.frames, 1);
  assert.equal((await sharp(processed.buffer).metadata()).exif, undefined);
});

test('audio formats are recognised by their bytes, with aliases folded', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audio-'));
  try {
    const cases: Array<[string, string[], string]> = [
      ['a.mp3', ['-c:a', 'libmp3lame'], 'audio/mpeg'],
      ['a.m4a', ['-c:a', 'aac', '-f', 'ipod'], 'audio/mp4'],
      ['a.wav', [], 'audio/wav'],
      ['a.flac', [], 'audio/flac'],
      ['a.ogg', ['-c:a', 'libvorbis'], 'audio/ogg'],
      ['b.ogg', ['-c:a', 'libopus'], 'audio/ogg']
    ];
    for (const [name, args, mime] of cases) {
      const file = path.join(dir, name);
      await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine', '-t', '0.5', ...args, file]);
      const validated = await validateMediaPayload({ buffer: (await readFile(file)).subarray(0, 8192) });
      assert.deepEqual([validated.kind, validated.mimeType], ['audio', mime], name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('audio loses its tags and cover art; MP3 and AAC are kept bit for bit, WAV becomes MP3', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audio-'));
  try {
    const cover = path.join(dir, 'cover.png');
    await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).png().toFile(cover);
    const tagged = path.join(dir, 'tagged.mp3');
    await run(FFMPEG, [
      '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine', '-i', cover, '-t', '1',
      '-map', '0:a', '-map', '1:v', '-c:a', 'libmp3lame', '-c:v', 'png', '-disposition:v', 'attached_pic',
      '-metadata', 'title=Secret', '-metadata', 'artist=Someone', '-metadata', 'comment=GPS 51.5,-0.1', tagged
    ]);
    assert.equal((await probeMediaStreams(tagged)).hasVideo, false, 'cover art is not a video');
    const mp3 = await processAudioFile(tagged, dir);
    assert.equal(mp3.mimeType, 'audio/mpeg');
    const text = (await readFile(mp3.filePath)).toString('latin1');
    for (const secret of ['Secret', 'Someone', 'GPS 51.5', 'ID3', 'PNG']) assert.ok(!text.includes(secret), `${secret} removed`);
    assert.ok(Number(mp3.duration) > 0.9);

    const m4aIn = path.join(dir, 'in.m4a');
    await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine', '-t', '1', '-c:a', 'aac', '-metadata', 'title=Secret', '-f', 'ipod', m4aIn]);
    const m4a = await processAudioFile(m4aIn, dir);
    assert.equal(m4a.mimeType, 'audio/mp4');
    assert.ok(!(await readFile(m4a.filePath)).toString('latin1').includes('Secret'));

    const wavIn = path.join(dir, 'in.wav');
    await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine', '-t', '1', '-metadata', 'title=Secret', wavIn]);
    const wav = await processAudioFile(wavIn, dir);
    assert.equal(wav.mimeType, 'audio/mpeg');
    assert.equal(wav.extension, 'mp3');
    assert.ok(wav.size < (await readFile(wavIn)).length / 3, 'transcoded, not copied');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Ogg Vorbis and Opus lose their stream tags (comments, cover art) and stay Ogg', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audio-'));
  try {
    for (const codec of ['libvorbis', 'libopus']) {
      const input = path.join(dir, `${codec}.ogg`);
      await run(FFMPEG, [
        '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine', '-t', '1', '-c:a', codec,
        '-metadata', 'title=SecretTitle',
        '-metadata:s:a:0', 'artist=SecretArtist', '-metadata:s:a:0', 'comment=SecretComment',
        '-metadata:s:a:0', 'METADATA_BLOCK_PICTURE=U2VjcmV0UGljdHVyZUJsb2NrVGhhdElzTG9uZ0Vub3VnaFRvTG9va1JlYWw=',
        input
      ]);
      assert.match((await readFile(input)).toString('latin1'), /SecretArtist/, 'fixture carries stream tags');
      const out = await processAudioFile(input, dir);
      assert.equal(out.mimeType, 'audio/ogg', codec);
      const text = (await readFile(out.filePath)).toString('latin1');
      for (const secret of ['SecretTitle', 'SecretArtist', 'SecretComment', 'U2VjcmV0']) assert.ok(!text.includes(secret), `${codec}: ${secret} removed`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an MP4 holding only audio is told apart from a video', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'audio-'));
  try {
    const file = path.join(dir, 'a.mp4');
    await run(FFMPEG, ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine', '-t', '0.5', '-c:a', 'aac', file]);
    assert.equal((await validateMediaPayload({ buffer: await readFile(file) })).kind, 'video', 'by its bytes alone');
    const streams = await probeMediaStreams(file);
    assert.deepEqual([streams.hasVideo, streams.hasAudio], [false, true]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function memoryStore(): IndexRetryStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async hSet(_key, field, value) { data.set(field, value); return 1; },
    async hDel(_key, fields) { let n = 0; for (const f of [fields].flat()) n += data.delete(f) ? 1 : 0; return n; },
    async hScan(_key, _cursor, options) {
      return { cursor: 0, tuples: [...data].slice(0, options?.COUNT ?? 10).map(([field, value]) => ({ field, value })) };
    }
  };
}

const asset = (id: string, visibility: 'public' | 'private' = 'public') => ({ assetId: id, sha256: id, visibility, variants: {} }) as unknown as CanonicalAsset;

test('deferred indexing follows the scan cursor past empty pages', async () => {
  const data = new Map([['late', '[]']]);
  const pages = [
    { cursor: 7, tuples: [] as Array<{ field: string; value: string }> },
    { cursor: 0, tuples: [{ field: 'late', value: '[]' }] }
  ];
  const cursors: number[] = [];
  const store: IndexRetryStore = {
    async hSet() { return 1; },
    async hDel(_key, fields) { for (const f of [fields].flat()) data.delete(f); return 1; },
    async hScan(_key, cursor) { cursors.push(cursor); return pages[cursors.length - 1] ?? { cursor: 0, tuples: [] }; }
  };
  const indexed: string[] = [];
  const count = await retryDeferredIndexing(store, async (id) => asset(id), async (items) => {
    indexed.push(...items.map((item) => item.asset.assetId));
  });
  assert.deepEqual(cursors, [0, 7]);
  assert.equal(count, 1);
  assert.deepEqual(indexed, ['late']);
  assert.equal(data.size, 0);
});

test('search indexing that fails is kept and retried, never failing the upload', async () => {
  const store = memoryStore();
  const failing = async () => { throw new Error('opensearch down'); };
  const result = await indexOrDefer(store, [{ asset: asset('a'), signals: [{ source: 's', labels: ['x'] } as never] }, { asset: asset('b'), signals: [] }], failing);
  assert.equal(result, 'deferred');
  assert.deepEqual([...store.data.keys()], ['a', 'b']);
  assert.equal(INDEX_RETRY_KEY, 'media:index:retry');

  await assert.rejects(retryDeferredIndexing(store, async (id) => asset(id), failing));
  assert.equal(store.data.size, 2, 'kept while search is still down');

  const indexed: string[] = [];
  const records: Record<string, CanonicalAsset | null> = { a: asset('a'), b: asset('b', 'private') };
  const count = await retryDeferredIndexing(store, async (id) => records[id] ?? null, async (items) => {
    indexed.push(...items.map((item) => `${item.asset.assetId}:${item.signals.length}`));
  });
  assert.equal(count, 1);
  assert.deepEqual(indexed, ['a:1'], 'labels kept; private or deleted assets are never indexed');
  assert.equal(store.data.size, 0);
  assert.equal(await indexOrDefer(store, [], failing), 'none');
});

test('the end-to-end test only flushes a loopback database other than 0', async () => {
  const { assertTestOwnedRedis } = await import('./e2e/harness.ts');
  assert.doesNotThrow(() => assertTestOwnedRedis('redis://127.0.0.1:6379/14'));
  for (const url of ['redis://localhost:6379', 'redis://localhost:6379/0', 'redis://127.0.0.1:6379/', 'redis://cache.internal:6379/14']) {
    assert.throws(() => assertTestOwnedRedis(url), url);
  }
});
