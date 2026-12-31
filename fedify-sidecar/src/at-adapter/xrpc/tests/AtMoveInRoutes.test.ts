import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtBlobLifecycle, MemoryBlobLifecycleIndex } from '../../blob/AtBlobLifecycle.js';
import { DefaultAtBlobStore } from '../../blob/AtBlobStore.js';
import { rawBlobCidFromBytes } from '../../blob/BlobCid.js';
import { AtActorPreferencesService, InMemoryAtActorPreferencesStore } from '../../blocks/AtActorPreferencesService.js';
import { PodRepoError } from '../../repo/PodRepoClient.js';
import { registerAtMoveInRoutes } from '../AtMoveInRoutes.js';

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const BASE = '/api/internal/atproto/move-in';
const picture = Buffer.from('a picture');
const cid = rawBlobCidFromBytes(picture);
const uris = [`at://${DID}/app.bsky.feed.post/1`, `at://${DID}/app.bsky.feed.post/2`];
const auth = { authorization: 'Bearer secret' };

describe('taking in an account that moves here', () => {
  let app: ReturnType<typeof Fastify>;
  let lifecycle: AtBlobLifecycle;
  let store: InMemoryAtActorPreferencesStore;
  let active: boolean;
  const publish = vi.fn(async () => undefined);
  const addOldPosts = vi.fn(async () => undefined);

  beforeEach(async () => {
    active = false;
    publish.mockClear();
    lifecycle = new AtBlobLifecycle(new DefaultAtBlobStore(), new MemoryBlobLifecycleIndex(), {
      janitor: { publish, deleteIfUnused: async () => undefined },
    });
    store = new InMemoryAtActorPreferencesStore();
    app = Fastify();
    registerAtMoveInRoutes(app, {
      token: 'secret',
      blobs: lifecycle,
      preferences: new AtActorPreferencesService({
        store,
        identityRepo: { getByCanonicalAccountId: async () => null, getByAtprotoDid: async () => null },
      }),
      repoStatus: async (did) => {
        if (did !== DID) throw new PodRepoError(404, 'RepoNotFound', 'Repository not found');
        return { did, active, ...(active ? {} : { status: 'deactivated' }) };
      },
      maxBlobBytes: 1_000,
      addOldPosts,
    });
    await app.ready();
  });
  afterEach(() => app.close());

  const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `${BASE}/${path}`, headers: auth, payload });
  const put = (body: Buffer, query = `did=${DID}&cid=${cid}`) =>
    app.inject({ method: 'PUT', url: `${BASE}/blob?${query}`, headers: { ...auth, 'content-type': 'image/jpeg' }, payload: body });

  it('names the missing blobs, takes them, and serves them until their last record is gone', async () => {
    const link = { did: DID, blobs: [{ cid, recordUris: uris }, { cid: 'not-a-blob', recordUris: [uris[0]] }] };
    expect((await post('blobs', link)).json()).toEqual({ missing: [cid, 'not-a-blob'] });
    expect((await lifecycle.listMissingBlobs(DID)).blobs).toEqual([{ cid, recordUri: uris[0] }]);

    expect((await put(picture)).statusCode).toBe(200);
    expect(await lifecycle.access(DID, cid)).toBe('ok');
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await post('blobs', link)).json()).toEqual({ missing: ['not-a-blob'] });

    const remove = (uri: string) => lifecycle.applyWrites(DID, [{ action: 'delete', uri, collection: 'app.bsky.feed.post' }]);
    await remove(uris[0]!);
    expect(await lifecycle.access(DID, cid)).toBe('ok');
    await remove(uris[1]!);
    expect(await lifecycle.access(DID, cid)).toBe('not-found');
  });

  it('does not bring back the link of a record that was deleted once the account is active', async () => {
    const link = { did: DID, blobs: [{ cid, recordUris: [uris[0]] }] };
    await post('blobs', link);
    active = true;
    expect((await post('blobs', link)).json()).toEqual({ missing: [cid] });
    await lifecycle.applyWrites(DID, [{ action: 'delete', uri: uris[0]!, collection: 'app.bsky.feed.post' }]);
    expect((await post('blobs', link)).json()).toEqual({ missing: [] });
    expect((await put(picture)).statusCode).toBe(422);
    expect(await lifecycle.access(DID, cid)).toBe('not-found');
  });

  it('refuses other bytes, blobs no record names, and blobs over the limit', async () => {
    expect((await put(picture)).json()).toMatchObject({ error: 'BlobNotFound' });
    await post('blobs', { did: DID, blobs: [{ cid, recordUris: uris }] });
    expect((await put(Buffer.from('other bytes'))).json()).toMatchObject({ error: 'BlobMismatch' });
    expect((await put(Buffer.alloc(1_001))).statusCode).toBe(413);
    expect(await lifecycle.access(DID, cid)).toBe('not-found');
  });

  it('keeps the preferences with adult content off, and only before the account is active', async () => {
    const preferences = [
      { $type: 'app.bsky.actor.defs#adultContentPref', enabled: true },
      { $type: 'app.bsky.actor.defs#labelersPref', labelers: [] },
    ];
    expect((await post('preferences', { did: DID, preferences })).json()).toEqual({ count: 2 });
    expect(await store.get(DID)).toEqual([{ ...preferences[0], enabled: false }, preferences[1]]);
    active = true;
    expect((await post('preferences', { did: DID, preferences: [] })).statusCode).toBe(409);
    expect((await post('forget', { did: DID })).statusCode).toBe(409);
  });

  it('has the old posts put on the fediverse profile, also when the preferences could not be announced', async () => {
    // No binding is known here, so the announcement fails, and the Pod asks again.
    expect((await post('finished', { canonicalAccountId: 'acct-1' })).statusCode).not.toBe(200);
    expect(addOldPosts).toHaveBeenCalledWith('acct-1', { mediaArrived: false });
    await post('finished', { canonicalAccountId: 'acct-1', mediaArrived: true });
    expect(addOldPosts).toHaveBeenLastCalledWith('acct-1', { mediaArrived: true });
  });

  it('forgets a move that was called off', async () => {
    await post('blobs', { did: DID, blobs: [{ cid, recordUris: uris }] });
    await put(picture);
    expect((await post('forget', { did: DID })).statusCode).toBe(200);
    expect(await lifecycle.access(DID, cid)).toBe('not-found');
    expect((await lifecycle.listMissingBlobs(DID)).blobs).toEqual([]);
  });

  it("answers only the Pod, for repositories here and the account's own records", async () => {
    expect((await app.inject({ method: 'POST', url: `${BASE}/blobs`, payload: { did: DID, blobs: [] } })).statusCode).toBe(401);
    expect((await post('blobs', { did: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb', blobs: [] })).statusCode).toBe(404);
    const other = 'at://did:plc:bbbbbbbbbbbbbbbbbbbbbbbb/app.bsky.feed.post/1';
    expect((await post('blobs', { did: DID, blobs: [{ cid, recordUris: [other] }] })).statusCode).toBe(400);
  });
});
