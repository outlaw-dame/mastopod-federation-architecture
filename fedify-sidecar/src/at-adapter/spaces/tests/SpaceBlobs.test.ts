import { describe, expect, it, vi } from 'vitest';
import { DefaultAtBlobStore } from '../../blob/AtBlobStore.js';
import { AtBlobLifecycle, MemoryBlobLifecycleIndex } from '../../blob/AtBlobLifecycle.js';
import { AtSpaceXrpc } from '../AtSpaceXrpc.js';
import { createSpaceBlobs } from '../SpaceBlobStore.js';

// Blobs in space records: validated like a public record's, held privately, served only by space.getBlob.

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const ACCOUNT = 'http://localhost:3000/alice';
const SPACE = `at:space/did:plc:zyxwvutsrqponmlkjihgfedc/com.example.group/self`;
const SESSION = { canonicalAccountId: ACCOUNT, did: DID, handle: 'alice.example.org', scope: 'full' } as never;
const COMMIT = { ver: 1, repo: DID, space: SPACE, rev: '3l3qo2vutsw2b', data: 'AAEC' };
const binding = { atprotoDid: DID, status: 'active' };

function setup(withBlobs = true) {
  const store = new DefaultAtBlobStore();
  const lifecycle = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex(), {
    janitor: { deleteIfUnused: vi.fn(async () => undefined) },
  });
  // The Pod: which blobs the account's space records reference.
  const referenced = new Map<string, string>();
  const podRepo = {
    spaceCall: vi.fn(async (_did: string, method: string, input: Record<string, unknown>) => {
      if (method === 'spaceApplyWrites') {
        const held: string[] = [];
        const released: string[] = [];
        for (const write of input['writes'] as Array<Record<string, unknown>>) {
          const key = `${write['collection']}/${write['rkey']}`;
          const before = referenced.get(key);
          const cid = (write['value'] as { image?: { ref: { $link: string } } } | undefined)?.image?.ref.$link;
          if (write['action'] === 'delete' || !cid) {
            referenced.delete(key);
            if (before) released.push(before);
          } else {
            referenced.set(key, cid);
            held.push(cid);
          }
        }
        return { commit: COMMIT, results: [], blobs: { held, released } };
      }
      if (method === 'spaceHasBlob') return { referenced: [...referenced.values()].includes(input['cid'] as string) };
      if (method === 'spaceListBlobs') return { cids: [...new Set(referenced.values())] };
      return {};
    }),
  };
  const xrpc = new AtSpaceXrpc({
    podRepo: podRepo as never,
    ...(withBlobs ? { blobs: createSpaceBlobs(lifecycle, store) } : {}),
    identityRepo: { getByCanonicalAccountId: async () => binding as never, getByAtprotoDid: async () => binding as never },
    notifier: { notify: vi.fn(async () => 'sent' as const) },
  });
  return { xrpc, lifecycle, podRepo };
}

const withImage = (cid: string, size: number) => ({
  $type: 'com.example.photo',
  image: { $type: 'blob', ref: { $link: cid }, mimeType: 'image/png', size },
});
const create = (xrpc: AtSpaceXrpc, record: unknown, rkey = 'a') =>
  xrpc.handle('/xrpc/com.atproto.space.createRecord', { repo: DID, space: SPACE, collection: 'com.example.photo', rkey, record }, SESSION);
const getBlob = (xrpc: AtSpaceXrpc, cid: string) =>
  xrpc.handle('/xrpc/com.atproto.space.getBlob', { repo: DID, space: SPACE, cid }, SESSION);

describe('blobs in space records', () => {
  it('needs the blob uploaded by the account, then keeps it private and serves it only to the space', async () => {
    const { xrpc, lifecycle, podRepo } = setup();
    const missing = 'bafkreibme22gw2h7y2h7tg2fhqotaqjucnbc24deqo72b6mkl2egezxhvy';
    expect(await create(xrpc, withImage(missing, 3))).toMatchObject({ status: 400, body: { error: 'BlobNotFound' } });

    const blob = await lifecycle.putTemporary(DID, new TextEncoder().encode('png bytes'), 'image/png');
    const cid = blob.ref.$link;
    expect(await create(xrpc, withImage(cid, blob.size))).toMatchObject({ status: 200 });
    expect(podRepo.spaceCall.mock.calls.find(([, m]) => m === 'spaceApplyWrites')?.[2]).toMatchObject({ allowBlobs: true });
    expect(await lifecycle.access(DID, cid)).toBe('not-found'); // never through sync.getBlob or the CDN

    const served = await getBlob(xrpc, cid);
    expect(served).toMatchObject({
      status: 200,
      headers: {
        'content-type': 'image/png',
        'content-disposition': `attachment; filename="${cid}"`,
        'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
      },
    });
    expect(Buffer.from(served.body as Buffer).toString()).toBe('png bytes');
    expect(await xrpc.handle('/xrpc/com.atproto.space.listBlobs', { repo: DID, space: SPACE }, SESSION)).toMatchObject({
      status: 200,
      body: { cids: [cid] },
    });

    await xrpc.handle('/xrpc/com.atproto.space.deleteRecord', { repo: DID, space: SPACE, collection: 'com.example.photo', rkey: 'a' }, SESSION);
    expect(await getBlob(xrpc, cid)).toMatchObject({ status: 400, body: { error: 'BlobNotFound' } });
    expect(await lifecycle.spaceAccess(DID, cid)).toBe('not-found');
  });

  it('a blob no record of the space references is not disclosed', async () => {
    const { xrpc, lifecycle } = setup();
    const blob = await lifecycle.putTemporary(DID, new TextEncoder().encode('elsewhere'), 'image/png');
    expect(await getBlob(xrpc, blob.ref.$link)).toMatchObject({ status: 400, body: { error: 'BlobNotFound' } });
  });

  it('without a blob store, records with blobs are refused', async () => {
    const { xrpc } = setup(false);
    expect(await create(xrpc, withImage('bafkreibme22gw2h7y2h7tg2fhqotaqjucnbc24deqo72b6mkl2egezxhvy', 3))).toMatchObject({
      status: 400,
      body: { error: 'SpaceBlobsNotSupported' },
    });
  });
});
