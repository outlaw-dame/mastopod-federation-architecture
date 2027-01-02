/**
 * getBlob over Fastify: a GET can be a 307 to the public copy, and a HEAD keeps the blob's own Content-Length.
 */
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import { DefaultAtXrpcServer } from '../AtXrpcServer.js';
import { DefaultAtBlobStore } from '../../blob/AtBlobStore.js';

const DID = 'did:plc:alicealicealicealiceaaaa';

async function buildApp(publicUrl: (cid: string) => Promise<string | null>) {
  const blobStore = new DefaultAtBlobStore();
  const meta = await blobStore.putBlob(DID, new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3, 4]), 'image/jpeg');
  const xrpcServer = new DefaultAtXrpcServer({
    blobStore,
    handleResolutionReader: { resolveRepoInput: async (did: string) => ({ did, handle: 'alice.test' }) },
    blobPublicUrl: publicUrl,
  } as never);
  const app = Fastify({ logger: false });
  registerAtXrpcRoutes(app, { xrpcServer } as never);
  return { app, meta };
}

describe('getBlob over Fastify', () => {
  it('redirects a GET to the public copy, and answers a HEAD with the blob size without redirecting', async () => {
    const { app, meta } = await buildApp(async (cid) => `https://media.example.com/${cid}.jpg`);
    const url = `/xrpc/com.atproto.sync.getBlob?did=${DID}&cid=${meta.cid}`;

    const get = await app.inject({ method: 'GET', url });
    expect(get.statusCode).toBe(307);
    expect(get.headers.location).toBe(`https://media.example.com/${meta.cid}.jpg`);
    expect(get.headers['cache-control']).toBe('no-store');

    const head = await app.inject({ method: 'HEAD', url });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('7');
    expect(head.headers['content-type']).toBe('image/jpeg');
    expect(head.headers.location).toBeUndefined();
    expect(head.body).toBe('');
    await app.close();
  });

  it('serves the bytes when there is no public copy, and answers a missing blob with an error', async () => {
    const { app, meta } = await buildApp(async () => null);
    const get = await app.inject({ method: 'GET', url: `/xrpc/com.atproto.sync.getBlob?did=${DID}&cid=${meta.cid}` });
    expect(get.statusCode).toBe(200);
    expect(get.rawPayload.byteLength).toBe(7);
    expect(get.headers['content-disposition']).toBe(`attachment; filename="${meta.cid}"`);

    const missing = await app.inject({
      method: 'HEAD',
      url: `/xrpc/com.atproto.sync.getBlob?did=did:plc:bobbobbobbobbobbobbobbbbb&cid=${meta.cid}`,
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });
});
