/**
 * XRPC goldens for the repository reads, answered from the account's Pod repository shard (a stand-in that speaks
 * the merged activity-pods internal API with real signed commits).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyRepoCar } from '@atproto/repo';
import { buildPodRepoHarness, TEST_DID, TEST_HANDLE, type PodRepoHarness } from '../../tests/support/podRepoHarness.js';

const POST = 'app.bsky.feed.post';
const record = (text: string) => ({
  $type: POST,
  text,
  createdAt: '2026-12-10T12:00:00.000Z',
  langs: ['en'],
  facets: [
    {
      index: { byteStart: 0, byteEnd: 5 },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'hello' }],
    },
  ],
});

describe('repository XRPC reads on the real repository', () => {
  let harness: PodRepoHarness;
  let didKey: string;

  beforeEach(async () => {
    harness = await buildPodRepoHarness({ createRepo: false });
    didKey = (await harness.shard.createRepo(TEST_DID)).didKey;
  });

  afterEach(async () => {
    await harness.close();
  });

  async function seed() {
    const first = await harness.podRepo.applyWrites({
      did: TEST_DID,
      writes: [
        { action: 'create', collection: POST, rkey: '3kaaaaaaaaaa2', value: record('hello one') },
        { action: 'create', collection: POST, rkey: '3kaaaaaaaaaa3', value: record('hello two') },
        { action: 'create', collection: POST, rkey: '3kaaaaaaaaaa4', value: record('hello three') },
        {
          action: 'create',
          collection: 'app.bsky.actor.profile',
          rkey: 'self',
          value: { $type: 'app.bsky.actor.profile', displayName: 'Alice' },
        },
      ],
    });
    return first;
  }

  it('com.atproto.repo.getRecord answers the full record value, its CID and the head revision', async () => {
    const written = await seed();
    const response = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&rkey=3kaaaaaaaaaa3`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      uri: `at://${TEST_DID}/${POST}/3kaaaaaaaaaa3`,
      cid: written.results[1]!.cid,
      value: record('hello two'),
    });
    expect(response.headers['atproto-repo-rev']).toBe(written.commit.rev);

    // By handle too, and pinned to its CID.
    const byHandle = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.getRecord?repo=${TEST_HANDLE}&collection=${POST}&rkey=3kaaaaaaaaaa3&cid=${written.results[1]!.cid}`,
    });
    expect(byHandle.statusCode).toBe(200);
  });

  it('com.atproto.repo.getRecord errors: RecordNotFound, RepoNotFound, InvalidRequest', async () => {
    await seed();
    const missing = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&rkey=3kzzzzzzzzzzz`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'RecordNotFound', message: `Record not found: ${TEST_DID}/${POST}/3kzzzzzzzzzzz` });

    const wrongCid = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&rkey=3kaaaaaaaaaa3&cid=bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
    });
    expect(wrongCid.statusCode).toBe(404);

    const otherRepo = 'did:plc:notherenotherenothereaaa';
    await harness.identityRepo.create({
      ...(await harness.identityRepo.getByAtprotoDid(TEST_DID))!,
      canonicalAccountId: 'https://pods.test/users/bob',
      activityPubActorUri: 'https://pods.test/users/bob',
      webId: 'https://pods.test/users/bob',
      atprotoDid: otherRepo,
      atprotoHandle: 'bob.test.pods',
    });
    const noRepo = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(otherRepo)}&collection=${POST}&rkey=3kaaaaaaaaaa3`,
    });
    expect(noRepo.statusCode).toBe(404);
    expect(noRepo.json()).toEqual({ error: 'RepoNotFound', message: 'Repo not found' });

    const badRkey = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&rkey=bad%2Frkey`,
    });
    expect(badRkey.statusCode).toBe(400);
    expect(badRkey.json()).toMatchObject({ error: 'InvalidRkey' });
  });

  it('com.atproto.repo.listRecords: newest first, reverse, cursor and full values', async () => {
    const written = await seed();
    const page1 = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&limit=2`,
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json()).toEqual({
      records: [
        { uri: `at://${TEST_DID}/${POST}/3kaaaaaaaaaa4`, cid: written.results[2]!.cid, value: record('hello three') },
        { uri: `at://${TEST_DID}/${POST}/3kaaaaaaaaaa3`, cid: written.results[1]!.cid, value: record('hello two') },
      ],
      cursor: '3kaaaaaaaaaa3',
    });
    const page2 = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&limit=2&cursor=3kaaaaaaaaaa3`,
    });
    expect(page2.json()).toEqual({
      records: [{ uri: `at://${TEST_DID}/${POST}/3kaaaaaaaaaa2`, cid: written.results[0]!.cid, value: record('hello one') }],
    });
    const reversed = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(TEST_DID)}&collection=${POST}&reverse=true`,
    });
    expect((reversed.json() as { records: Array<{ uri: string }> }).records.map((r) => r.uri.split('/').pop())).toEqual([
      '3kaaaaaaaaaa2',
      '3kaaaaaaaaaa3',
      '3kaaaaaaaaaa4',
    ]);
  });

  it('com.atproto.repo.describeRepo lists the collections the repository holds', async () => {
    await seed();
    const response = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(TEST_DID)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      did: TEST_DID,
      handle: TEST_HANDLE,
      collections: ['app.bsky.actor.profile', POST],
    });
  });

  it('com.atproto.sync.getLatestCommit answers the signed head', async () => {
    const written = await seed();
    const response = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.sync.getLatestCommit?did=${encodeURIComponent(TEST_DID)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ cid: written.commit.cid, rev: written.commit.rev });
  });

  it('com.atproto.sync.getRepo streams a CAR that verifies against the DID key, and supports since', async () => {
    const written = await seed();
    const full = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(TEST_DID)}`,
    });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-type']).toBe('application/vnd.ipld.car');
    expect(full.headers['atproto-repo-rev']).toBe(written.commit.rev);
    const verified = await verifyRepoCar(new Uint8Array(full.rawPayload), TEST_DID, didKey);
    expect(verified.commit.cid.toString()).toBe(written.commit.cid);
    expect(verified.creates.map((op) => `${op.collection}/${op.rkey}`).sort()).toEqual([
      'app.bsky.actor.profile/self',
      `${POST}/3kaaaaaaaaaa2`,
      `${POST}/3kaaaaaaaaaa3`,
      `${POST}/3kaaaaaaaaaa4`,
    ]);

    const later = await harness.podRepo.applyWrites({
      did: TEST_DID,
      writes: [{ action: 'create', collection: POST, rkey: '3kaaaaaaaaaa5', value: record('hello four') }],
    });
    const diff = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(TEST_DID)}&since=${written.commit.rev}`,
    });
    expect(diff.statusCode).toBe(200);
    expect(diff.headers['atproto-repo-rev']).toBe(later.commit.rev);
    expect(diff.rawPayload.length).toBeLessThan(full.rawPayload.length);
    expect(diff.rawPayload.includes(Buffer.from('hello four'))).toBe(true);
    expect(diff.rawPayload.includes(Buffer.from('hello one'))).toBe(false);

    const badSince = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(TEST_DID)}&since=yesterday`,
    });
    expect(badSince.statusCode).toBe(400);
    expect(badSince.json()).toMatchObject({ error: 'InvalidRequest' });
  });

  it('com.atproto.sync.getRepo is not capped in size', async () => {
    const writes = Array.from({ length: 60 }, (_, n) => ({
      action: 'create' as const,
      collection: POST,
      rkey: `3kbbbbbbbb${'abcdefghij'[Math.floor(n / 10)]}${'abcdefghij'[n % 10]}a`,
      value: record(`${n} ${'z'.repeat(3000)}`),
    }));
    await harness.podRepo.applyWrites({ did: TEST_DID, writes });
    const response = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.sync.getRepo?did=${encodeURIComponent(TEST_DID)}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.length).toBeGreaterThan(128 * 1024);
    const verified = await verifyRepoCar(new Uint8Array(response.rawPayload), TEST_DID, didKey);
    expect(verified.creates).toHaveLength(60);
  });

  it('answers 503 ServiceUnavailable (retryable) while the shard is busy, without internal detail', async () => {
    await seed();
    harness.shard.faults.push({ route: 'describeRepo', status: 503, error: 'RepoBusy', times: 10 });
    const response = await harness.app.inject({
      method: 'GET',
      url: `/xrpc/com.atproto.repo.describeRepo?repo=${encodeURIComponent(TEST_DID)}`,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: 'ServiceUnavailable',
      message: 'Repository is temporarily unavailable; retry the request',
    });
    expect(response.body).not.toContain(harness.shard.url);
    // Retried with backoff before giving up.
    expect(harness.shard.requestsFor('describeRepo')).toHaveLength(3);
  });
});
