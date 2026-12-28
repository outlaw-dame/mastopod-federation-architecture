import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import { AtRepoCommitService } from '../repo/AtRepoCommitService.js';
import { PodRepoError } from '../repo/PodRepoClient.js';
import {
  buildPodRepoHarness,
  TEST_CANONICAL_ID,
  TEST_DID,
  testBinding,
  type PodRepoHarness,
} from '../tests/support/podRepoHarness.js';
import { BridgedActorDidResolver, bridgyHandleFor, type BridgedActorDidResult } from './BridgedActorDidResolver.js';
import { registerStarterPackAtSyncRoute } from './routes.js';
import {
  LIST_COLLECTION,
  LISTITEM_COLLECTION,
  STARTERPACK_COLLECTION,
  StarterPackAtSync,
  StarterPackRepoUnwritableError,
  parseStarterPackSyncRequest,
  type StarterPackPublishRequest,
} from './StarterPackAtSync.js';

const PACK_URI = 'https://pods.test/users/alice/data/starter-packs/p1';
const BOB = 'https://pods.test/users/bob';
const CAROL = 'https://remote.example/users/carol';
const DAVE = 'https://remote.example/users/dave';
const FEED = 'at://did:plc:feedgenaaaaaaaaaaaaaaaaa/app.bsky.feed.generator/whats-hot';
const TOKEN = 'sidecar-token-for-tests';

function memberDid(index: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let suffix = '';
  let n = index;
  for (let i = 0; i < 6; i += 1) {
    suffix = alphabet[n % 32] + suffix;
    n = Math.floor(n / 32);
  }
  return `did:plc:member${'a'.repeat(12)}${suffix}`;
}

class FakeRedis {
  public readonly map = new Map<string, string>();
  public failGets = false;
  async get(key: string): Promise<string | null> {
    if (this.failGets) throw new Error('redis down');
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string, ...args: unknown[]): Promise<string | null> {
    if (args.includes('NX') && this.map.has(key)) return null;
    this.map.set(key, value);
    return 'OK';
  }
  async del(key: string): Promise<number> {
    return this.map.delete(key) ? 1 : 0;
  }
  public renewals = 0;
  async eval(script: string, _numKeys: number, key: string, token: string): Promise<number> {
    if (this.map.get(key) !== token) return 0;
    if (script.includes('pexpire')) {
      this.renewals += 1;
      return 1;
    }
    this.map.delete(key);
    return 1;
  }
  stateKeys(): string[] {
    return [...this.map.keys()].filter((key) => /^at:starterpack:v1:[0-9a-f]{64}$/.test(key));
  }
  state(): { items: Record<string, string>; contentHash: string | null; pending?: unknown } | null {
    const key = this.stateKeys()[0];
    return key ? JSON.parse(this.map.get(key)!) : null;
  }
}

function publish(overrides: Partial<StarterPackPublishRequest> = {}): StarterPackPublishRequest {
  return {
    curatorWebId: TEST_CANONICAL_ID,
    packUri: PACK_URI,
    deleted: false,
    name: 'Cozy gardeners',
    description: 'People who post about gardens',
    members: [BOB, CAROL, memberDid(3)],
    feeds: [FEED],
    createdAt: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

describe('starter pack ATProto sync (real repository)', () => {
  let harness: PodRepoHarness;
  let redis: FakeRedis;
  let commitService: AtRepoCommitService;
  let commits: Array<{ ops: Array<{ opType: string; collection: string; rkey: string }> }>;
  let sync: StarterPackAtSync;
  let bridged: { resolve: Mock<(url: string) => Promise<BridgedActorDidResult>> };

  beforeEach(async () => {
    harness = await buildPodRepoHarness();
    await harness.identityRepo.create(testBinding({
      canonicalAccountId: BOB,
      webId: BOB,
      activityPubActorUri: BOB,
      atprotoDid: memberDid(1),
      atprotoHandle: 'bob.test.pods',
    }));
    redis = new FakeRedis();
    const publisher = { publish: async () => {}, publishBatch: async () => {} } as unknown as EventPublisher;
    commitService = new AtRepoCommitService(harness.podRepo, harness.aliasStore, publisher, harness.readiness);
    commits = [];
    const recordingWriter = {
      commit: async (ops: Parameters<AtRepoCommitService['commit']>[0], options: { idempotencyKey: string }) => {
        commits.push({ ops: ops.map((op) => ({ opType: op.opType, collection: op.collection, rkey: op.rkey })) });
        return commitService.commit(ops, options);
      },
      recordExists: (did: string, collection: string, rkey: string) => commitService.recordExists(did, collection, rkey),
    };
    bridged = {
      resolve: vi.fn(async (url: string): Promise<BridgedActorDidResult> => (url === CAROL ? { did: memberDid(2), transient: false } : { did: null, transient: false })),
    };
    sync = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: recordingWriter,
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
    });
  });

  afterEach(async () => {
    await harness.close();
  });

  async function records(collection: string) {
    return (await harness.podRepo.listRecords({ did: TEST_DID, collection, limit: 100 })).records;
  }

  it('publishes the list, one item per member and the starterpack, with matching at-uris', async () => {
    const result = await sync.sync(publish());
    expect(result).toMatchObject({ state: 'published', included: 3, leftOut: 0 });
    expect(result.listUri).toMatch(new RegExp(`^at://${TEST_DID}/app\\.bsky\\.graph\\.list/[a-z2-7]{13}$`));
    expect(result.starterPackUri).toMatch(new RegExp(`^at://${TEST_DID}/app\\.bsky\\.graph\\.starterpack/[a-z2-7]{13}$`));
    expect(commits).toHaveLength(1);
    // List first, starterpack last.
    expect(commits[0]!.ops[0]!.collection).toBe(LIST_COLLECTION);
    expect(commits[0]!.ops.at(-1)!.collection).toBe(STARTERPACK_COLLECTION);

    const [list] = await records(LIST_COLLECTION);
    expect(list!.uri).toBe(result.listUri);
    expect(list!.value).toEqual({
      $type: LIST_COLLECTION,
      purpose: 'app.bsky.graph.defs#referencelist',
      name: 'Cozy gardeners',
      description: 'People who post about gardens',
      createdAt: '2026-12-20T10:00:00.000Z',
    });
    const items = await records(LISTITEM_COLLECTION);
    expect(items.map((item) => item.value['subject']).sort()).toEqual([memberDid(1), memberDid(2), memberDid(3)].sort());
    expect(items.every((item) => item.value['list'] === result.listUri)).toBe(true);
    const [pack] = await records(STARTERPACK_COLLECTION);
    expect(pack!.uri).toBe(result.starterPackUri);
    expect(pack!.value).toEqual({
      $type: STARTERPACK_COLLECTION,
      name: 'Cozy gardeners',
      description: 'People who post about gardens',
      list: result.listUri,
      feeds: [{ uri: FEED }],
      createdAt: '2026-12-20T10:00:00.000Z',
    });
  });

  it('makes the description\'s links openable in both records, and knows which pack a list is of', async () => {
    const result = await sync.sync(publish({ description: 'More at https://garden.example' }));
    const facet = [{ index: { byteStart: 8, byteEnd: 30 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://garden.example' }] }];
    expect((await records(LIST_COLLECTION))[0]!.value['descriptionFacets']).toEqual(facet);
    expect((await records(STARTERPACK_COLLECTION))[0]!.value['descriptionFacets']).toEqual(facet);
    expect(await sync.packOfList(result.listUri!)).toEqual({ packUri: PACK_URI, curatorWebId: TEST_CANONICAL_ID });
    expect(await sync.packOfList('at://did:plc:other/app.bsky.graph.list/3k')).toBeNull();
  });

  it('does not commit again when nothing changed', async () => {
    const first = await sync.sync(publish());
    const commitsBefore = harness.shard.commitCount;
    bridged.resolve.mockClear();
    const second = await sync.sync(publish({ members: [memberDid(3), CAROL, BOB] }));
    expect(second).toEqual(first);
    expect(harness.shard.commitCount).toBe(commitsBefore);
    expect(bridged.resolve).not.toHaveBeenCalled();
  });

  it('writes only the items of members added or removed', async () => {
    await sync.sync(publish());
    commits.length = 0;
    const result = await sync.sync(publish({ members: [BOB, memberDid(3), memberDid(4)] }));
    expect(result).toMatchObject({ state: 'published', included: 3 });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.ops.map((op) => `${op.opType}:${op.collection}`)).toEqual([
      `delete:${LISTITEM_COLLECTION}`,
      `create:${LISTITEM_COLLECTION}`,
    ]);
    const subjects = (await records(LISTITEM_COLLECTION)).map((item) => item.value['subject']).sort();
    expect(subjects).toEqual([memberDid(1), memberDid(3), memberDid(4)].sort());
  });

  it('updates the list and the starterpack when the name changes, keeping their keys', async () => {
    const first = await sync.sync(publish());
    commits.length = 0;
    const second = await sync.sync(publish({ name: 'Garden friends' }));
    expect(second.listUri).toBe(first.listUri);
    expect(second.starterPackUri).toBe(first.starterPackUri);
    expect(commits[0]!.ops.map((op) => `${op.opType}:${op.collection}`)).toEqual([
      `update:${LIST_COLLECTION}`,
      `update:${STARTERPACK_COLLECTION}`,
    ]);
    expect((await records(LIST_COLLECTION))[0]!.value['name']).toBe('Garden friends');
    expect((await records(STARTERPACK_COLLECTION))[0]!.value['name']).toBe('Garden friends');
  });

  it('writes a name changed back to an earlier one (each change is its own commit, never a replayed receipt)', async () => {
    await sync.sync(publish({ name: 'B' }));
    await sync.sync(publish({ name: 'C' }));
    await sync.sync(publish({ name: 'B' }));
    expect((await records(LIST_COLLECTION))[0]!.value['name']).toBe('B');
    expect((await records(STARTERPACK_COLLECTION))[0]!.value['name']).toBe('B');
  });

  it('keeps a pack whose curator is suspended for now, and removes it once they are active again', async () => {
    await sync.sync(publish());
    const binding = (await harness.identityRepo.getByAtprotoDid(TEST_DID))!;
    await harness.identityRepo.update({ ...binding, status: 'suspended' } as typeof binding);
    await expect(
      sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true }),
    ).rejects.toBeInstanceOf(StarterPackRepoUnwritableError);
    expect(redis.stateKeys()).toHaveLength(1);
    await harness.identityRepo.update({ ...binding, status: 'active' } as typeof binding);
    expect(await sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true })).toEqual({ state: 'removed' });
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(0);
    expect(await records(LIST_COLLECTION)).toHaveLength(0);
  });

  it('removes the starterpack, every item and the list, and forgets the pack', async () => {
    await sync.sync(publish());
    commits.length = 0;
    const result = await sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true });
    expect(result).toEqual({ state: 'removed' });
    expect(commits[0]!.ops[0]!.collection).toBe(STARTERPACK_COLLECTION);
    expect(commits[0]!.ops.at(-1)!.collection).toBe(LIST_COLLECTION);
    expect(await records(LIST_COLLECTION)).toHaveLength(0);
    expect(await records(LISTITEM_COLLECTION)).toHaveLength(0);
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(0);
    expect(redis.stateKeys()).toHaveLength(0);
    // Removing again is a no-op.
    expect(await sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true })).toEqual({ state: 'removed' });
  });

  it('leaves out a remote member with no bridged ATProto account, and members of our provider without a DID', async () => {
    const result = await sync.sync(publish({ members: [BOB, DAVE, 'https://pods.test/users/nobody'] }));
    expect(result).toMatchObject({ state: 'published', included: 1, leftOut: 2 });
    expect((await records(LISTITEM_COLLECTION)).map((item) => item.value['subject'])).toEqual([memberDid(1)]);
    // Our own provider's addresses are never looked up on the bridge.
    expect(bridged.resolve).toHaveBeenCalledTimes(1);
    expect(bridged.resolve).toHaveBeenCalledWith(DAVE);
  });

  it('looks again at an unchanged pack with members left out once the recheck time has passed', async () => {
    let now = Date.parse('2026-12-20T12:00:00.000Z');
    sync = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: commitService,
      bridgedResolver: bridged,
      now: () => new Date(now),
    });
    await sync.sync(publish({ members: [DAVE] }));
    bridged.resolve.mockClear();
    await sync.sync(publish({ members: [DAVE] }));
    expect(bridged.resolve).not.toHaveBeenCalled();
    now += 61 * 60 * 1000;
    bridged.resolve.mockResolvedValueOnce({ did: memberDid(9), transient: false });
    const result = await sync.sync(publish({ members: [DAVE] }));
    expect(result).toMatchObject({ included: 1, leftOut: 0 });
  });

  it('skips a curator with no ATProto identity managed here', async () => {
    await harness.identityRepo.create(testBinding({
      canonicalAccountId: 'https://pods.test/users/erin',
      webId: 'https://pods.test/users/erin',
      activityPubActorUri: 'https://pods.test/users/erin',
      atprotoDid: null,
      atprotoHandle: null,
    }));
    const result = await sync.sync(publish({
      curatorWebId: 'https://pods.test/users/erin',
      packUri: 'https://pods.test/users/erin/data/starter-packs/p9',
    }));
    expect(result).toEqual({ state: 'skipped', reason: 'no ATProto identity' });
    const unknown = await sync.sync(publish({
      curatorWebId: 'https://pods.test/users/zed',
      packUri: 'https://pods.test/users/zed/data/starter-packs/p9',
    }));
    expect(unknown).toEqual({ state: 'skipped', reason: 'no ATProto identity' });
    expect(harness.shard.commitCount).toBe(0);
  });

  it('does not advance the state when the repository fails, and replays a commit whose answer was lost', async () => {
    await sync.sync(publish());
    const before = redis.state()!;

    harness.shard.faults.push({ route: 'applyWrites', status: 503, error: 'ShardUnavailable', times: 20 });
    await expect(sync.sync(publish({ members: [BOB, memberDid(5)] }))).rejects.toBeInstanceOf(PodRepoError);
    const afterFailure = redis.state()!;
    expect(afterFailure.items).toEqual(before.items);
    expect(afterFailure.contentHash).toBe(before.contentHash);
    harness.shard.faults.length = 0;

    // The commit lands but the answer never comes back (every retry too): the state keeps it as pending.
    harness.shard.faults.push({ route: 'applyWrites', dropAfterServing: true, times: 20 });
    await expect(sync.sync(publish({ members: [BOB, memberDid(5)] }))).rejects.toThrow();
    expect(redis.state()!.pending).toBeTruthy();
    harness.shard.faults.length = 0;

    const result = await sync.sync(publish({ members: [BOB, memberDid(5)] }));
    expect(result).toMatchObject({ state: 'published', included: 2 });
    const subjects = (await records(LISTITEM_COLLECTION)).map((item) => item.value['subject']).sort();
    expect(subjects).toEqual([memberDid(1), memberDid(5)].sort());
    expect(redis.state()!.pending ?? null).toBeNull();
  });

  it('splits more than 200 writes into several commits, the starterpack in the last', async () => {
    const firstMembers = Array.from({ length: 150 }, (_, i) => memberDid(100 + i));
    const secondMembers = Array.from({ length: 150 }, (_, i) => memberDid(400 + i));
    await sync.sync(publish({ members: firstMembers }));
    commits.length = 0;
    const result = await sync.sync(publish({ members: secondMembers, name: 'Renamed' }));
    expect(result).toMatchObject({ state: 'published', included: 150, leftOut: 0 });
    expect(commits.map((commit) => commit.ops.length)).toEqual([200, 102]);
    expect(commits[0]!.ops[0]!.collection).toBe(LIST_COLLECTION);
    expect(commits[1]!.ops.at(-1)!.collection).toBe(STARTERPACK_COLLECTION);
    const all = (await harness.podRepo.listRecords({ did: TEST_DID, collection: LISTITEM_COLLECTION, limit: 100 }));
    const rest = await harness.podRepo.listRecords({ did: TEST_DID, collection: LISTITEM_COLLECTION, limit: 100, cursor: all.cursor! });
    const subjects = [...all.records, ...rest.records].map((item) => item.value['subject']).sort();
    expect(subjects).toEqual([...secondMembers].sort());
  });

  it('puts things right when a record was deleted elsewhere', async () => {
    await sync.sync(publish());
    const bobItem = (await records(LISTITEM_COLLECTION)).find((item) => item.value['subject'] === memberDid(1))!;
    await harness.podRepo.applyWrites({
      did: TEST_DID,
      writes: [{ action: 'delete', collection: LISTITEM_COLLECTION, rkey: bobItem.uri.split('/').pop()! }],
    });
    const result = await sync.sync(publish({ members: [CAROL, memberDid(3)], name: 'New name' }));
    expect(result).toMatchObject({ state: 'published', included: 2 });
    expect((await records(LISTITEM_COLLECTION)).map((item) => item.value['subject']).sort()).toEqual([memberDid(2), memberDid(3)].sort());
  });

  it('adopts the records already in the repository when the state was lost, instead of making a second pack', async () => {
    const first = await sync.sync(publish());
    for (const key of redis.stateKeys()) redis.map.delete(key);
    const second = await sync.sync(publish({ members: [BOB, memberDid(3)] }));
    expect(second.starterPackUri).toBe(first.starterPackUri);
    expect(second.listUri).toBe(first.listUri);
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(1);
    expect(await records(LIST_COLLECTION)).toHaveLength(1);
    expect((await records(LISTITEM_COLLECTION)).map((item) => item.value['subject']).sort()).toEqual([memberDid(1), memberDid(3)].sort());
  });

  it('never adopts another pack made at the same moment', async () => {
    const createdAt = '2026-12-20T12:00:00.000Z';
    const otherUri = 'https://pods.test/users/alice/data/starter-packs/p2';
    const first = await sync.sync(publish({ createdAt }));
    for (const key of redis.stateKeys()) redis.map.delete(key);
    // A second pack with the same createdAt, never synced before: it gets records of its own.
    const other = await sync.sync(publish({ packUri: otherUri, createdAt, name: 'Other pack' }));
    expect(other.starterPackUri).not.toBe(first.starterPackUri);
    expect(other.listUri).not.toBe(first.listUri);
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(2);
    // And the first pack, its state lost, finds its own records again rather than the other's.
    const again = await sync.sync(publish({ createdAt }));
    expect(again.starterPackUri).toBe(first.starterPackUri);
    expect(again.listUri).toBe(first.listUri);
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(2);
    expect(await records(LIST_COLLECTION)).toHaveLength(2);
  });

  it('stops writing once it has lost the pack lock partway', async () => {
    const { createHash } = await import('node:crypto');
    const lockKey = `at:starterpack:v1:lock:${createHash('sha256').update(PACK_URI).digest('hex')}`;
    let commitCount = 0;
    const stealing = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: {
        commit: async (ops: Parameters<AtRepoCommitService['commit']>[0], options: { idempotencyKey: string }) => {
          commitCount += 1;
          const result = await commitService.commit(ops, options);
          redis.map.set(lockKey, 'another-sync'); // the lock expired and another sync took it
          return result;
        },
        recordExists: (did: string, collection: string, rkey: string) => commitService.recordExists(did, collection, rkey),
      },
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
    });
    const members = Array.from({ length: 150 }, (_, i) => memberDid(100 + i));
    await expect(stealing.sync(publish({ members }))).rejects.toThrow(/lost the starter pack lock/);
    expect(commitCount).toBe(1); // the second chunk was never written
    expect(redis.map.get(lockKey)).toBe('another-sync'); // and the other sync's lock was left alone
    expect(redis.state()?.pending).toBeTruthy(); // the first chunk stays pending, to be confirmed next time
  });

  it('keeps the lock alive while a slow sync runs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const slow = new StarterPackAtSync({
        redis,
        identityRepo: harness.identityRepo,
        commitWriter: {
          commit: async (ops: Parameters<AtRepoCommitService['commit']>[0], options: { idempotencyKey: string }) => {
            await gate;
            return commitService.commit(ops, options);
          },
          recordExists: (did: string, collection: string, rkey: string) => commitService.recordExists(did, collection, rkey),
        },
        podRepo: harness.podRepo,
        bridgedResolver: bridged,
        lockTtlMs: 3_000,
      });
      const running = slow.sync(publish());
      await vi.waitFor(() => expect(redis.renewals).toBeGreaterThan(0)); // the write check renews it
      const before = redis.renewals;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(redis.renewals).toBeGreaterThan(before); // and so does the timer while the commit waits
      release();
      await expect(running).resolves.toMatchObject({ state: 'published' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes a pack whose state was lost, finding its records at their own key', async () => {
    await sync.sync(publish());
    for (const key of redis.stateKeys()) redis.map.delete(key);
    expect(await sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true })).toEqual({ state: 'removed' });
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(0);
    expect(await records(LIST_COLLECTION)).toHaveLength(0);
    expect(await records(LISTITEM_COLLECTION)).toHaveLength(0);
    expect(redis.stateKeys()).toHaveLength(0);
  });

  it('answers removed for a pack that was never published, without writing', async () => {
    commits.length = 0;
    expect(await sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true })).toEqual({ state: 'removed' });
    expect(commits).toHaveLength(0);
  });

  it('keeps a lost-state pack whose curator is suspended, and does not answer removed', async () => {
    await sync.sync(publish());
    for (const key of redis.stateKeys()) redis.map.delete(key);
    const binding = (await harness.identityRepo.getByAtprotoDid(TEST_DID))!;
    await harness.identityRepo.update({ ...binding, status: 'suspended' } as typeof binding);
    await expect(
      sync.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true }),
    ).rejects.toBeInstanceOf(StarterPackRepoUnwritableError);
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(1);
  });

  it('checks each request against its own hold on the lock, not a later request\'s', async () => {
    const { createHash } = await import('node:crypto');
    const lockKey = `at:starterpack:v1:lock:${createHash('sha256').update(PACK_URI).digest('hex')}`;
    let calls = 0;
    let firstToken = '';
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    let second: Promise<unknown> | null = null;
    const shared: StarterPackAtSync = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: {
        commit: async (ops: Parameters<AtRepoCommitService['commit']>[0], options: { idempotencyKey: string }) => {
          calls += 1;
          if (calls === 1) {
            // The first request stalls past its lock; the lock lapses and a second request on this same instance
            // takes the pack.
            const result = await commitService.commit(ops, options);
            firstToken = redis.map.get(lockKey)!;
            redis.map.delete(lockKey);
            second = shared.sync(publish({ name: 'Second' }));
            await vi.waitFor(() => expect(redis.map.get(lockKey)).toBeTruthy());
            return result;
          }
          await secondGate; // the second request is mid-sync when the first one resumes
          return commitService.commit(ops, options);
        },
        recordExists: (did: string, collection: string, rkey: string) => commitService.recordExists(did, collection, rkey),
      },
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
    });
    const members = Array.from({ length: 150 }, (_, i) => memberDid(100 + i));
    await expect(shared.sync(publish({ members }))).rejects.toThrow(/lost the starter pack lock/);
    const secondToken = redis.map.get(lockKey);
    expect(secondToken).toBeTruthy();
    expect(secondToken).not.toBe(firstToken); // the second request still holds its own lock
    releaseSecond();
    await expect(second).resolves.toMatchObject({ state: 'published' });
    expect(redis.map.has(lockKey)).toBe(false);
  });

  it('puts the pack avatar on the list record, and only fetches it again when it changes', async () => {
    const blob = (cid: string) => ({ $type: 'blob', ref: { $link: cid }, mimeType: 'image/jpeg', size: 1234 });
    const resolve = vi.fn(async (_did: string, url: string) => blob(url.endsWith('a.webp') ? 'bafkreiavatara' : 'bafkreiavatarb'));
    const withAvatars = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: commitService,
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
      avatars: { resolve },
    });
    const avatarA = 'https://pods.test/users/alice/data/files/a.webp';
    const avatarB = 'https://pods.test/users/alice/data/files/b.png';
    await withAvatars.sync(publish({ avatar: avatarA }));
    expect((await records(LIST_COLLECTION))[0]!.value['avatar']).toEqual(blob('bafkreiavatara'));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(TEST_DID, avatarA);

    // A change to something else reuses the avatar made last time.
    await withAvatars.sync(publish({ avatar: avatarA, name: 'Renamed' }));
    expect(resolve).toHaveBeenCalledTimes(1);
    expect((await records(LIST_COLLECTION))[0]!.value['avatar']).toEqual(blob('bafkreiavatara'));

    await withAvatars.sync(publish({ avatar: avatarB, name: 'Renamed' }));
    expect(resolve).toHaveBeenCalledTimes(2);
    expect((await records(LIST_COLLECTION))[0]!.value['avatar']).toEqual(blob('bafkreiavatarb'));

    // Taking the avatar off the pack takes it off the list.
    await withAvatars.sync(publish({ name: 'Renamed' }));
    expect((await records(LIST_COLLECTION))[0]!.value['avatar']).toBeUndefined();
  });

  it('links the avatar blob before the commit and releases it when the list stops using it', async () => {
    const blob = { $type: 'blob', ref: { $link: 'bafkreiavatara' }, mimeType: 'image/jpeg', size: 1234 };
    const order: string[] = [];
    const planned: Array<Array<{ action: string; collection: string; record?: unknown }>> = [];
    const lifecycle = {
      prepareWrites: vi.fn(async (did: string, writes: ReadonlyArray<{ action: string; uri: string; collection: string; record?: unknown }>) => {
        planned.push([...writes]);
        return { did, writes, additions: [] };
      }),
      linkWrites: vi.fn(async () => { order.push('link'); }),
      releaseWrites: vi.fn(async () => { order.push('release'); }),
    };
    const withAvatars = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: {
        commit: async (ops: Parameters<AtRepoCommitService['commit']>[0], options: { idempotencyKey: string }) => {
          order.push('commit');
          return commitService.commit(ops, options);
        },
        recordExists: (did: string, collection: string, rkey: string) => commitService.recordExists(did, collection, rkey),
      },
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
      avatars: { resolve: async () => blob },
      blobLifecycle: lifecycle as unknown as NonNullable<ConstructorParameters<typeof StarterPackAtSync>[0]['blobLifecycle']>,
    });
    await withAvatars.sync(publish({ avatar: 'https://pods.test/users/alice/data/files/a.png' }));
    expect(order).toEqual(['link', 'commit', 'release']);
    const listWrite = planned[0]!.find((write) => write.collection === LIST_COLLECTION)!;
    expect(listWrite).toMatchObject({ action: 'create', record: { avatar: blob } });

    order.length = 0;
    await withAvatars.sync({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true });
    expect(order).toEqual(['link', 'commit', 'release']);
    expect(planned.at(-1)!.find((write) => write.collection === LIST_COLLECTION)).toMatchObject({ action: 'delete' });
  });

  it('publishes the pack without an avatar when the image cannot go on Bluesky', async () => {
    const withAvatars = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: commitService,
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
      avatars: { resolve: async () => null },
    });
    const result = await withAvatars.sync(publish({ avatar: 'https://pods.test/users/alice/data/files/huge.png' }));
    expect(result).toMatchObject({ state: 'published' });
    expect((await records(LIST_COLLECTION))[0]!.value['avatar']).toBeUndefined();
  });

  it('answers busy (the Pod tries again) when the avatar cannot be fetched for now', async () => {
    const withAvatars = new StarterPackAtSync({
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: commitService,
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
      avatars: { resolve: async () => { throw new Error('pipeline down'); } },
    });
    await expect(withAvatars.sync(publish({ avatar: 'https://pods.test/users/alice/data/files/a.png' }))).rejects.toThrow('pipeline down');
    expect(await records(LIST_COLLECTION)).toHaveLength(0);
  });

  it('answers busy while another sync of the same pack holds the lock', async () => {
    const { createHash } = await import('node:crypto');
    redis.map.set(`at:starterpack:v1:lock:${createHash('sha256').update(PACK_URI).digest('hex')}`, 'someone-else');
    await expect(sync.sync(publish())).rejects.toThrow(/Another sync/);
  });
});

describe('starter pack request parsing', () => {
  const base = { ...publish() } as Record<string, unknown>;

  it('takes an avatar only from the curator\'s own Pod', () => {
    expect(parseStarterPackSyncRequest({ ...base, avatar: 'https://pods.test/users/alice/data/files/a.png' })).toMatchObject({
      avatar: 'https://pods.test/users/alice/data/files/a.png',
    });
    expect(() => parseStarterPackSyncRequest({ ...base, avatar: 'https://elsewhere.example/a.png' })).toThrow(/own Pod/);
    expect(() => parseStarterPackSyncRequest({ ...base, avatar: 'http://pods.test/a.png' })).toThrow(/https/);
  });

  it('accepts a publish and a removal, dropping malformed feeds and duplicate members', () => {
    const parsed = parseStarterPackSyncRequest({ ...base, members: [BOB, BOB, memberDid(3)], feeds: [FEED, 'https://not-a-feed', FEED] });
    expect(parsed).toMatchObject({ members: [BOB, memberDid(3)], feeds: [FEED] });
    expect(parseStarterPackSyncRequest({ curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true })).toEqual({
      curatorWebId: TEST_CANONICAL_ID,
      packUri: PACK_URI,
      deleted: true,
    });
  });

  it.each([
    ['an unknown field', { ...base, extra: 1 }],
    ['a removal with publish fields', { curatorWebId: TEST_CANONICAL_ID, packUri: PACK_URI, deleted: true, name: 'x' }],
    ['no deleted flag', { ...base, deleted: undefined }],
    ['an empty name', { ...base, name: '   ' }],
    ['more than 150 members', { ...base, members: Array.from({ length: 151 }, (_, i) => memberDid(i)) }],
    ['a member that is neither a URL nor a DID', { ...base, members: ['alice'] }],
    ['an http member', { ...base, members: ['http://remote.example/users/x'] }],
    ['more than three feeds', { ...base, feeds: [FEED, FEED, FEED, FEED] }],
    ['a bad createdAt', { ...base, createdAt: 'yesterday' }],
    ['a pack on another origin', { ...base, packUri: 'https://elsewhere.example/p1' }],
    ['a non-object body', [1, 2]],
  ])('rejects %s', (_label, body) => {
    expect(() => parseStarterPackSyncRequest(body)).toThrow();
  });
});

describe('PUT /internal/starter-packs/atproto', () => {
  let app: FastifyInstance;
  const syncFn = vi.fn();

  async function build(options: { enabled?: boolean; sync?: boolean } = {}) {
    app = Fastify({ logger: false });
    registerStarterPackAtSyncRoute(app, {
      sidecarToken: TOKEN,
      enabled: options.enabled ?? true,
      atprotoEnabled: true,
      getSync: () => (options.sync === false ? null : { sync: syncFn }),
    });
    await app.ready();
  }

  afterEach(async () => {
    syncFn.mockReset();
    await app.close();
  });

  const put = (payload: unknown, token: string | null = TOKEN) =>
    app.inject({
      method: 'PUT',
      url: '/internal/starter-packs/atproto',
      payload: payload as Record<string, unknown>,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  it('needs the sidecar token', async () => {
    await build();
    expect((await put(publish(), null)).statusCode).toBe(401);
    expect((await put(publish(), 'wrong')).statusCode).toBe(401);
    expect(syncFn).not.toHaveBeenCalled();
  });

  it('answers 400 to a malformed request', async () => {
    await build();
    const response = await put({ ...publish(), members: 'everyone' });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('answers the sync result, skipped when the feature is off, and 503 when the sync cannot run', async () => {
    await build();
    syncFn.mockResolvedValueOnce({ state: 'published', included: 1, leftOut: 0 });
    expect((await put(publish())).json()).toEqual({ state: 'published', included: 1, leftOut: 0 });

    syncFn.mockRejectedValueOnce(new PodRepoError(503, 'ShardUnavailable', 'down', true));
    const failed = await put(publish());
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ error: 'unavailable', retryable: true });
    await app.close();

    await build({ enabled: false });
    expect((await put(publish())).json()).toEqual({ state: 'skipped', reason: 'disabled' });
    await app.close();

    await build({ sync: false });
    expect((await put(publish())).statusCode).toBe(503);
  });
});

describe('Bridgy Fed accounts of remote members', () => {
  const BRIDGED_DID = 'did:plc:bridgedcarolaaaaaaaaaaaa';

  function resolver(overrides: Partial<{ handle: string; pds: string; aka: string[] }> = {}) {
    const redis = new FakeRedis();
    const resolveHandleToDid = vi.fn(async (handle: string) => (handle === 'carol.remote.example.ap.brid.gy' ? BRIDGED_DID : null));
    const resolveDocument = vi.fn(async () => ({
      didDocument: { alsoKnownAs: overrides.aka ?? ['at://carol.remote.example.ap.brid.gy', CAROL] },
      handle: overrides.handle ?? 'carol.remote.example.ap.brid.gy',
      pdsEndpoint: overrides.pds ?? 'https://atproto.brid.gy',
    }));
    return { redis, resolveHandleToDid, resolveDocument, resolver: new BridgedActorDidResolver({ redis, resolveHandleToDid, resolveDocument }) };
  }

  it('derives the handle Bridgy gives an actor', () => {
    expect(bridgyHandleFor('https://mastodon.social/users/Some_User')).toBe('some-user.mastodon.social.ap.brid.gy');
    expect(bridgyHandleFor('https://example.com/@alice')).toBe('alice.example.com.ap.brid.gy');
    expect(bridgyHandleFor('https://example.com/')).toBeNull();
    expect(bridgyHandleFor('http://example.com/users/a')).toBeNull();
  });

  it('accepts the DID only when the handle, the bridge PDS and the account link all check out, and caches it', async () => {
    const ok = resolver();
    expect(await ok.resolver.resolve(CAROL)).toEqual({ did: BRIDGED_DID, transient: false });
    expect(await ok.resolver.resolve(CAROL)).toEqual({ did: BRIDGED_DID, transient: false });
    expect(ok.resolveHandleToDid).toHaveBeenCalledTimes(1);

    expect((await resolver({ aka: ['https://remote.example/users/someone-else'] }).resolver.resolve(CAROL)).did).toBeNull();
    expect((await resolver({ pds: 'https://pds.evil.example' }).resolver.resolve(CAROL)).did).toBeNull();
    expect((await resolver({ handle: 'handle.invalid' }).resolver.resolve(CAROL)).did).toBeNull();
  });

  it('caches a miss, but not a failed lookup', async () => {
    const miss = resolver();
    expect(await miss.resolver.resolve(DAVE)).toEqual({ did: null, transient: false });
    await miss.resolver.resolve(DAVE);
    expect(miss.resolveHandleToDid).toHaveBeenCalledTimes(1);

    const failing = resolver();
    failing.resolveDocument.mockRejectedValue(new Error('plc unreachable'));
    expect(await failing.resolver.resolve(CAROL)).toEqual({ did: null, transient: true });
    expect([...failing.redis.map.keys()]).toHaveLength(0);
  });
});
