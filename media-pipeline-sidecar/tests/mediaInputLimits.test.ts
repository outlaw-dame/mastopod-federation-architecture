/**
 * Untrusted input: only recognised bytes are accepted, libvips decodes only
 * the formats we accept, ffmpeg reads only local files, and oversized or
 * overlong videos are refused before any transcode.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMediaPayload } from '../src/ingest/mimeValidation.ts';
import sharp from '../src/processing/safeSharp.ts';
import { withLocalInputsOnly } from '../src/processing/ffmpegArgs.ts';
import { assertVideoWithinLimits } from '../src/processing/video.ts';

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>');
const HTML = Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>');

test('a declared image type is not trusted when the bytes are not a recognised image', async () => {
  for (const bytes of [SVG, HTML, Buffer.from('plain text')]) {
    await assert.rejects(validateMediaPayload({ buffer: bytes, declaredMimeType: 'image/jpeg' }), /not a recognised format/);
  }
  await assert.rejects(validateMediaPayload({ buffer: SVG, declaredMimeType: 'image/svg+xml' }));
});

test('recognised images pass and take the detected type, not the declared one', async () => {
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#0a0' } }).png().toBuffer();
  assert.deepEqual(await validateMediaPayload({ buffer: png, declaredMimeType: 'image/jpeg' }), {
    kind: 'image',
    mimeType: 'image/png',
    extension: 'png'
  });
  await assert.rejects(validateMediaPayload({ buffer: png, declaredMimeType: 'video/mp4' }), /does not match/);
});

test('the image decoder refuses SVG and TIFF even if they reach it', async () => {
  await assert.rejects(sharp(SVG).png().toBuffer());
  const tiff = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#00a' } }).tiff().toBuffer();
  await assert.rejects(sharp(tiff).png().toBuffer());
  const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#a00' } }).webp().toBuffer();
  assert.equal((await sharp(webp).metadata()).format, 'webp');
});

test('every ffmpeg input is limited to local files', () => {
  assert.deepEqual(withLocalInputsOnly(['-y', '-i', 'a.mp4', '-i', 'b.m3u8', 'out.mp4']), [
    '-y', '-protocol_whitelist', 'file', '-i', 'a.mp4', '-protocol_whitelist', 'file', '-i', 'b.m3u8', 'out.mp4'
  ]);
  // Already limited: not added twice.
  assert.deepEqual(withLocalInputsOnly(['-protocol_whitelist', 'file', '-i', 'a.mp4']), ['-protocol_whitelist', 'file', '-i', 'a.mp4']);
});

test('overlong or oversized videos are refused before transcoding', () => {
  assert.doesNotThrow(() => assertVideoWithinLimits({ duration: 60, width: 1920, height: 1080 }));
  assert.doesNotThrow(() => assertVideoWithinLimits({ duration: 60, width: 2160, height: 3840 }));
  assert.throws(() => assertVideoWithinLimits({ duration: 10 * 3600, width: 2, height: 2 }), /longer than/);
  assert.throws(() => assertVideoWithinLimits({ duration: 5, width: 15360, height: 8640 }), /exceeds/);
  assert.throws(() => assertVideoWithinLimits({ duration: 5, width: 20000, height: 2 }), /exceeds/);
});

test('ffmpeg does not follow a network URL inside a local playlist', async () => {
  const http = await import('node:http');
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { runFfmpeg } = await import('../src/processing/ffmpeg.ts');
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const dir = await mkdtemp(path.join(tmpdir(), 'ffmpeg-ssrf-'));
  try {
    const playlist = path.join(dir, 'in.m3u8');
    await writeFile(playlist, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:${port}/segment.ts\n#EXT-X-ENDLIST\n`);
    await assert.rejects(runFfmpeg(['-y', '-v', 'error', '-i', playlist, '-c', 'copy', path.join(dir, 'out.mp4')]));
    assert.equal(hits, 0);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
