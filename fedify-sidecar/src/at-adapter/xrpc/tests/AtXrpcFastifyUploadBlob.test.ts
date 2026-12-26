/**
 * uploadBlob over a real Fastify server: the body goes to disk as it arrives, never before the caller is
 * authenticated, and its file is removed whatever happens.
 */
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import { DefaultAtXrpcServer } from '../AtXrpcServer.js';
import { DefaultAtBlobStore, type AtBlobStore } from '../../blob/AtBlobStore.js';
import { AtBlobLifecycle, MemoryBlobLifecycleIndex } from '../../blob/AtBlobLifecycle.js';
import { rawBlobCidFromBytes } from '../../blob/BlobCid.js';
import { isSpooledBlob } from '../../blob/SpooledBlob.js';

const DID = 'did:plc:alicealicealicealiceaaaa';
const LIMIT = 4 * 1024 * 1024;
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start(store: AtBlobStore = new DefaultAtBlobStore()): Promise<URL> {
  const xrpcServer = new DefaultAtXrpcServer({
    blobStore: store,
    blobLifecycle: new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex()),
    uploadBlobMaxBytes: LIMIT,
    handleResolutionReader: { resolveRepoInput: async (did: string) => ({ did, handle: 'alice.test' }) },
  } as never);
  app = Fastify({ logger: false, bodyLimit: 1024 });
  registerAtXrpcRoutes(app, {
    xrpcServer,
    sessionService: {
      verifyAccessToken: async (token: string) => (token === 'good' ? { did: DID, canonicalAccountId: 'acct', handle: 'alice.test' } : null),
    },
  } as never);
  return new URL(`${await app.listen({ port: 0, host: '127.0.0.1' })}/xrpc/com.atproto.repo.uploadBlob`);
}

function post(url: URL, headers: http.OutgoingHttpHeaders, write: (request: http.ClientRequest) => void): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: 'POST', headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()) });
        request.destroy();
      });
    });
    request.on('error', reject);
    write(request);
  });
}

const leftovers = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('at-blob-upload-'));
const auth = { authorization: 'Bearer good', 'content-type': 'video/mp4' };

describe('uploadBlob over Fastify', () => {
  it('stores a body larger than the server-wide body limit from a file, and removes the file', async () => {
    const inner = new DefaultAtBlobStore();
    let spooled = false;
    const store = Object.assign(Object.create(inner) as AtBlobStore, {
      putBlob: (did: string, source: never, mime: string) => {
        spooled = isSpooledBlob(source);
        return inner.putBlob(did, source, mime);
      },
    });
    const bytes = Buffer.alloc(3 * 1024 * 1024, 5);
    const before = await leftovers();
    const result = await post(await start(store), { ...auth, 'content-length': bytes.length }, (request) => request.end(bytes));
    expect(result).toMatchObject({ status: 200, body: { blob: { ref: { $link: rawBlobCidFromBytes(bytes) }, size: bytes.length, mimeType: 'video/mp4' } } });
    expect(spooled).toBe(true);
    const stored = await inner.getBlob(DID, rawBlobCidFromBytes(bytes));
    expect(createHash('sha256').update(stored!).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await leftovers()).toEqual(before);
  });

  it('refuses an unauthenticated caller, and a declared size over the limit, before the body arrives', async () => {
    const url = await start();
    // Only the headers are sent: an answer means nothing waited for the body.
    const anonymous = await post(url, { ...auth, authorization: 'Bearer bad', 'content-length': LIMIT }, (request) => request.flushHeaders());
    expect(anonymous.status).toBe(401);
    const tooBig = await post(url, { ...auth, 'content-length': LIMIT + 1 }, (request) => request.flushHeaders());
    expect(tooBig).toMatchObject({ status: 413, body: { error: 'PayloadTooLarge' } });
  });

  it('stops a body of undeclared size at the limit, and refuses an empty one', async () => {
    const url = await start();
    const before = await leftovers();
    const tooBig = await post(url, { ...auth, 'transfer-encoding': 'chunked' }, (request) => request.write(Buffer.alloc(LIMIT + 1)));
    expect(tooBig).toMatchObject({ status: 413, body: { error: 'PayloadTooLarge' } });
    const empty = await post(url, { ...auth, 'transfer-encoding': 'chunked' }, (request) => request.end());
    expect(empty.status).toBe(400);
    expect(await leftovers()).toEqual(before);
  });

  it('removes the file and stores nothing when the caller hangs up halfway', async () => {
    const store = new DefaultAtBlobStore();
    let stored = 0;
    const url = await start(Object.assign(Object.create(store) as AtBlobStore, { putBlob: async () => { stored += 1; throw new Error('unreachable'); } }));
    const before = await leftovers();
    await new Promise<void>((resolve) => {
      const request = http.request(url, { method: 'POST', headers: { ...auth, 'content-length': LIMIT } });
      request.on('error', () => resolve());
      request.write(Buffer.alloc(100_000), () => setTimeout(() => request.destroy(new Error('gone')), 50));
    });
    await expect.poll(leftovers).toEqual(before);
    expect(stored).toBe(0);
  });
});
