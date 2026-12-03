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
  server = createServer((req, res) => {
    handleInternalBlobs(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await rm(tmpDir, { recursive: true, force: true });
});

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

  test('quarantine moves the object out of the public bucket and back', async () => {
    const bytes = await photo(28, 28);
    const digest = sha(bytes);
    await fetch(`${baseUrl}/internal/blobs/${digest}`, { method: 'PUT', headers: { ...auth, 'content-type': 'image/jpeg' }, body: bytes });
    const publicPath = path.join(tmpDir, 'objects', 'objects', `${digest}.jpg`);
    await stat(publicPath);

    const quarantined = await fetch(`${baseUrl}/internal/blobs/${digest}/quarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    assert.deepEqual(await quarantined.json(), { moved: true, cdnPurge: 'not-configured' });
    await assert.rejects(stat(publicPath));
    assert.equal((await fetch(`${baseUrl}/internal/blobs/${digest}?mimeType=image/jpeg`, { headers: auth })).status, 404);

    const restored = await fetch(`${baseUrl}/internal/blobs/${digest}/unquarantine?mimeType=image/jpeg`, { method: 'POST', headers: auth });
    assert.deepEqual(await restored.json(), { moved: true, cdnPurge: 'not-configured' });
    await stat(publicPath);
  });
});
