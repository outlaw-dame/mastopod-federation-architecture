/**
 * ATProto side of the canonical media asset: renditions that fit the app.bsky
 * lexicon limits with the same privacy processing as ActivityPub media,
 * location-metadata refusal for byte-exact uploads, sniffed MIME types,
 * delete-when-unused and quarantine.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { createConnection } from 'node:net';
import sharp from 'sharp';

const TOKEN = 'internal-token-for-tests';
let tmpDir = '';
let server: Server | undefined;
let baseUrl = '';
let renditions: typeof import('../src/processing/atprotoRenditions.ts');
let location: typeof import('../src/processing/locationMetadata.ts');
let image: typeof import('../src/processing/image.ts');
let assets: typeof import('../src/storage/assetStore.ts');

const auth = { authorization: `Bearer ${TOKEN}` };
const ffmpegSkip = (() => {
  try {
    execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { stdio: 'pipe' }).toString().includes('libx264') || (() => { throw new Error(); })();
    return false;
  } catch {
    return 'ffmpeg with libx264 is not installed';
  }
})();
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// Takedowns keep their state in Redis (CI runs a Redis service; locally they skip without one).
const noRedis = new Promise<string | false>((resolve) => {
  const socket = createConnection({ host: '127.0.0.1', port: 6379 }, () => {
    socket.end();
    resolve(false);
  });
  socket.on('error', () => resolve('no local Redis'));
});

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-atproto-'));
  Object.assign(process.env, {
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_DATA_DIR: tmpDir,
    MEDIA_OBJECT_ROOT: path.join(tmpDir, 'objects'),
    ASSET_STORE_BACKEND: 'file',
    INTERNAL_BEARER_TOKEN: TOKEN,
    MEDIA_BLOB_MAX_BYTES: String(64 * 1024 * 1024),
    MEDIA_PRIVATE_STORE: 'local',
    MEDIA_URL_SIGNING_SECRET: 'test-signing-secret-0123456789abcdef'
  });
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();
  renditions = await import('../src/processing/atprotoRenditions.ts');
  location = await import('../src/processing/locationMetadata.ts');
  image = await import('../src/processing/image.ts');
  assets = await import('../src/storage/assetStore.ts');
  const { handleInternalBlobs } = await import('../src/server/internalBlobs.ts');
  const { handleMediaRoutes } = await import('../src/server/mediaRoutes.ts');
  server = createServer((req, res) => {
    void (async () => {
      if (await handleInternalBlobs(req, res)) return;
      if (await handleMediaRoutes(req, res)) return;
      res.statusCode = 404;
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  const { redis } = await import('../src/queue/redisClient.ts');
  if (redis.isOpen) await redis.quit().catch(() => undefined);
  await rm(tmpDir, { recursive: true, force: true });
});

/** Lifts any takedown a crashed earlier run left on these deterministic test images. */
async function clearTakedowns(): Promise<void> {
  for (const size of [28, 29, 31]) {
    await fetch(`${baseUrl}/internal/remote-media/unblock`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ sha256: sha(await photo(size, size)) })
    });
  }
}

async function photo(width: number, height: number, options: { gps?: boolean; noise?: boolean; alpha?: boolean } = {}): Promise<Buffer> {
  const channels = options.alpha ? 4 : 3;
  const raw = options.noise ? randomBytes(width * height * channels) : Buffer.alloc(width * height * channels, 128);
  let pipeline = sharp(raw, { raw: { width, height, channels } });
  if (options.alpha) return pipeline.png().toBuffer();
  if (options.gps) {
    pipeline = pipeline.withExif({
      IFD0: { Make: 'TestCam' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1', GPSLongitudeRef: 'W', GPSLongitude: '0/1 7/1 0/1' }
    });
  }
  return pipeline.jpeg({ quality: 95 }).toBuffer();
}

describe('location metadata', () => {
  test('finds a GPS IFD in EXIF and nothing in a clean image', async () => {
    assert.equal(await location.hasLocationMetadata(await photo(32, 32, { gps: true }), 'image/jpeg'), true);
    assert.equal(await location.hasLocationMetadata(await photo(32, 32), 'image/jpeg'), false);
  });

  test('finds ISO 6709 location atoms in video', async () => {
    const atom = Buffer.concat([Buffer.from('....ftypmp42....'), Buffer.from([0xa9, 0x78, 0x79, 0x7a]), Buffer.from('+51.5-000.1/')]);
    assert.equal(await location.hasLocationMetadata(atom, 'video/mp4'), true);
    assert.equal(await location.hasLocationMetadata(Buffer.from('....ftypmp42....mdat'), 'video/mp4'), false);
  });
});

describe('ATProto renditions', () => {
  test('a post image that fits is the same bytes as the ActivityPub canonical original', async () => {
    const source = await photo(640, 480, { gps: true });
    const rendition = await renditions.renderForAtproto(source, 'image/jpeg', 'post-image');
    const canonical = await image.processImage(source);
    assert.equal(sha(rendition.buffer), sha(canonical.buffer));
    assert.equal(rendition.mimeType, 'image/webp');
    assert.equal(await location.hasLocationMetadata(rendition.buffer, 'image/webp'), false);
  });

  test('a post image over 2,000,000 bytes is made to fit', async () => {
    const source = await photo(2600, 2600, { noise: true });
    assert.ok((await image.processImage(source)).buffer.byteLength > 2_000_000);
    const rendition = await renditions.renderForAtproto(source, 'image/jpeg', 'post-image');
    assert.ok(rendition.buffer.byteLength <= 2_000_000);
    assert.equal(rendition.mimeType, 'image/webp');
  });

  test('profile images are JPEG, or PNG when transparent, under 1,000,000 bytes', async () => {
    const opaque = await renditions.renderForAtproto(await photo(1800, 1800, { noise: true, gps: true }), 'image/jpeg', 'profile-image');
    assert.equal(opaque.mimeType, 'image/jpeg');
    assert.ok(opaque.buffer.byteLength <= 1_000_000);
    assert.equal(await location.hasLocationMetadata(opaque.buffer, 'image/jpeg'), false);
    const transparent = await renditions.renderForAtproto(await photo(400, 400, { alpha: true }), 'image/png', 'profile-image');
    assert.equal(transparent.mimeType, 'image/png');
  });

  test('an HEVC phone video becomes H.264 with its sound, and H.264 is copied as it is', async () => {
    const { getFfmpegPath } = await import('../src/utils/videoTooling.ts');
    const { probeVideoCodecs } = await import('../src/processing/video.ts');
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'video-codec-'));
    try {
      const make = (name: string, codec: string[]) => {
        const file = path.join(workDir, name);
        execFileSync(getFfmpegPath()!, [
          '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=2000x100:rate=10', '-f', 'lavfi', '-i', 'sine', '-t', '1', ...codec, file
        ], { stdio: 'ignore' });
        return file;
      };
      const hevc = make('hevc.mov', ['-c:v', 'libx265', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p10le', '-c:a', 'aac']);
      const converted = await renditions.renderVideoFileForAtproto(hevc, 'video/quicktime', workDir);
      assert.deepEqual(await probeVideoCodecs(converted.path), { video: 'h264', pixelFormat: 'yuv420p', audio: 'aac' });

      const h264 = make('h264.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'libmp3lame']);
      const copied = await renditions.renderVideoFileForAtproto(h264, 'video/mp4', workDir);
      assert.deepEqual(await probeVideoCodecs(copied.path), { video: 'h264', pixelFormat: 'yuv420p', audio: 'aac' });
      const frames = (file: string) => execFileSync(getFfmpegPath()!, ['-v', 'error', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'md5', '-']).toString();
      assert.equal(frames(copied.path), frames(h264));
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test('post video comes out as MP4 without container metadata', { skip: ffmpegSkip }, async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'video-src-'));
    try {
      const source = path.join(workDir, 'in.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-metadata', 'location=+51.5000-000.1200/', '-movflags', '+use_metadata_tags', source
      ]);
      const input = await readFile(source);
      assert.equal(await location.hasLocationMetadata(input, 'video/mp4'), true);
      const rendition = await renditions.renderForAtproto(input, 'video/mp4', 'post-video');
      assert.equal(rendition.mimeType, 'video/mp4');
      assert.equal(await location.hasLocationMetadata(rendition.buffer, 'video/mp4'), false);
      assert.ok(rendition.buffer.subarray(4, 8).toString('latin1') === 'ftyp');
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

describe('stored video originals', () => {
  test('are remuxed without container metadata', { skip: ffmpegSkip }, async () => {
    const { stripVideoContainerMetadata } = await import('../src/processing/video.ts');
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'video-strip-'));
    try {
      const source = path.join(workDir, 'in.mp4');
      const output = path.join(workDir, 'out.mp4');
      execFileSync('ffmpeg', [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-metadata', 'location=+51.5000-000.1200/', '-movflags', '+use_metadata_tags', source
      ]);
      assert.equal(await stripVideoContainerMetadata(source, output), true);
      assert.equal(await location.hasLocationMetadata(await readFile(output), 'video/mp4'), false);
      assert.equal(await stripVideoContainerMetadata(path.join(workDir, 'missing.mp4'), output), false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

describe('internal blob API', () => {
  test('refuses uploads that carry a location when asked, and stores the sniffed type', async () => {
    const withGps = await photo(16, 16, { gps: true });
    const refused = await fetch(`${baseUrl}/internal/blobs/${sha(withGps)}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'image/jpeg', 'x-reject-location-metadata': '1' },
      body: withGps
    });
    assert.equal(refused.status, 422);
    assert.deepEqual(await refused.json(), { error: 'location-metadata' });

    const clean = await photo(16, 16);
    const stored = await fetch(`${baseUrl}/internal/blobs/${sha(clean)}`, {
      method: 'PUT',
      // Declared wrong on purpose: the sniffed type wins, as in the reference PDS.
      headers: { ...auth, 'content-type': 'image/png', 'x-reject-location-metadata': '1' },
      body: clean
    });
    assert.equal(stored.status, 200);
    const body = (await stored.json()) as { mimeType: string; key: string };
    assert.equal(body.mimeType, 'image/jpeg');
    assert.equal(body.key, `${sha(clean)}.jpg`);
  });

  test('prepare stores a rendition and meta reports it', async () => {
    const source = await photo(300, 200, { gps: true });
    const prepared = await fetch(`${baseUrl}/internal/blobs/prepare?profile=post-image`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'image/jpeg' },
      body: source
    });
    assert.equal(prepared.status, 200);
    const result = (await prepared.json()) as { sha256: string; size: number; mimeType: string; sourceSha256: string };
    assert.equal(result.sourceSha256, sha(source));
    assert.equal(result.mimeType, 'image/webp');
    const meta = await fetch(`${baseUrl}/internal/blobs/${result.sha256}/meta?mimeType=image/webp`, { headers: auth });
    assert.equal(meta.status, 200);
    assert.equal(((await meta.json()) as { size: number }).size, result.size);
  });

  test('prepare-source reads a file from our own Pod and says its size; a GIF becomes a video', { skip: ffmpegSkip }, async () => {
    const dir = await mkdtemp(path.join(tmpDir, 'pod-'));
    const clip = path.join(dir, 'upright.mp4');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=10:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'flat.mp4')]);
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-display_rotation', '90', '-i', path.join(dir, 'flat.mp4'), '-c', 'copy', clip]);
    const gif = path.join(dir, 'loop.gif');
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=120x80:rate=5:duration=1', gif]);
    const files: Record<string, Buffer> = { '/photo': await photo(240, 160, { gps: true }), '/clip': await readFile(clip), '/gif': await readFile(gif), '/page': Buffer.from('<html></html>') };
    const pod = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const name = new URL((JSON.parse(body) as { sourceUrl: string }).sourceUrl).pathname;
        const file = files[name];
        res.statusCode = req.headers.authorization !== 'Bearer pod-token' ? 401 : file ? 200 : 404;
        res.setHeader('content-type', { '/photo': 'image/jpeg', '/clip': 'video/mp4', '/gif': 'image/gif' }[name] ?? 'text/html');
        res.end(res.statusCode === 200 ? file : '');
      });
    });
    await new Promise<void>((resolve) => pod.listen(0, '127.0.0.1', resolve));
    const { config } = await import('../src/config/config.ts');
    const before = { url: config.activityPodsMediaSourceBaseUrl, token: config.activityPodsMediaSourceToken };
    Object.assign(config, { activityPodsMediaSourceBaseUrl: `http://127.0.0.1:${(pod.address() as { port: number }).port}`, activityPodsMediaSourceToken: 'pod-token' });
    const prepare = (sourceUrl: unknown, more = {}) => fetch(`${baseUrl}/internal/blobs/prepare-source`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ sourceUrl, ...more }) });
    const prepared = async (name: string) => (await prepare(`https://pod.example${name}`)).json() as Promise<Record<string, unknown>>;
    try {
      const picture = await prepared('/photo');
      assert.deepEqual([picture.mimeType, picture.width, picture.height, picture.presentation], ['image/webp', 240, 160, undefined]);
      // A post that never goes out leaves nothing public behind.
      const objects = path.join(tmpDir, 'objects', 'objects');
      assert.deepEqual([picture.temporary, picture.url], [true, undefined]);
      await assert.rejects(stat(path.join(objects, `${picture.sha256}.webp`)));
      assert.equal((await fetch(`${baseUrl}/internal/blobs/${picture.sha256}/publish?mimeType=image/webp`, { method: 'POST', headers: auth })).status, 200);
      await stat(path.join(objects, `${picture.sha256}.webp`));
      const video = await prepared('/clip');
      assert.deepEqual([video.mimeType, video.width, video.height, video.presentation], ['video/mp4', 180, 320, undefined]);
      const loop = await prepared('/gif');
      assert.deepEqual([loop.mimeType, loop.width, loop.height, loop.presentation], ['video/mp4', 120, 80, 'gif']);
      // A feed's avatar: its lexicon takes no WebP, and no video.
      for (const [name, mimeTypes] of [['/photo', ['image/jpeg']], ['/gif', ['image/jpeg', 'image/png']]] as const) {
        const avatar = (await (await prepare(`https://pod.example${name}`, { avatar: true })).json()) as Record<string, unknown>;
        assert.ok(mimeTypes.includes(avatar.mimeType as never), String(avatar.mimeType));
        assert.deepEqual([avatar.presentation, avatar.temporary], [undefined, true]);
      }
      assert.equal((await prepare('https://pod.example/clip', { avatar: true })).status, 415);
      assert.equal((await prepare('https://pod.example/gone')).status, 404);
      assert.equal((await prepare(undefined)).status, 400);
      assert.equal((await prepare('https://pod.example/page')).status, 415);
      assert.equal((await fetch(`${baseUrl}/internal/blobs/prepare-source`, { method: 'POST', body: '{}' })).status, 401);
    } finally {
      Object.assign(config, { activityPodsMediaSourceBaseUrl: before.url, activityPodsMediaSourceToken: before.token });
      pod.close();
    }
  });

  test('delete keeps bytes a canonical asset still uses and removes the rest', async () => {
    const kept = await photo(20, 20);
    const gone = await photo(24, 24);
    for (const bytes of [kept, gone]) {
      await fetch(`${baseUrl}/internal/blobs/${sha(bytes)}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: bytes });
    }
    await assets.saveAsset({
      assetId: sha(kept),
      ownerId: 'https://pod.example/alice',
      sha256: sha(kept),
      mimeType: 'image/jpeg',
      size: kept.byteLength,
      canonicalUrl: `https://media.example/${sha(kept)}.jpg`,
      variants: { original: `https://media.example/${sha(kept)}.jpg` },
      createdAt: new Date().toISOString()
    } as never);
    const keptDelete = await fetch(`${baseUrl}/internal/blobs/${sha(kept)}?mimeType=image/jpeg`, { method: 'DELETE', headers: auth });
    assert.deepEqual(await keptDelete.json(), { deleted: false, reason: 'in-use' });
    const goneDelete = await fetch(`${baseUrl}/internal/blobs/${sha(gone)}?mimeType=image/jpeg`, { method: 'DELETE', headers: auth });
    assert.deepEqual(await goneDelete.json(), { deleted: true, cdnPurge: 'not-configured' });
    const after = await fetch(`${baseUrl}/internal/blobs/${sha(gone)}?mimeType=image/jpeg`, { headers: auth });
    assert.equal(after.status, 404);
  });

  test('an upload declared as application/octet-stream or with no type is stored under its sniffed type', async () => {
    for (const declared of ['application/octet-stream', '']) {
      const bytes = await photo(25 + declared.length % 3, 25);
      const response = await fetch(`${baseUrl}/internal/blobs/${sha(bytes)}`, {
        method: 'PUT',
        headers: { ...auth, ...(declared ? { 'content-type': declared } : {}) },
        body: bytes
      });
      assert.equal(response.status, 200, `declared ${declared || '(none)'}`);
      assert.equal((await response.json()).mimeType, 'image/jpeg');
    }
  });

  test('a temporary upload stays out of public delivery until a record publishes it', async () => {
    const bytes = await photo(33, 33, { noise: true });
    const digest = sha(bytes);
    const publicPath = path.join(tmpDir, 'objects', 'objects', `${digest}.jpg`);
    const put = await fetch(`${baseUrl}/internal/blobs/${digest}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'image/jpeg', 'x-blob-state': 'temporary' },
      body: bytes
    });
    assert.equal(put.status, 200);
    const stored = await put.json();
    assert.equal(stored.temporary, true);
    assert.equal(stored.url, undefined, 'no public URL for a temporary upload');
    await assert.rejects(stat(publicPath), 'not in the public bucket');

    // The PDS can still read it (getBlob refuses temporary blobs on its own).
    const read = await fetch(`${baseUrl}/internal/blobs/${digest}?mimeType=image/jpeg`, { headers: auth });
    assert.equal(read.status, 200);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
    assert.equal((await (await fetch(`${baseUrl}/internal/blobs/${digest}/meta?mimeType=image/jpeg`, { headers: auth })).json()).temporary, true);

    const published = await fetch(`${baseUrl}/internal/blobs/${digest}/publish?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    assert.equal(published.status, 200);
    assert.ok((await published.json()).url);
    await stat(publicPath);

    // Bytes that are already public stay public on a later temporary upload.
    const again = await fetch(`${baseUrl}/internal/blobs/${digest}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'image/jpeg', 'x-blob-state': 'temporary' },
      body: bytes
    });
    assert.equal((await again.json()).temporary, undefined);
    await stat(publicPath);
  });

  test('publishing taken-down bytes is refused even while a public copy is still there', async (t) => {
    const skip = await noRedis;
    if (skip) return t.skip(skip);
    const bytes = await photo(34, 34, { noise: true });
    const digest = sha(bytes);
    await fetch(`${baseUrl}/internal/blobs/${digest}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: bytes });
    const call = (action: 'block' | 'unblock') =>
      fetch(`${baseUrl}/internal/remote-media/${action}`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sha256: digest, reason: 'media-takedown:publish-test' })
      });
    await call('unblock');
    // Block the hash without moving objects (as when moving them failed).
    const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
    await (await remoteMediaCache()).block({ sha256: digest }, 'media-takedown:publish-test', async () => undefined);
    await stat(path.join(tmpDir, 'objects', 'objects', `${digest}.jpg`));
    const refused = await fetch(`${baseUrl}/internal/blobs/${digest}/publish?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    assert.equal(refused.status, 410);
    await call('unblock');
    const allowed = await fetch(`${baseUrl}/internal/blobs/${digest}/publish?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    assert.equal(allowed.status, 200);
  });

  test('quarantine moves the object out of the public bucket and back', async (t) => {
    const skip = await noRedis;
    if (skip) return t.skip(skip);
    await clearTakedowns();
    const bytes = await photo(28, 28);
    const digest = sha(bytes);
    await fetch(`${baseUrl}/internal/blobs/${digest}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: bytes });
    const publicPath = path.join(tmpDir, 'objects', 'objects', `${digest}.jpg`);
    await stat(publicPath);

    const quarantined = await fetch(`${baseUrl}/internal/blobs/${digest}/quarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    const quarantinedBody = await quarantined.json();
    assert.equal(quarantinedBody.moved, true);
    assert.equal(quarantinedBody.cdnPurge, 'not-configured');
    await assert.rejects(stat(publicPath));
    assert.equal((await fetch(`${baseUrl}/internal/blobs/${digest}?mimeType=image/jpeg`, { headers: auth })).status, 404);

    const restored = await fetch(`${baseUrl}/internal/blobs/${digest}/unquarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    const restoredBody = await restored.json();
    assert.equal(restoredBody.moved, true);
    assert.equal(restoredBody.lifted, true);
    await stat(publicPath);
  });

  test('taken-down bytes cannot be uploaded again, by anyone', async (t) => {
    const skip = await noRedis;
    if (skip) return t.skip(skip);
    await clearTakedowns();
    const bytes = await photo(29, 29);
    const digest = sha(bytes);
    const put = () =>
      fetch(`${baseUrl}/internal/blobs/${digest}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: bytes });
    assert.equal((await put()).status, 200);
    const publicPath = path.join(tmpDir, 'objects', 'objects', `${digest}.jpg`);
    await fetch(`${baseUrl}/internal/blobs/${digest}/quarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    await assert.rejects(stat(publicPath));

    const again = await put();
    assert.equal(again.status, 410);
    assert.deepEqual(await again.json(), { error: 'taken-down' });
    await assert.rejects(stat(publicPath), 'still out of the public bucket');

    await fetch(`${baseUrl}/internal/blobs/${digest}/unquarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    assert.equal((await put()).status, 200);
  });

  test('revoking one takedown of the same bytes leaves the other in force', async (t) => {
    const skip = await noRedis;
    if (skip) return t.skip(skip);
    await clearTakedowns();
    const bytes = await photo(31, 31);
    const digest = sha(bytes);
    await fetch(`${baseUrl}/internal/blobs/${digest}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: bytes });
    const publicPath = path.join(tmpDir, 'objects', 'objects', `${digest}.jpg`);
    const moderation = (action: 'block' | 'unblock') =>
      fetch(`${baseUrl}/internal/remote-media/${action}`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({ sha256: digest, reason: 'media-takedown:01J0000000000000000000000A' })
      });

    // A moderation takedown by hash also pulls the ATProto blob object.
    assert.equal((await moderation('block')).status, 200);
    await assert.rejects(stat(publicPath));
    // An ATProto blob takedown of the same bytes.
    await fetch(`${baseUrl}/internal/blobs/${digest}/quarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });

    // Lifting the ATProto takedown leaves the moderation takedown in force.
    const lifted = await (await fetch(`${baseUrl}/internal/blobs/${digest}/unquarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth })).json();
    assert.equal(lifted.lifted, false);
    await assert.rejects(stat(publicPath), 'still taken down by the moderation takedown');

    // Revoking the moderation takedown restores the object.
    const revoked = await (await moderation('unblock')).json();
    assert.equal(revoked.lifted, true);
    await stat(publicPath);
  });
});
