/**
 * Internal blob API used by the fedify sidecar's ATProto blob store: bytes are
 * verified against the SHA-256 in the path and stored once at the same key the
 * pipeline uses for its own originals.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';

const TOKEN = 'internal-token-for-tests';
let tmpDir = '';
let server: Server | undefined;
let baseUrl = '';

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-blobs-'));
  Object.assign(process.env, {
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_DATA_DIR: tmpDir,
    MEDIA_OBJECT_ROOT: path.join(tmpDir, 'objects'),
    INTERNAL_BEARER_TOKEN: TOKEN,
    MEDIA_BLOB_MAX_BYTES: '1024'
  });
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();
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

const auth = { authorization: `Bearer ${TOKEN}` };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('stores verified bytes at <sha256>.<ext> and returns them', async () => {
  const bytes = Buffer.from('RIFF....WEBPVP8 fake image bytes');
  const digest = sha(bytes);
  const put = await fetch(`${baseUrl}/internal/blobs/${digest}`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'image/webp', 'x-content-sha256': digest },
    body: bytes
  });
  assert.equal(put.status, 200);
  const body = await put.json() as { sha256: string; size: number; key: string };
  assert.deepEqual({ sha256: body.sha256, size: body.size, key: body.key }, { sha256: digest, size: bytes.length, key: `${digest}.webp` });
  const objectPath = path.join(tmpDir, 'objects', 'objects', `${digest}.webp`);
  const firstWrite = (await stat(objectPath)).mtimeMs;

  await new Promise((resolve) => setTimeout(resolve, 20));
  const again = await fetch(`${baseUrl}/internal/blobs/${digest}`, {
    method: 'PUT',
    headers: { ...auth, 'content-type': 'image/webp' },
    body: bytes
  });
  assert.equal(again.status, 200);
  assert.equal((await stat(objectPath)).mtimeMs, firstWrite, 'the second upload of the same bytes is not rewritten');

  const get = await fetch(`${baseUrl}/internal/blobs/${digest}?mimeType=image/webp`, { headers: auth });
  assert.equal(get.status, 200);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), bytes);
});

test('refuses wrong digests, oversized bodies, other types and missing auth', async () => {
  const bytes = Buffer.from('payload');
  const wrong = 'f'.repeat(64);
  const mismatch = await fetch(`${baseUrl}/internal/blobs/${wrong}`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: bytes
  });
  assert.equal(mismatch.status, 400);

  const big = Buffer.alloc(2048, 1);
  const tooBig = await fetch(`${baseUrl}/internal/blobs/${sha(big)}`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body: big
  });
  assert.equal(tooBig.status, 413);

  const html = await fetch(`${baseUrl}/internal/blobs/${sha(bytes)}`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'text/html' }, body: bytes
  });
  assert.equal(html.status, 415);

  const anonymous = await fetch(`${baseUrl}/internal/blobs/${sha(bytes)}?mimeType=image/png`);
  assert.equal(anonymous.status, 401);

  const missing = await fetch(`${baseUrl}/internal/blobs/${'0'.repeat(64)}?mimeType=image/png`, { headers: auth });
  assert.equal(missing.status, 404);
});

test('script-capable or unrecognised bytes are never stored, whatever type is declared', async () => {
  const cases: Array<[string, Buffer]> = [
    ['image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['image/png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')],
    ['image/jpeg', Buffer.from('<!doctype html><script>alert(1)</script>')],
    ['video/mp4', Buffer.from('just some text that is not a video')]
  ];
  for (const [declared, bytes] of cases) {
    const digest = sha(bytes);
    const put = await fetch(`${baseUrl}/internal/blobs/${digest}`, {
      method: 'PUT',
      headers: { ...auth, 'content-type': declared, 'x-content-sha256': digest },
      body: bytes
    });
    assert.equal(put.status, 415, `${declared} carrying ${bytes.subarray(0, 12).toString()} must be refused`);
  }
});
