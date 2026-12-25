/** Uploads pass through a scratch file, not through memory: limits, clean-up, hand-over and the location check hold there too. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http, { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TOKEN = 'internal-token-for-tests';
const LIMIT = 12 * 1024 * 1024;
const auth = { authorization: `Bearer ${TOKEN}` };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let tmpDir = '';
let server: Server;
let baseUrl = '';

/** An MP4 by its first box; the rest is filler. */
function mp4(size: number, fill = 0): Buffer {
  const bytes = Buffer.alloc(size, fill);
  Buffer.from([0, 0, 0, 24, ...Buffer.from('ftypisom'), 0, 0, 2, 0, ...Buffer.from('isomiso2')]).copy(bytes);
  return bytes;
}

const scratch = async () => (await readdir(path.join(tmpDir, 'scratch')).catch(() => [])) as string[];

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'blob-spooling-'));
  Object.assign(process.env, {
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_DATA_DIR: tmpDir,
    MEDIA_OBJECT_ROOT: path.join(tmpDir, 'objects'),
    MEDIA_PRIVATE_STORE: 'local',
    MEDIA_URL_SIGNING_SECRET: 's'.repeat(40),
    WORKER_SCRATCH_DIR: path.join(tmpDir, 'scratch'),
    INTERNAL_BEARER_TOKEN: TOKEN,
    MEDIA_BLOB_MAX_BYTES: String(LIMIT)
  });
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();
  const { handleInternalBlobs } = await import('../src/server/internalBlobs.ts');
  server = createServer((req, res) => void handleInternalBlobs(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

beforeEach(async () => assert.deepEqual(await scratch(), []));

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(tmpDir, { recursive: true, force: true });
});

test('a large temporary upload is stored, published and read back byte for byte, leaving no scratch files', async () => {
  const bytes = mp4(10 * 1024 * 1024, 9);
  const url = `${baseUrl}/internal/blobs/${sha(bytes)}`;
  const put = await fetch(url, { method: 'PUT', headers: { ...auth, 'content-type': 'video/mp4', 'x-blob-state': 'temporary' }, body: bytes });
  assert.equal(put.status, 200);
  const stored = await put.json() as { temporary?: boolean; size: number };
  assert.deepEqual([stored.temporary, stored.size], [true, bytes.length]);
  assert.equal((await fetch(`${url}/publish?mimeType=video/mp4`, { method: 'POST', headers: auth })).status, 200);
  const meta = await (await fetch(`${url}/meta?mimeType=video/mp4`, { headers: auth })).json() as { temporary?: boolean };
  assert.equal(meta.temporary, undefined);
  const get = await fetch(`${url}?mimeType=video/mp4`, { headers: auth });
  assert.equal(sha(Buffer.from(await get.arrayBuffer())), sha(bytes));
  assert.deepEqual(await scratch(), []);
});

test('a body of undeclared size is refused at the limit, and one cut short is not stored', async () => {
  const digest = 'a'.repeat(64);
  const status = await new Promise<number>((resolve, reject) => {
    const request = http.request(`${baseUrl}/internal/blobs/${digest}`, { method: 'PUT', headers: { ...auth, 'content-type': 'video/mp4', 'transfer-encoding': 'chunked' } }, (response) => {
      resolve(response.statusCode!);
      request.destroy();
    });
    request.on('error', reject);
    request.write(mp4(LIMIT + 1));
  });
  assert.equal(status, 413);

  const bytes = mp4(2_000_000);
  await new Promise<void>((resolve) => {
    const request = http.request(`${baseUrl}/internal/blobs/${sha(bytes)}`, { method: 'PUT', headers: { ...auth, 'content-type': 'video/mp4', 'content-length': bytes.length } });
    request.on('error', () => resolve());
    request.write(bytes.subarray(0, 1_000_000), () => setTimeout(() => request.destroy(new Error('gone')), 50));
  });
  for (let tries = 0; tries < 50 && (await scratch()).length > 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await scratch(), []);
  assert.equal((await fetch(`${baseUrl}/internal/blobs/${sha(bytes)}/meta?mimeType=video/mp4`, { headers: auth })).status, 404);
});

test('a location is found in a video on disk wherever it stands, also across two chunks', async () => {
  const { hasLocationMetadata, hasLocationMetadataInFile } = await import('../src/processing/locationMetadata.ts');
  const file = path.join(tmpDir, 'video.mp4');
  const marker = Buffer.from('com.apple.quicktime.location.ISO6709');
  const chunk = 1024 * 1024;
  for (const at of [100, chunk - 1, chunk - 20, chunk - marker.length, chunk, 2 * chunk - 1, 3 * chunk - marker.length]) {
    const bytes = mp4(3 * chunk);
    marker.copy(bytes, at);
    await writeFile(file, bytes);
    assert.equal(await hasLocationMetadataInFile(file, 'video/mp4'), true, `marker at ${at}`);
  }
  const clean = mp4(3 * chunk);
  await writeFile(file, clean);
  assert.equal(await hasLocationMetadataInFile(file, 'video/mp4'), false);
  assert.equal(await hasLocationMetadata(clean, 'video/mp4'), false);
});

test('a video over 120 frames per second is refused before it is stored', async () => {
  const { getFfmpegPath } = await import('../src/utils/videoTooling.ts');
  const video = (rate: number) => {
    const file = path.join(tmpDir, `${rate}.mp4`);
    execFileSync(getFfmpegPath()!, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=64x64:rate=${rate}`, '-t', '0.5', '-pix_fmt', 'yuv420p', file]);
    return readFile(file);
  };
  const put = async (bytes: Buffer) => fetch(`${baseUrl}/internal/blobs/${sha(bytes)}`, {
    method: 'PUT', headers: { ...auth, 'content-type': 'video/mp4', 'x-blob-state': 'temporary' }, body: new Uint8Array(bytes)
  });
  assert.equal((await put(await video(120))).status, 200);
  const refused = await put(await video(240));
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { error: 'video-over-limits', message: 'Video has more than 120 frames per second' });
});
