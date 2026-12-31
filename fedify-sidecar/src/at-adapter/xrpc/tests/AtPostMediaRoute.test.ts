import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerAtPostMediaRoute } from '../AtPostMediaRoute.js';
import { MediaPipelineAtBlobStore } from '../../blob/AtBlobStore.js';
import { DefaultAtBlobUploadService } from '../../blob/AtBlobUploadService.js';
import { DefaultBlobReferenceMapper } from '../../blob/BlobReferenceMapper.js';

const ALICE = 'https://pod.example/alice';
const FILE = `${ALICE}/data/semapps/file/1`;
const DID = 'did:plc:alice';
const SHA = 'ab'.repeat(32);

function build(answer: () => Response) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const values = new Map<string, string>();
  const store = new MediaPipelineAtBlobStore({
    baseUrl: 'http://pipeline.internal', bearerToken: 'internal', retries: 0,
    index: { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => { values.set(key, value); }, del: async (key: string) => { values.delete(key); } },
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return answer();
    }) as typeof fetch,
  } as never);
  const lifecycle = { trackTemporary: vi.fn(async () => undefined) };
  const app = Fastify();
  registerAtPostMediaRoute(app, {
    token: 'secret',
    uploads: new DefaultAtBlobUploadService(store, new DefaultBlobReferenceMapper(), lifecycle as never),
    getIdentity: async (id) => id === ALICE ? { atprotoDid: DID, atprotoSource: 'local' } as never : null,
  });
  return { app, calls, lifecycle, ask: (payload: object, token = 'secret') => app.inject({ method: 'POST', url: '/api/internal/atproto/media', headers: { authorization: `Bearer ${token}` }, payload }) };
}
const json = (body: object, status = 200) => () => new Response(JSON.stringify(body), { status });

describe('POST /api/internal/atproto/media', () => {
  it("answers a Pod file's blob with its size, held as temporary for the account", async () => {
    const { ask, calls, lifecycle } = build(json({ sha256: SHA, size: 9, mimeType: 'video/mp4', width: 120, height: 80, presentation: 'gif' }));
    const response = await ask({ canonicalAccountId: ALICE, url: FILE });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ blob: { $type: 'blob', mimeType: 'video/mp4', size: 9 }, width: 120, height: 80, presentation: 'gif' });
    expect(calls).toEqual([{ url: 'http://pipeline.internal/internal/blobs/prepare-source', body: { sourceUrl: FILE } }]);
    expect(lifecycle.trackTemporary).toHaveBeenCalledWith(expect.objectContaining({ did: DID, mimeType: 'video/mp4' }));
  });

  it("asks for an avatar's own kind of picture", async () => {
    const { ask, calls } = build(json({ sha256: SHA, size: 9, mimeType: 'image/jpeg', width: 80, height: 80 }));
    const response = await ask({ canonicalAccountId: ALICE, url: FILE, avatar: true });
    expect(response.json()).toMatchObject({ blob: { $type: 'blob', mimeType: 'image/jpeg', size: 9 } });
    expect(calls).toEqual([{ url: 'http://pipeline.internal/internal/blobs/prepare-source', body: { sourceUrl: FILE, avatar: true } }]);
  });

  it('refuses other callers, accounts with no Bluesky identity and requests without a file', async () => {
    const { ask, calls } = build(json({}));
    expect((await ask({ canonicalAccountId: ALICE, url: FILE }, 'wrong')).statusCode).toBe(401);
    expect((await ask({ canonicalAccountId: 'https://pod.example/bob', url: FILE })).statusCode).toBe(404);
    for (const url of [undefined, 'file:///etc/passwd', 'x']) expect((await ask({ canonicalAccountId: ALICE, url })).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('says why a file cannot be used', async () => {
    const media = { canonicalAccountId: ALICE, url: FILE };
    expect((await build(json({ error: 'not-found' }, 404)).ask(media)).statusCode).toBe(404);
    const large = await build(json({ error: 'rendition-too-large' }, 422)).ask(media);
    expect([large.statusCode, large.json().error]).toEqual([422, 'TooLarge']);
    expect((await build(json({ error: 'x' }, 500)).ask(media)).statusCode).toBe(502);
  });
});
