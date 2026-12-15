/**
 * Exposure test for media uploaded to a pod whose audience is not public.
 *
 * It drives the real image worker handler (queue I/O is mocked) with a
 * pod-sourced upload, takes the canonical URL the pipeline would hand to the
 * pod, and fetches it from the real local delivery handler with no credentials.
 *
 * Media of a followers-only or direct post must not be readable by an
 * anonymous request. Before the private-media tier existed this test failed:
 * the pipeline stored the processed image at `${sha256}.webp` and served it to
 * anyone with `Cache-Control: public, max-age=31536000, immutable`.
 */
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
  'base64'
);

type Handler = (message: Record<string, string>) => Promise<void>;

let tmpDir = '';
let server: Server | undefined;
let baseUrl = '';
const enqueued: Array<{ stream: string; payload: Record<string, string> }> = [];
let imageHandler: Handler | undefined;

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-exposure-'));

  // Configure a self-contained file-backed object store before any source module loads.
  process.env.MEDIA_OBJECT_STORE_BACKEND = 'file';
  process.env.MEDIA_DATA_DIR = tmpDir;
  process.env.MEDIA_OBJECT_ROOT = path.join(tmpDir, 'objects');
  process.env.ASSET_STORE_BACKEND = 'file';
  process.env.MEDIA_URL_SIGNING_SECRET = 'test-signing-secret-0123456789abcdef';
  process.env.MEDIA_PRIVATE_STORE = 'local';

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

  const { handleLocalMediaDelivery } = await import('../src/server/localMediaDelivery.ts');
  server = createServer((req, res) => {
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
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  process.env.MEDIA_OBJECT_PUBLIC_BASE_URL = `${baseUrl}/media`;
  process.env.MEDIA_PRIVATE_BASE_URL = `${baseUrl}/media`;
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();

  await import('../src/workers/processImageWorker.ts');
  assert.ok(imageHandler, 'image worker registered a handler');
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  await rm(tmpDir, { recursive: true, force: true });
});

test('media uploaded to a pod is not readable anonymously before a public post attaches it', async () => {
  enqueued.length = 0;
  await imageHandler!({
    traceId: 'exposure-trace',
    ownerId: 'https://pod.example/alice',
    sourceUrl: 'https://pod.example/alice/data/files/photo.png',
    sourceResolver: 'activitypods-file',
    visibility: 'private',
    alt: '',
    contentWarning: '',
    isSensitive: 'false',
    mimeType: 'image/png',
    bytesBase64: PNG_1X1.toString('base64'),
    signals: '[]'
  });

  const finalize = enqueued.find((entry) => entry.stream.includes('finalize'));
  assert.ok(finalize, 'worker enqueued a finalize message');
  const urls = [finalize.payload.canonicalUrl, finalize.payload.previewUrl, finalize.payload.thumbnailUrl]
    .filter((value): value is string => Boolean(value))
    .filter((value) => value.startsWith(baseUrl));
  assert.ok(urls.length > 0, 'pipeline produced at least one delivery URL on this server');

  for (const url of urls) {
    const response = await fetch(url);
    assert.notEqual(response.status, 200, `anonymous GET of ${new URL(url).pathname} must not succeed`);
    const cacheControl = response.headers.get('cache-control') || '';
    assert.ok(!/\bpublic\b/.test(cacheControl), `response must not be publicly cacheable (${cacheControl})`);
  }
});

test('a private object cannot be read unsigned by re-spelling its path', async () => {
  enqueued.length = 0;
  await imageHandler!({
    traceId: 'exposure-trace-2',
    ownerId: 'https://pod.example/alice',
    sourceUrl: 'https://pod.example/alice/data/files/photo2.png',
    sourceResolver: 'activitypods-file',
    visibility: 'private',
    alt: '',
    contentWarning: '',
    isSensitive: 'false',
    mimeType: 'image/png',
    bytesBase64: PNG_1X1.toString('base64'),
    signals: '[]'
  });
  const finalize = enqueued.find((entry) => entry.stream.includes('finalize'));
  const signed = [finalize!.payload.canonicalUrl, finalize!.payload.previewUrl, finalize!.payload.thumbnailUrl]
    .filter((value): value is string => typeof value === 'string' && value.startsWith(baseUrl));
  assert.ok(signed.length > 0);
  for (const url of signed) {
    const key = /\/media\/(?:_s\/[^/]+\/[^/]+\/)?(private\/.+)$/.exec(new URL(url).pathname)?.[1];
    assert.ok(key, `private path expected, got ${url}`);
    const rest = key.slice('private/'.length);
    for (const path of [
      `/media//${key}`,
      `/media/%2F${key}`,
      `/media/%2f${key}`,
      `/media/private%5C${rest.replace(/\//g, '%5C')}`,
      `/media/./${key}`,
      `/media/public/../${key}`
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.notEqual(response.status, 200, `unsigned ${path} must not be served`);
    }
  }
});
