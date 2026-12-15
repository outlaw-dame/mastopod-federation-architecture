/**
 * Private media tier: signed links, promotion to the public tier, the
 * no-private-store mode, re-reading private sources from the pod, the
 * configuration guard and content-addressed dedupe.
 *
 * Runs the real image worker handler and the real delivery handler against a
 * file-backed object store; only the Redis queue and the safety adapters are
 * replaced.
 */
import { after, before, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
  'base64'
);
const SECRET = 'test-signing-secret-0123456789abcdef';
const POD_TOKEN = 'pod-resolver-token';

type Handler = (message: Record<string, string>) => Promise<void>;

let tmpDir = '';
let mediaServer: Server | undefined;
let podServer: Server | undefined;
let baseUrl = '';
let podBaseUrl = '';
const podRequests: Array<{ authorization?: string; body: string }> = [];
const enqueued: Array<{ stream: string; payload: Record<string, string> }> = [];
let imageHandler: Handler | undefined;

let signing: typeof import('../src/storage/mediaSigning.ts');
let configModule: typeof import('../src/config/config.ts');
let filebaseClient: typeof import('../src/storage/filebaseClient.ts');
let assetStore: typeof import('../src/storage/assetStore.ts');

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no address');
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function setEnv(overrides: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  configModule.reloadConfigFromEnv();
}

function baseEnv(): Record<string, string | undefined> {
  return {
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_DATA_DIR: tmpDir,
    MEDIA_OBJECT_ROOT: path.join(tmpDir, 'objects'),
    MEDIA_OBJECT_PUBLIC_BASE_URL: `${baseUrl}/media`,
    MEDIA_PRIVATE_BASE_URL: `${baseUrl}/media`,
    ASSET_STORE_BACKEND: 'file',
    MEDIA_URL_SIGNING_SECRET: SECRET,
    MEDIA_PRIVATE_NAME_SECRET: undefined,
    MEDIA_PRIVATE_STORE: 'local',
    MEDIA_DEFAULT_VISIBILITY: undefined,
    MEDIA_SKIP_EXISTING_OBJECTS: undefined,
    ACTIVITYPODS_MEDIA_SOURCE_BASE_URL: podBaseUrl,
    ACTIVITYPODS_MEDIA_SOURCE_TOKEN: POD_TOKEN,
    MEDIA_PRIVATE_S3_BUCKET: undefined,
    MEDIA_PRIVATE_S3_ENDPOINT: undefined,
    MEDIA_PRIVATE_ALLOW_IPFS_PROVIDER: undefined,
    S3_ENDPOINT: undefined,
    S3_BUCKET: undefined
  };
}

async function runImage(overrides: Record<string, string>): Promise<Record<string, string>> {
  enqueued.length = 0;
  await imageHandler!({
    traceId: 'tier-trace',
    ownerId: 'https://pod.example/alice',
    sourceUrl: 'https://pod.example/alice/data/files/photo.png',
    sourceResolver: 'activitypods-file',
    visibility: 'private',
    alt: '',
    contentWarning: '',
    isSensitive: 'false',
    mimeType: 'image/png',
    bytesBase64: PNG_1X1.toString('base64'),
    signals: '[]',
    ...overrides
  });
  const finalize = enqueued.find((entry) => entry.stream.includes('finalize'));
  assert.ok(finalize, 'finalize message enqueued');
  return finalize.payload;
}

function sign(url: string, exp: number): string {
  return signing.signPrivateMediaUrl(url, { secret: SECRET, exp });
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-tier-'));
  Object.assign(process.env, {
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_DATA_DIR: tmpDir,
    MEDIA_OBJECT_ROOT: path.join(tmpDir, 'objects'),
    ASSET_STORE_BACKEND: 'file'
  });

  mock.module(new URL('../src/queue/secureWorker.ts', import.meta.url).href, {
    namedExports: {
      runSecureWorker: async (params: { stream: string; handler: Handler }) => {
        if (params.stream.includes('image')) imageHandler = params.handler;
      }
    }
  });
  mock.module(new URL('../src/queue/producer.ts', import.meta.url).href, {
    namedExports: {
      enqueue: async (stream: string, payload: Record<string, string>) => {
        enqueued.push({ stream, payload });
      }
    }
  });
  mock.module(new URL('../src/adapters/index.ts', import.meta.url).href, {
    namedExports: { safetyAdapters: [] }
  });

  podServer = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk.toString();
    podRequests.push({ authorization: req.headers.authorization, body });
    if (req.url !== '/api/internal/media-pipeline/resolve-source' || req.headers.authorization !== `Bearer ${POD_TOKEN}`) {
      res.statusCode = 401;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'image/png');
    res.setHeader('content-length', String(PNG_1X1.byteLength));
    res.end(PNG_1X1);
  });
  podBaseUrl = await listen(podServer);

  const { handleLocalMediaDelivery } = await import('../src/server/localMediaDelivery.ts');
  mediaServer = createServer((req, res) => {
    handleLocalMediaDelivery(req, res).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end();
      }
    }, () => {
      res.statusCode = 500;
      res.end();
    });
  });
  baseUrl = await listen(mediaServer);

  configModule = await import('../src/config/config.ts');
  signing = await import('../src/storage/mediaSigning.ts');
  filebaseClient = await import('../src/storage/filebaseClient.ts');
  assetStore = await import('../src/storage/assetStore.ts');
  setEnv(baseEnv());
  await import('../src/workers/processImageWorker.ts');
  assert.ok(imageHandler);
});

after(async () => {
  await new Promise<void>((resolve) => (mediaServer ? mediaServer.close(() => resolve()) : resolve()));
  await new Promise<void>((resolve) => (podServer ? podServer.close(() => resolve()) : resolve()));
  await rm(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  setEnv(baseEnv());
});

describe('signing algorithm', () => {
  test('matches the vector pinned in activity-pods (also checked with openssl)', () => {
    // Same vector in pod-provider/backend/tests/media-signing.test.js.
    // printf 'apods-media-name-v1\n<64 x a>' | openssl dgst -sha256 -hmac <secret>
    const name = signing.privateObjectName('a'.repeat(64), SECRET);
    assert.equal(name, 'ee3e621648401cc15923558b3b1c6e444b9d8d7ab1ed3ce0d37fb08459d75e55');
    const signed = signing.signPrivateMediaPath(`private/${name}/original.webp`, { secret: SECRET, exp: 1_900_000_000 });
    assert.equal(signed, `_s/1900000000/4WkBw36SmIHDvsZTXDR9TvejTg5Z33RStRqJhcymCA8/private/${name}/original.webp`);
  });

  test('aligned expiries let readers in one window share a URL', () => {
    assert.equal(signing.alignedExpiry(1000, 600), 1800);
    assert.equal(signing.alignedExpiry(1001, 600), 1800);
    assert.ok(signing.alignedExpiry(1299, 600) >= 1899);
  });
});

describe('private tier with a store (signed links)', () => {
  test('canonical, preview and thumbnail need a signature; one signature covers the asset', async () => {
    const payload = await runImage({});
    assert.equal(payload.visibility, 'private');
    assert.equal(payload.cid, '');
    assert.equal(payload.gatewayUrl, '');
    const urls = [payload.canonicalUrl, payload.previewUrl, payload.thumbnailUrl].filter(Boolean);
    assert.ok(urls.every((url) => new URL(url).pathname.startsWith('/media/private/')));
    assert.ok(!payload.canonicalUrl.includes(payload.sha256), 'private key does not expose the content hash');

    const exp = Math.floor(Date.now() / 1000) + 300;
    const signatures = new Set<string>();
    for (const url of urls) {
      assert.equal((await fetch(url)).status, 403, 'unsigned private URL is refused');
      const signed = sign(url, exp);
      signatures.add(new URL(signed).pathname.split('/')[4]);
      const response = await fetch(signed);
      assert.equal(response.status, 200, `signed ${new URL(url).pathname}`);
      const cacheControl = response.headers.get('cache-control') || '';
      assert.match(cacheControl, /^private, max-age=\d+$/);
      assert.ok(Number(cacheControl.split('=')[1]) <= 300);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; sandbox");
      await response.arrayBuffer();
    }
    assert.equal(signatures.size, 1, 'the signature is scoped to the asset prefix');
  });

  test('expired, tampered, over-long and cross-asset signatures are refused', async () => {
    const payload = await runImage({});
    const now = Math.floor(Date.now() / 1000);

    const expired = await fetch(sign(payload.canonicalUrl, now - 1));
    assert.equal(expired.status, 403);
    assert.equal(expired.headers.get('x-media-denied'), 'expired');

    const tooLong = await fetch(sign(payload.canonicalUrl, now + 8 * 24 * 3600));
    assert.equal(tooLong.status, 403);
    assert.equal(tooLong.headers.get('x-media-denied'), 'too-long');

    const good = sign(payload.canonicalUrl, now + 300);
    const tampered = good.replace(/\/_s\/(\d+)\//, (_m, exp) => `/_s/${Number(exp) + 1}/`);
    assert.equal((await fetch(tampered)).status, 403);

    const otherName = signing.privateObjectName('b'.repeat(64), SECRET);
    const otherSigned = sign(`${baseUrl}/media/private/${otherName}/original.webp`, now + 300);
    const otherSig = new URL(otherSigned).pathname.split('/').slice(3, 5).join('/');
    const crossed = good.replace(/\/_s\/\d+\/[^/]+\//, `/_s/${otherSig}/`);
    assert.equal((await fetch(crossed)).status, 403, 'a link for one asset does not open another');
  });

  test('transient hand-off objects are never served', async () => {
    assert.equal((await fetch(`${baseUrl}/media/transient-media/x/y`)).status, 403);
    assert.equal((await fetch(`${baseUrl}/media/private-transient/x/y`)).status, 403);
  });
});

describe('public tier and promotion', () => {
  test('a public post promotes the same bytes to the existing public keys', async () => {
    const privatePayload = await runImage({});
    const publicPayload = await runImage({ visibility: 'public' });
    assert.equal(publicPayload.visibility, 'public');
    assert.equal(publicPayload.sha256, privatePayload.sha256);
    assert.equal(new URL(publicPayload.canonicalUrl).pathname, `/media/${publicPayload.sha256}.webp`);

    const response = await fetch(publicPayload.canonicalUrl);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    await response.arrayBuffer();
  });

  test('content-addressed objects that already exist are not rewritten', async () => {
    const first = await runImage({ visibility: 'public' });
    const objectPath = path.join(tmpDir, 'objects', 'objects', `${first.sha256}.webp`);
    const before = (await stat(objectPath)).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    await runImage({ visibility: 'public' });
    assert.equal((await stat(objectPath)).mtimeMs, before);

    setEnv({ ...baseEnv(), MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await runImage({ visibility: 'public' });
    assert.notEqual((await stat(objectPath)).mtimeMs, before, 'the switch restores unconditional writes');
  });

  test('asset records: public wins over private for the same bytes', () => {
    const base = {
      assetId: 'sha', ownerId: 'a', sha256: 'sha', mimeType: 'image/webp', size: 1,
      createdAt: '2026-12-03T00:00:00.000Z'
    };
    const privateAsset = { ...base, visibility: 'private' as const, canonicalUrl: 'https://pod/a/f', variants: { original: 'https://pod/a/f' } };
    const publicAsset = { ...base, ownerId: 'b', visibility: 'public' as const, canonicalUrl: 'https://cdn/sha.webp', variants: { original: 'https://cdn/sha.webp', preview: 'https://cdn/sha-preview.webp' } };

    const promoted = assetStore.mergeCanonicalAsset(privateAsset, publicAsset);
    assert.equal(promoted.visibility, 'public');
    assert.equal(promoted.canonicalUrl, 'https://cdn/sha.webp');
    assert.equal(promoted.variants.preview, 'https://cdn/sha-preview.webp');
    assert.deepEqual(promoted.ownerIds?.sort(), ['a', 'b']);

    const kept = assetStore.mergeCanonicalAsset(publicAsset, privateAsset);
    assert.equal(kept.visibility, 'public');
    assert.equal(kept.canonicalUrl, 'https://cdn/sha.webp');

    const legacy = assetStore.mergeCanonicalAsset({ ...publicAsset, visibility: undefined }, privateAsset);
    assert.equal(legacy.visibility, 'public', 'records without visibility are public');
  });

  test('a public record takes no private-tier URLs from a private ingest of the same bytes', () => {
    const base = {
      assetId: 'sha', ownerId: 'a', sha256: 'sha', mimeType: 'image/webp', size: 1,
      createdAt: '2026-12-03T00:00:00.000Z'
    };
    const privateBase = `${baseUrl}/media/private/${'0'.repeat(64)}`;
    const publicAsset = {
      ...base,
      visibility: 'public' as const,
      canonicalUrl: `${baseUrl}/media/sha.webp`,
      variants: { original: `${baseUrl}/media/sha.webp` }
    };
    const privateAsset = {
      ...base,
      ownerId: 'b',
      visibility: 'private' as const,
      canonicalUrl: `${privateBase}/original.webp`,
      variants: {
        original: `${privateBase}/original.webp`,
        preview: `${privateBase}/preview.webp`,
        alternates: [{ url: `${privateBase}/avif.avif`, mimeType: 'image/avif' }]
      }
    };
    const merged = assetStore.mergeCanonicalAsset(publicAsset, privateAsset);
    assert.equal(merged.visibility, 'public');
    assert.equal(merged.variants.preview, undefined);
    assert.equal(merged.variants.alternates, undefined);
    assert.equal(assetStore.isPrivateTierUrl(`${privateBase}/avif.avif`), true);
    assert.equal(assetStore.isPrivateTierUrl(`${baseUrl}/media/sha-avif.avif`), false);

    const later = assetStore.mergeCanonicalAsset(merged, {
      ...publicAsset,
      variants: { ...publicAsset.variants, alternates: [{ url: `${baseUrl}/media/sha-avif.avif`, mimeType: 'image/avif' }] }
    });
    assert.deepEqual(later.variants.alternates?.map((item) => item.url), [`${baseUrl}/media/sha-avif.avif`]);
  });
});

describe('no private store (default)', () => {
  test('a pod upload that states no visibility stays public (older pods keep working)', async () => {
    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: undefined });
    const payload = await runImage({ sourceUrl: 'https://pod.example/carol/data/files/c.png', visibility: '' });
    assert.equal(payload.visibility, 'public');
    assert.notEqual(payload.canonicalUrl, 'https://pod.example/carol/data/files/c.png');
    assert.ok(payload.canonicalUrl.startsWith(`${baseUrl}/media/`), 'served from the public tier');
  });

  test('private media is not uploaded anywhere; the pod URL stays canonical', async () => {
    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: undefined });
    const privateDir = path.join(tmpDir, 'objects', 'objects', 'private');
    const entriesBefore = existsSync(privateDir) ? (await readdir(privateDir)).length : 0;

    const payload = await runImage({ sourceUrl: 'https://pod.example/bob/data/files/b.png' });
    assert.equal(payload.visibility, 'private');
    assert.equal(payload.canonicalUrl, 'https://pod.example/bob/data/files/b.png');
    assert.equal(payload.previewUrl, '');
    assert.equal(payload.thumbnailUrl, '');
    const entriesAfter = existsSync(privateDir) ? (await readdir(privateDir)).length : 0;
    assert.equal(entriesAfter, entriesBefore, 'nothing new under private/');

    const signedRoute = await fetch(`${baseUrl}/media/_s/1/${'a'.repeat(43)}/private/${'0'.repeat(64)}/original.webp`);
    assert.equal(signedRoute.status, 404, 'signed route is off without a store');
  });

  test('the process worker re-reads a private source from the pod instead of a bucket', async () => {
    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: undefined });
    podRequests.length = 0;
    const payload = await runImage({ bytesBase64: '', refetchFromPod: 'true' });
    assert.equal(payload.visibility, 'private');
    assert.equal(podRequests.length, 1);
    assert.equal(podRequests[0].authorization, `Bearer ${POD_TOKEN}`);
    assert.deepEqual(JSON.parse(podRequests[0].body), { sourceUrl: 'https://pod.example/alice/data/files/photo.png' });
  });
});

describe('configuration guard', () => {
  test('refuses private stores that would publish or share the public bucket', () => {
    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: 's3', MEDIA_PRIVATE_S3_BUCKET: 'private-media', MEDIA_PRIVATE_S3_ENDPOINT: 'https://s3.filebase.com' });
    assert.throws(() => filebaseClient.assertPrivateMediaConfig(), /public IPFS DHT/);

    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: 's3', MEDIA_PRIVATE_S3_BUCKET: 'private-media', MEDIA_PRIVATE_S3_ENDPOINT: 'https://s3.filebase.com', MEDIA_PRIVATE_ALLOW_IPFS_PROVIDER: 'true' });
    assert.doesNotThrow(() => filebaseClient.assertPrivateMediaConfig());

    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: 's3', S3_ENDPOINT: 'https://r2.example.com', S3_BUCKET: 'media', MEDIA_PRIVATE_S3_BUCKET: 'media' });
    assert.throws(() => filebaseClient.assertPrivateMediaConfig(), /must not be the public media bucket/);

    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: 's3' });
    assert.throws(() => filebaseClient.assertPrivateMediaConfig(), /MEDIA_PRIVATE_S3_BUCKET is required/);

    setEnv({ ...baseEnv(), MEDIA_URL_SIGNING_SECRET: 'short' });
    assert.throws(() => filebaseClient.assertPrivateMediaConfig(), /MEDIA_URL_SIGNING_SECRET/);

    setEnv({ ...baseEnv(), MEDIA_PRIVATE_STORE: 's3', MEDIA_PRIVATE_S3_BUCKET: 'private-media', MEDIA_PRIVATE_S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com' });
    assert.doesNotThrow(() => filebaseClient.assertPrivateMediaConfig());
  });
});

