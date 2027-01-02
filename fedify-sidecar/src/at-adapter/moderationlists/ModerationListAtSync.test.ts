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
import type { BridgedActorDidResult } from '../starterpacks/BridgedActorDidResolver.js';
import {
  LIST_COLLECTION,
  LISTITEM_COLLECTION,
  STARTERPACK_COLLECTION,
  StarterPackAtSync,
} from '../starterpacks/StarterPackAtSync.js';
import {
  MAX_MODERATION_LIST_MEMBERS,
  MODLIST_PURPOSE,
  ModerationListAtSync,
  moderationListRkeyFor,
  parseModerationListSyncRequest,
  type ModerationListPublishRequest,
} from './ModerationListAtSync.js';
import { registerModerationListAtSyncRoute } from './routes.js';

const LIST_URI = 'https://pods.test/users/alice/data/moderation-lists/l1';
const BOB = 'https://pods.test/users/bob';
const CAROL = 'https://remote.example/users/carol';
const DAVE = 'https://remote.example/users/dave';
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
  async get(key: string): Promise<string | null> {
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
  async eval(script: string, _numKeys: number, key: string, token: string): Promise<number> {
    if (this.map.get(key) !== token) return 0;
    if (script.includes('pexpire')) return 1;
    this.map.delete(key);
    return 1;
  }
  keys(pattern: RegExp): string[] {
    return [...this.map.keys()].filter((key) => pattern.test(key));
  }
}

function publish(overrides: Partial<ModerationListPublishRequest> = {}): ModerationListPublishRequest {
  return {
    ownerWebId: TEST_CANONICAL_ID,
    listUri: LIST_URI,
    deleted: false,
    name: 'Reply guys',
    description: 'Accounts I would rather not hear from',
    members: [BOB, CAROL, memberDid(3)],
    createdAt: '2026-12-21T10:00:00.000Z',
    ...overrides,
  };
}

describe('moderation list ATProto sync (real repository)', () => {
  let harness: PodRepoHarness;
  let redis: FakeRedis;
  let commitService: AtRepoCommitService;
  let commits: Array<{ ops: Array<{ opType: string; collection: string; rkey: string; canonicalRefId: string }>; idempotencyKey: string }>;
  let deps: ConstructorParameters<typeof ModerationListAtSync>[0];
  let sync: ModerationListAtSync;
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
        commits.push({
          idempotencyKey: options.idempotencyKey,
          ops: ops.map((op) => ({ opType: op.opType, collection: op.collection, rkey: op.rkey, canonicalRefId: op.canonicalRefId })),
        });
        return commitService.commit(ops, options);
      },
      recordExists: (did: string, collection: string, rkey: string) => commitService.recordExists(did, collection, rkey),
    };
    bridged = {
      resolve: vi.fn(async (url: string): Promise<BridgedActorDidResult> => (url === CAROL ? { did: memberDid(2), transient: false } : { did: null, transient: false })),
    };
    deps = {
      redis,
      identityRepo: harness.identityRepo,
      commitWriter: recordingWriter,
      podRepo: harness.podRepo,
      bridgedResolver: bridged,
    };
    sync = new ModerationListAtSync(deps);
  });

  afterEach(async () => {
    await harness.close();
  });

  async function records(collection: string) {
    return (await harness.podRepo.listRecords({ did: TEST_DID, collection, limit: 100 })).records;
  }

  it('publishes a moderation list and one item per member, at a key of its own, with no starterpack record', async () => {
    const result = await sync.sync(publish());
    expect(result).toEqual({
      state: 'published',
      listUri: `at://${TEST_DID}/${LIST_COLLECTION}/${moderationListRkeyFor(LIST_URI)}`,
      included: 3,
      leftOut: 0,
    });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.idempotencyKey).toMatch(/^modlist:/);
    expect(commits[0]!.ops[0]!.collection).toBe(LIST_COLLECTION);
    expect(commits[0]!.ops.slice(1).every((op) => op.collection === LISTITEM_COLLECTION)).toBe(true);

    const [list] = await records(LIST_COLLECTION);
    expect(list!.uri).toBe(result.listUri);
    expect(list!.value).toEqual({
      $type: LIST_COLLECTION,
      purpose: MODLIST_PURPOSE,
      name: 'Reply guys',
      description: 'Accounts I would rather not hear from',
      createdAt: '2026-12-21T10:00:00.000Z',
    });
    const items = await records(LISTITEM_COLLECTION);
    expect(items.map((item) => item.value['subject']).sort()).toEqual([memberDid(1), memberDid(2), memberDid(3)].sort());
    expect(items.every((item) => item.value['list'] === result.listUri)).toBe(true);
    expect(await records(STARTERPACK_COLLECTION)).toEqual([]);
    expect(redis.keys(/^at:modlist:v1:[0-9a-f]{64}$/)).toHaveLength(1);
    expect(redis.keys(/^at:starterpack:/)).toEqual([]);
  });

  it('publishes a list of people to read with its own purpose and key, apart from a moderation list of the same address', async () => {
    const moderation = await sync.sync(publish());
    const result = await sync.sync({ ...publish(), purpose: 'curatelist' });
    expect(result.state).toBe('published');
    expect(result.listUri).not.toBe(moderation.listUri);
    expect(commits.at(-1)!.idempotencyKey).toMatch(/^curatelist:/);
    const lists = await records(LIST_COLLECTION);
    expect(lists.find(({ uri }) => uri === result.listUri)!.value['purpose']).toBe('app.bsky.graph.defs#curatelist');

    await sync.sync({ ownerWebId: publish().ownerWebId, listUri: LIST_URI, deleted: true, purpose: 'curatelist' });
    expect((await records(LIST_COLLECTION)).map(({ uri }) => uri)).toEqual([moderation.listUri]);
  });

  it('does not commit again when nothing changed, and writes only the items that changed', async () => {
    const first = await sync.sync(publish());
    const commitsBefore = harness.shard.commitCount;
    bridged.resolve.mockClear();
    expect(await sync.sync(publish({ members: [memberDid(3), CAROL, BOB] }))).toEqual(first);
    expect(harness.shard.commitCount).toBe(commitsBefore);
    expect(bridged.resolve).not.toHaveBeenCalled();

    commits.length = 0;
    const changed = await sync.sync(publish({ members: [BOB, memberDid(3), memberDid(4)] }));
    expect(changed).toMatchObject({ state: 'published', included: 3, listUri: first.listUri });
    expect(commits).toHaveLength(1);
    expect(commits[0]!.ops.map((op) => `${op.opType}:${op.collection}`)).toEqual([
      `delete:${LISTITEM_COLLECTION}`,
      `create:${LISTITEM_COLLECTION}`,
    ]);
  });

  it('updates the list record in place when the name changes', async () => {
    const first = await sync.sync(publish());
    commits.length = 0;
    const second = await sync.sync(publish({ name: 'Not today' }));
    expect(second.listUri).toBe(first.listUri);
    expect(commits[0]!.ops.map((op) => `${op.opType}:${op.collection}`)).toEqual([`update:${LIST_COLLECTION}`]);
    expect((await records(LIST_COLLECTION))[0]!.value['name']).toBe('Not today');
  });

  it('leaves out members with no ATProto account, never guessing a DID', async () => {
    const result = await sync.sync(publish({ members: [BOB, DAVE, 'https://pods.test/users/nobody'] }));
    expect(result).toMatchObject({ state: 'published', included: 1, leftOut: 2 });
    expect((await records(LISTITEM_COLLECTION)).map((item) => item.value['subject'])).toEqual([memberDid(1)]);
  });

  it('removes every item and then the list, and forgets it', async () => {
    await sync.sync(publish());
    commits.length = 0;
    expect(await sync.sync({ ownerWebId: TEST_CANONICAL_ID, listUri: LIST_URI, deleted: true })).toEqual({ state: 'removed' });
    expect(commits[0]!.ops.at(-1)!.collection).toBe(LIST_COLLECTION);
    expect(await records(LIST_COLLECTION)).toEqual([]);
    expect(await records(LISTITEM_COLLECTION)).toEqual([]);
    expect(redis.keys(/^at:modlist:/)).toEqual([]);
    // Removing it again (or a list never published) writes nothing.
    commits.length = 0;
    expect(await sync.sync({ ownerWebId: TEST_CANONICAL_ID, listUri: LIST_URI, deleted: true })).toEqual({ state: 'removed' });
    expect(commits).toEqual([]);
  });

  it('adopts its records at their own key when the state was lost, instead of making a second list', async () => {
    const first = await sync.sync(publish());
    redis.map.clear();
    commits.length = 0;
    const again = await sync.sync(publish({ members: [BOB, memberDid(3)] }));
    expect(again).toMatchObject({ state: 'published', listUri: first.listUri, included: 2 });
    expect(await records(LIST_COLLECTION)).toHaveLength(1);
    expect((await records(LISTITEM_COLLECTION)).map((item) => item.value['subject']).sort()).toEqual([memberDid(1), memberDid(3)].sort());
    // The adopted items stayed; only the member who left was taken out (and the list's content written again).
    expect(commits.flatMap((commit) => commit.ops).filter((op) => op.opType === 'create')).toEqual([]);

    redis.map.clear();
    expect(await sync.sync({ ownerWebId: TEST_CANONICAL_ID, listUri: LIST_URI, deleted: true })).toEqual({ state: 'removed' });
    expect(await records(LIST_COLLECTION)).toEqual([]);
    expect(await records(LISTITEM_COLLECTION)).toEqual([]);
  });

  it('keeps apart from a starter pack of the same owner in the same Redis and repo', async () => {
    const packs = new StarterPackAtSync({ ...deps });
    const pack = await packs.sync({
      curatorWebId: TEST_CANONICAL_ID,
      packUri: 'https://pods.test/users/alice/data/starter-packs/p1',
      deleted: false,
      name: 'Cozy gardeners',
      members: [BOB],
      feeds: [],
      createdAt: '2026-12-20T10:00:00.000Z',
    });
    const list = await sync.sync(publish());
    expect(pack.listUri).not.toBe(list.listUri);
    expect((await records(LIST_COLLECTION)).map((record) => record.value['purpose']).sort()).toEqual(
      ['app.bsky.graph.defs#referencelist', MODLIST_PURPOSE].sort(),
    );
    await sync.sync({ ownerWebId: TEST_CANONICAL_ID, listUri: LIST_URI, deleted: true });
    expect((await records(LIST_COLLECTION)).map((record) => record.uri)).toEqual([pack.listUri]);
    expect(await records(STARTERPACK_COLLECTION)).toHaveLength(1);
  });

  it('skips an owner with no ATProto identity managed here', async () => {
    const result = await sync.sync(publish({ ownerWebId: 'https://pods.test/users/zed', listUri: 'https://pods.test/users/zed/data/l' }));
    expect(result).toEqual({ state: 'skipped', reason: 'no ATProto identity' });
    expect(commits).toEqual([]);
  });

  it('does not advance the state when the repository refuses, and is synced only for its own owner', async () => {
    const failing = new ModerationListAtSync({
      ...deps,
      commitWriter: {
        commit: async () => {
          throw new PodRepoError(503, 'ShardUnavailable', 'down', true);
        },
        recordExists: async () => false,
      },
    });
    await expect(failing.sync(publish())).rejects.toBeInstanceOf(PodRepoError);
    await sync.sync(publish());
    await expect(sync.sync(publish({ ownerWebId: 'https://pods.test/users/bob' }))).rejects.toThrow(
      'this moderation list is synced for another owner',
    );
  });
});

describe('moderation list request parsing', () => {
  it('accepts a publish and a removal, dropping duplicate members', () => {
    expect(parseModerationListSyncRequest({ ...publish(), members: [BOB, ` ${BOB} `, memberDid(1)] })).toEqual({
      ...publish(),
      members: [BOB, memberDid(1)],
    });
    expect(parseModerationListSyncRequest({ ownerWebId: TEST_CANONICAL_ID, listUri: LIST_URI, deleted: true })).toEqual({
      ownerWebId: TEST_CANONICAL_ID,
      listUri: LIST_URI,
      deleted: true,
    });
  });

  it.each([
    ['a list on another provider', { ...publish(), listUri: 'https://elsewhere.example/l1' }],
    ['an empty name', { ...publish(), name: '  ' }],
    ['a bad date', { ...publish(), createdAt: 'yesterday' }],
    ['a member that is neither a DID nor https', { ...publish(), members: ['bob@example.com'] }],
    ['a did:key member', { ...publish(), members: ['did:key:z6Mk'] }],
    ['feeds (not a moderation list field)', { ...publish(), feeds: [] }],
    ['too many members', { ...publish(), members: Array.from({ length: MAX_MODERATION_LIST_MEMBERS + 1 }, (_, i) => memberDid(i)) }],
    ['a missing deleted', { ...publish(), deleted: undefined }],
    ['a non-object body', [1, 2]],
  ])('rejects %s', (_label, body) => {
    expect(() => parseModerationListSyncRequest(body)).toThrow();
  });
});

describe('PUT /internal/moderation-lists/atproto', () => {
  let app: FastifyInstance;
  const syncFn = vi.fn();

  async function build(options: { enabled?: boolean; sync?: boolean } = {}) {
    app = Fastify({ logger: false });
    registerModerationListAtSyncRoute(app, {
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
      url: '/internal/moderation-lists/atproto',
      payload: payload as Record<string, unknown>,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  it('needs the sidecar token and a well-formed request', async () => {
    await build();
    expect((await put(publish(), null)).statusCode).toBe(401);
    expect((await put(publish(), 'wrong')).statusCode).toBe(401);
    const bad = await put({ ...publish(), members: 'everyone' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'invalid_request' });
    expect(syncFn).not.toHaveBeenCalled();
  });

  it('answers the sync result, skipped when the feature is off, and 503 when the sync cannot run', async () => {
    await build();
    syncFn.mockResolvedValueOnce({ state: 'published', listUri: 'at://did:plc:x/app.bsky.graph.list/3k', included: 1, leftOut: 0 });
    const ok = await put(publish());
    expect(ok.json()).toEqual({ state: 'published', listUri: 'at://did:plc:x/app.bsky.graph.list/3k', included: 1, leftOut: 0 });
    expect(ok.headers['cache-control']).toBe('no-store');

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
