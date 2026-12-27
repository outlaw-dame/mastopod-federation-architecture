/** Captions: the pipeline reads a Pod's own file, hands only its sound to the captions service and passes the answer on. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TOKEN = 'internal-token-for-tests';
const ID = '5f0c2a52-6c1c-4d7e-9a43-0f6f3e1c2b7a';
const job = { id: ID, status: 'waiting', progress: 0, language: 'pt', model: 'parakeet', vtt: null };
const files = new Map<string, Buffer>();
const received: { url?: string; authorization?: string; bytes: Buffer }[] = [];
let answer: { status: number; body: unknown } = { status: 202, body: job };
let tmpDir = '';
let baseUrl = '';
const servers: Server[] = [];

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function bodyOf(request: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part);
  return Buffer.concat(parts);
}

before(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'captions-'));
  const service = await listen(async (request, response) => {
    received.push({ url: request.url, authorization: request.headers.authorization, bytes: await bodyOf(request) });
    response.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
  });
  const pod = await listen(async (request, response) => {
    const { sourceUrl } = JSON.parse((await bodyOf(request)).toString()) as { sourceUrl: string };
    const file = files.get(sourceUrl);
    if (!file) return void response.writeHead(404).end();
    response.writeHead(200, { 'content-type': sourceUrl.endsWith('.wav') ? 'audio/wav' : 'video/mp4' }).end(file);
  });
  Object.assign(process.env, {
    INTERNAL_BEARER_TOKEN: TOKEN,
    WORKER_SCRATCH_DIR: path.join(tmpDir, 'scratch'),
    ACTIVITYPODS_MEDIA_SOURCE_BASE_URL: pod,
    ACTIVITYPODS_MEDIA_SOURCE_TOKEN: 'pod-token',
    CAPTIONS_SERVICE_URL: service,
    CAPTIONS_SERVICE_TOKEN: 'captions-token',
    CAPTIONS_MAX_SECONDS: '3'
  });
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();
  const { getFfmpegPath } = await import('../src/utils/videoTooling.ts');
  const make = async (name: string, args: string[]) => {
    const file = path.join(tmpDir, name);
    execFileSync(getFfmpegPath()!, ['-v', 'error', '-y', ...args, file]);
    files.set(`https://pod.example/alice/data/${name}`, await readFile(file));
  };
  const picture = ['-f', 'lavfi', '-i', 'color=black:s=64x64:r=10:d=2'];
  const tone = (seconds: number) => ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`];
  await make('spoken.mp4', [...picture, ...tone(2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  await make('silent.mp4', [...picture, '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
  await make('long.wav', tone(6));
  const { handleMediaRoutes } = await import('../src/server/mediaRoutes.ts');
  baseUrl = await listen(async (request, response) => {
    if (!(await handleMediaRoutes(request, response))) response.writeHead(404).end();
  });
});

beforeEach(() => {
  received.length = 0;
  answer = { status: 202, body: job };
});

after(async () => {
  for (const server of servers) server.close();
  await rm(tmpDir, { recursive: true, force: true });
});

const ask = (address: string, body?: unknown, token = TOKEN) => fetch(`${baseUrl}${address}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});

test('hands the sound of a Pod video over and answers with the job', async () => {
  const response = await ask('/internal/captions', { sourceUrl: 'https://pod.example/alice/data/spoken.mp4', language: 'pt-BR' });
  assert.equal(response.status, 202);
  // Only what the Pod needs: not the model's name.
  assert.deepEqual(await response.json(), { id: ID, status: 'waiting', progress: 0, language: 'pt', vtt: null });
  assert.equal(received[0]?.url, '/v1/captions?language=pt-BR');
  assert.equal(received[0]?.authorization, 'Bearer captions-token');
  // Two seconds of 16 kHz 16-bit mono.
  assert.ok(Math.abs(received[0]!.bytes.length - 64_000) < 6_000, String(received[0]!.bytes.length));
  // The files go right after the answer.
  const left = () => readdir(path.join(tmpDir, 'scratch')).catch(() => []);
  for (let tries = 0; tries < 50 && (await left()).length; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(await left(), []);
});

test('says why a file gets no captions', async () => {
  const post = (sourceUrl: string) => ask('/internal/captions', { sourceUrl });
  const silent = await post('https://pod.example/alice/data/silent.mp4');
  assert.deepEqual([silent.status, await silent.json()], [422, { error: 'no-sound' }]);
  assert.equal((await post('https://pod.example/alice/data/missing.mp4')).status, 404);
  assert.equal((await post('not an address')).status, 400);
  assert.equal(received.length, 0);
  answer = { status: 413, body: { error: 'too_long' } };
  const long = await post('https://pod.example/alice/data/long.wav');
  assert.deepEqual([long.status, await long.json()], [422, { error: 'too-long' }]);
  // Never more than the service takes, plus the second that tells it is longer.
  assert.equal(received[0]!.bytes.length, 4 * 32_000);
  answer = { status: 503, body: { error: 'busy' } };
  const busy = await post('https://pod.example/alice/data/spoken.mp4');
  assert.deepEqual([busy.status, await busy.json()], [503, { error: 'busy' }]);
});

test('passes on how far the captions are, and keeps everyone else out', async () => {
  answer = { status: 200, body: { ...job, status: 'done', progress: 1, vtt: 'WEBVTT\n' } };
  const done = await ask(`/internal/captions/${ID}`);
  assert.deepEqual([done.status, ((await done.json()) as { vtt: string }).vtt], [200, 'WEBVTT\n']);
  assert.equal((await ask('/internal/captions/../blobs')).status === 200, false);
  assert.equal((await ask(`/internal/captions/${ID}`, undefined, 'wrong-token')).status, 401);
  answer = { status: 401, body: { error: 'unauthorized' } };
  assert.equal((await ask(`/internal/captions/${ID}`)).status, 503);
});
