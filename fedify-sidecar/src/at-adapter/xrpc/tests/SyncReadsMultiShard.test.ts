/**
 * com.atproto.sync.listRepos, getRepoStatus and getRecord against two stand-in repository shards (the Phase 3
 * contract's internal listRepos / getRepoStatus / getRecordProof), with real signed repositories.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyProofs, verifyRecords } from '@atproto/repo';
import { HttpPodRepoClient } from '../../repo/PodRepoClient.js';
import { parsePodRepoShardMap, vshardOf as vshardOfDid } from '../../repo/PodRepoShardMap.js';
import { FakePodRepoShard, didInVshards } from '../../repo/tests/fakePodRepoShard.js';
import { SequencerFirehoseSubscriptionManager } from '../../firehose/AtFirehoseSubscriptionManager.js';
import { PodSequencerClient } from '../../firehose/PodSequencerClient.js';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import { DefaultAtXrpcServer } from '../AtXrpcServer.js';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';
import type { IdentityBindingRepository } from '../../../core-domain/identity/IdentityBindingRepository.js';

const TOKEN = 'sync-reads-test-token-not-a-secret';
const POST = 'app.bsky.feed.post';
const low = (vshard: string) => vshard < '80';
const high = (vshard: string) => vshard >= '80';

describe('sync reads across repository shards', () => {
  let shardA: FakePodRepoShard;
  let shardB: FakePodRepoShard;
  let podRepo: HttpPodRepoClient;
  let app: FastifyInstance;
  let dids: string[];
  let didKeys: Map<string, string>;

  beforeEach(async () => {
    const ownedBy = (range: (v: string) => boolean) => (did: string) => range(vshardOfDid(did));
    shardA = await FakePodRepoShard.start(TOKEN, ownedBy(low));
    shardB = await FakePodRepoShard.start(TOKEN, ownedBy(high));
    podRepo = new HttpPodRepoClient({
      shardMap: parsePodRepoShardMap(
        JSON.stringify({ a: { vshards: '00-7f', url: shardA.url }, b: { vshards: '80-ff', url: shardB.url } })
      ),
      token: TOKEN,
      maxAttempts: 1,
    });
    dids = [];
    didKeys = new Map();
    for (let n = 0; n < 3; n += 1) {
      for (const [shard, range] of [[shardA, low], [shardB, high]] as const) {
        const did = didInVshards(range, `sync-reads-${n}-${range === low ? 'a' : 'b'}`);
        didKeys.set(did, (await shard.createRepo(did)).didKey);
        dids.push(did);
      }
    }
    dids.sort();
    const xrpcServer = new DefaultAtXrpcServer({
      podRepo,
      handleResolutionReader: {} as HandleResolutionReader,
      firehoseSubscriptions: new SequencerFirehoseSubscriptionManager(new PodSequencerClient({ podRepo, shardId: 'a' })),
    });
    app = Fastify({ logger: false });
    registerAtXrpcRoutes(app, { xrpcServer });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await shardA.close();
    await shardB.close();
  });

  async function get(url: string) {
    return app.inject({ method: 'GET', url });
  }

  it('listRepos merges both shards by DID and pages with a DID cursor until the end', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const response = await get(`/xrpc/com.atproto.sync.listRepos?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      expect(response.statusCode).toBe(200);
      const body = response.json() as { cursor?: string; repos: Array<{ did: string; head: string; rev: string; active: boolean }> };
      expect(body.repos.length).toBeLessThanOrEqual(2);
      for (const repo of body.repos) {
        const shard = shardA.headOf(repo.did) ? shardA : shardB;
        expect(repo).toEqual({ did: repo.did, head: shard.headOf(repo.did)!.cid, rev: shard.headOf(repo.did)!.rev, active: true });
        seen.push(repo.did);
      }
      cursor = body.cursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual(dids);
    // Both shards were asked for every page, keyset by the same cursor.
    expect(shardA.requestsFor('listRepos').length).toBe(pages);
    expect(shardB.requestsFor('listRepos').length).toBe(pages);

    const all = (await get('/xrpc/com.atproto.sync.listRepos')).json() as { cursor?: string; repos: Array<{ did: string }> };
    expect(all.repos.map((repo) => repo.did)).toEqual(dids);
    expect(all.cursor).toBeUndefined();
  });

  it('listRepos reports inactive repositories and validates its parameters', async () => {
    shardB.setStatus(dids.find((did) => high(vshardOfDid(did)))!, 'deactivated');
    const body = (await get('/xrpc/com.atproto.sync.listRepos?limit=1000')).json() as {
      repos: Array<{ did: string; active: boolean; status?: string }>;
    };
    expect(body.repos.filter((repo) => !repo.active)).toEqual([
      expect.objectContaining({ active: false, status: 'deactivated' }),
    ]);
    expect((await get('/xrpc/com.atproto.sync.listRepos?limit=0')).statusCode).toBe(400);
    expect((await get('/xrpc/com.atproto.sync.listRepos?limit=1001')).statusCode).toBe(400);
    expect((await get('/xrpc/com.atproto.sync.listRepos?cursor=not-a-did')).json()).toMatchObject({ error: 'InvalidRequest' });
  });

  it('listRepos fails closed (503) when a shard does not answer, never a partial list', async () => {
    await shardB.close();
    const response = await get('/xrpc/com.atproto.sync.listRepos');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ error: 'ServiceUnavailable' });
  });

  it('getRepoStatus answers from the owning shard, with RepoNotFound for an unknown DID', async () => {
    const did = dids[0]!;
    const shard = shardA.headOf(did) ? shardA : shardB;
    const ok = await get(`/xrpc/com.atproto.sync.getRepoStatus?did=${encodeURIComponent(did)}`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ did, active: true, rev: shard.headOf(did)!.rev });

    shard.setStatus(did, 'takendown');
    expect((await get(`/xrpc/com.atproto.sync.getRepoStatus?did=${encodeURIComponent(did)}`)).json()).toEqual({
      did,
      active: false,
      status: 'takendown',
      rev: shard.headOf(did)!.rev,
    });

    const unknown = didInVshards(low, 'sync-reads-unknown');
    const missing = await get(`/xrpc/com.atproto.sync.getRepoStatus?did=${encodeURIComponent(unknown)}`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: 'RepoNotFound' });
    expect((await get('/xrpc/com.atproto.sync.getRepoStatus?did=alice.test')).statusCode).toBe(400);
  });

  it('getRepoStatus and getRecord answer RepoNotFound for an account whose binding points at an outside PDS', async () => {
    const did = dids[1]!;
    const identityRepo = {
      getByAtprotoDid: async () => ({ atprotoSource: 'external', atprotoManaged: false, atprotoPdsEndpoint: 'https://pds.example' }),
    } as unknown as IdentityBindingRepository;
    const server = new DefaultAtXrpcServer({
      podRepo,
      identityRepo,
      handleResolutionReader: {} as HandleResolutionReader,
      firehoseSubscriptions: new SequencerFirehoseSubscriptionManager(new PodSequencerClient({ podRepo, shardId: 'a' })),
    });
    for (const [path, query] of [
      ['/xrpc/com.atproto.sync.getRepoStatus', { did }],
      ['/xrpc/com.atproto.sync.getRecord', { did, collection: POST, rkey: 'self' }],
    ] as const) {
      const result = await server.handleRequest('GET', path, query);
      expect(result.status).toBe(404);
      expect(result.body).toMatchObject({ error: 'RepoNotFound' });
    }
    // The shard was never asked.
    expect(shardA.requestsFor('getRepoStatus').length + shardB.requestsFor('getRepoStatus').length).toBe(0);
  });

  it('getRecord streams the signed inclusion proof CAR from the owning shard', async () => {
    const did = dids[2]!;
    const shard = shardA.headOf(did) ? shardA : shardB;
    const written = await podRepo.applyWrites({
      did,
      writes: [
        { action: 'create', collection: POST, rkey: '3kaaaaaaaaaa2', value: { $type: POST, text: 'proof me', createdAt: '2026-12-12T12:00:00.000Z' } },
        { action: 'create', collection: POST, rkey: '3kaaaaaaaaaa3', value: { $type: POST, text: 'other', createdAt: '2026-12-12T12:00:00.000Z' } },
      ],
    });
    shard.carChunkBytes = 64; // many small chunks: the sidecar pipes them through
    const response = await get(
      `/xrpc/com.atproto.sync.getRecord?did=${encodeURIComponent(did)}&collection=${POST}&rkey=3kaaaaaaaaaa2`
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/vnd.ipld.car');
    expect(response.headers['atproto-repo-rev']).toBe(written.commit.rev);
    const car = new Uint8Array(response.rawPayload);
    const claims = await verifyRecords(car, did, didKeys.get(did)!);
    expect(claims).toEqual([
      { collection: POST, rkey: '3kaaaaaaaaaa2', record: expect.objectContaining({ text: 'proof me' }) },
    ]);
    expect(shard.requestsFor('getRecordProof')[0]!.query).toEqual({ did, collection: POST, rkey: '3kaaaaaaaaaa2' });

    // A missing record is answered with a proof of its absence.
    const absent = await get(`/xrpc/com.atproto.sync.getRecord?did=${encodeURIComponent(did)}&collection=${POST}&rkey=3kzzzzzzzzzzz`);
    expect(absent.statusCode).toBe(200);
    const proof = await verifyProofs(new Uint8Array(absent.rawPayload), [{ collection: POST, rkey: '3kzzzzzzzzzzz', cid: null }], did, didKeys.get(did)!);
    expect(proof.verified).toHaveLength(1);
    expect(proof.unverified).toHaveLength(0);
  });

  it('getRecord validates its parameters and maps repository errors', async () => {
    const did = dids[0]!;
    expect((await get(`/xrpc/com.atproto.sync.getRecord?did=${encodeURIComponent(did)}&collection=${POST}`)).statusCode).toBe(400);
    expect(
      (await get(`/xrpc/com.atproto.sync.getRecord?did=${encodeURIComponent(did)}&collection=notansid&rkey=self`)).json()
    ).toMatchObject({ error: 'InvalidCollection' });
    expect(
      (await get(`/xrpc/com.atproto.sync.getRecord?did=${encodeURIComponent(did)}&collection=${POST}&rkey=..`)).json()
    ).toMatchObject({ error: 'InvalidRkey' });
    const unknown = didInVshards(high, 'sync-reads-unknown-b');
    const missing = await get(`/xrpc/com.atproto.sync.getRecord?did=${encodeURIComponent(unknown)}&collection=${POST}&rkey=self`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: 'RepoNotFound' });
  });
});

