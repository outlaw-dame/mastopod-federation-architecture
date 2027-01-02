import { describe, expect, it, vi } from 'vitest';
import { PodRepoError } from '../../repo/PodRepoClient.js';
import { AtSpaceXrpc } from '../AtSpaceXrpc.js';
import { SpaceRepoNotifier, nextRetryAt } from '../SpaceRepoNotifier.js';

const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const ACCOUNT = 'http://localhost:3000/alice';
const AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const SPACE = `at:space/${AUTHORITY}/com.example.group/self`;
const OWN_SPACE = `at:space/${DID}/com.example.group/mine`;
const SESSION = { canonicalAccountId: ACCOUNT, did: DID, handle: 'alice.example.org', scope: 'full' } as never;
const COMMIT = { ver: 1, repo: DID, space: SPACE, rev: '3l3qo2vutsw2b', data: 'AAEC' };

function setup(binding: Record<string, unknown> = { atprotoDid: DID, status: 'active' }) {
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const records = new Set<string>();
  const podRepo = {
    spaceCall: vi.fn(async (_did: string, method: string, input: Record<string, unknown>) => {
      calls.push({ method, input });
      switch (method) {
        case 'spaceGetRecord':
          if (!records.has(`${input['collection']}/${input['rkey']}`)) {
            throw new PodRepoError(404, 'RecordNotFound', 'Record not found');
          }
          return {
            uri: `${SPACE}/${DID}/${input['collection']}/${input['rkey']}`,
            cid: 'bafyreia',
            value: { $type: input['collection'] },
            ...(input['acceptSignature'] ? { macHeaders: { signature: 'sig', 'Signature-Input': 'in' } } : {}),
          };
        case 'spaceApplyWrites': {
          const writes = input['writes'] as Array<Record<string, unknown>>;
          return {
            commit: COMMIT,
            results: writes.map((write) =>
              write['action'] === 'delete'
                ? { action: 'delete', uri: 'x' }
                : { action: write['action'], uri: `${SPACE}/${DID}/${write['collection']}/${write['rkey'] ?? 't'}`, cid: 'bafyreib' },
            ),
          };
        }
        case 'spaceClearRecords':
          return { commit: COMMIT };
        case 'spaceGetLatestCommit':
          return { commit: COMMIT };
        case 'spaceListSpaces':
          return { spaces: [{ space: SPACE, repoRev: COMMIT.rev, data: COMMIT.data }, { space: OWN_SPACE }] };
        default:
          return {};
      }
    }),
    spaceGetRepo: vi.fn(async () => ({ rev: COMMIT.rev, star: Buffer.from('star'), macHeaders: { signature: 's' } })),
  };
  const notifier = { notify: vi.fn(async () => 'sent' as const) };
  const xrpc = new AtSpaceXrpc({
    podRepo: podRepo as never,
    identityRepo: { getByCanonicalAccountId: async () => binding as never, getByAtprotoDid: async () => binding as never },
    signDelegation: async (req: { space: string }) => ({ token: `delegation-for-${req.space}` }),
    notifier,
  });
  return { xrpc, podRepo, notifier, calls, records };
}

describe('AtSpaceXrpc', () => {
  it('writes only to the caller’s own repo, then tells the space host', async () => {
    const { xrpc, notifier, calls } = setup();
    const created = await xrpc.handle(
      '/xrpc/com.atproto.space.createRecord',
      { repo: DID, space: SPACE, collection: 'com.example.note', rkey: 'a', record: { $type: 'com.example.note' } },
      SESSION,
    );
    expect(created).toMatchObject({ status: 200, body: { uri: `${SPACE}/${DID}/com.example.note/a`, cid: 'bafyreib' } });
    expect(calls[0]).toMatchObject({ method: 'spaceApplyWrites', input: { space: SPACE } });
    expect(notifier.notify).toHaveBeenCalledWith({ space: SPACE, repo: DID, repoRev: COMMIT.rev, data: COMMIT.data }, ACCOUNT);

    const other = await xrpc.handle(
      '/xrpc/com.atproto.space.createRecord',
      { repo: 'did:plc:someoneelseentirelyxxxx', space: SPACE, collection: 'com.example.note', record: {} },
      SESSION,
    );
    expect(other).toMatchObject({ status: 403 });
    const policy = await xrpc.handle(
      '/xrpc/com.atproto.space.createRecord',
      { repo: DID, space: SPACE, collection: 'com.atproto.space.policy', record: {} },
      SESSION,
    );
    expect(policy).toMatchObject({ status: 400 });
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it('putRecord creates or updates; deleteRecord of a missing record is a no-op', async () => {
    const { xrpc, calls, records, notifier } = setup();
    await xrpc.handle('/xrpc/com.atproto.space.putRecord', { repo: DID, space: SPACE, collection: 'com.example.note', rkey: 'a', record: {} }, SESSION);
    expect(calls.at(-1)?.input['writes']).toEqual([{ action: 'create', collection: 'com.example.note', rkey: 'a', value: {} }]);
    records.add('com.example.note/a');
    await xrpc.handle('/xrpc/com.atproto.space.putRecord', { repo: DID, space: SPACE, collection: 'com.example.note', rkey: 'a', record: {} }, SESSION);
    expect((calls.at(-1)?.input['writes'] as Array<Record<string, unknown>>)[0]?.['action']).toBe('update');
    const before = notifier.notify.mock.calls.length;
    const gone = await xrpc.handle('/xrpc/com.atproto.space.deleteRecord', { repo: DID, space: SPACE, collection: 'com.example.note', rkey: 'zz' }, SESSION);
    expect(gone).toMatchObject({ status: 200, body: {} });
    expect(notifier.notify.mock.calls.length).toBe(before);
  });

  it('applyWrites maps the lexicon’s typed writes; clearRecords keeps published records in the authority’s own space', async () => {
    const { xrpc, calls } = setup();
    const result = await xrpc.handle(
      '/xrpc/com.atproto.space.applyWrites',
      {
        repo: DID,
        space: SPACE,
        writes: [
          { $type: 'com.atproto.space.applyWrites#create', collection: 'com.example.note', rkey: 'a', value: {} },
          { $type: 'com.atproto.space.applyWrites#delete', collection: 'com.example.note', rkey: 'b' },
        ],
      },
      SESSION,
    );
    expect(result.body).toEqual({
      results: [
        { $type: 'com.atproto.space.applyWrites#createResult', uri: `${SPACE}/${DID}/com.example.note/a`, cid: 'bafyreib', validationStatus: 'unknown' },
        { $type: 'com.atproto.space.applyWrites#deleteResult' },
      ],
    });
    const bad = await xrpc.handle('/xrpc/com.atproto.space.applyWrites', { repo: DID, space: SPACE, writes: [{ $type: 'nope' }] }, SESSION);
    expect(bad).toMatchObject({ status: 400 });

    await xrpc.handle('/xrpc/com.atproto.space.clearRecords', { repo: DID, space: SPACE }, SESSION);
    expect(calls.at(-1)).toMatchObject({ method: 'spaceClearRecords', input: { keep: [] } });
    await xrpc.handle('/xrpc/com.atproto.space.clearRecords', { repo: DID, space: OWN_SPACE }, SESSION);
    expect(calls.at(-1)?.input['keep']).toEqual(['com.atproto.space.policy', 'com.atproto.memberspace.member']);
  });

  it('reads the caller’s own repo, with MAC headers on request; another repo is not found', async () => {
    const { xrpc, records } = setup();
    records.add('com.example.note/a');
    const read = await xrpc.handle(
      '/xrpc/com.atproto.space.getRecord',
      { space: SPACE, repo: DID, collection: 'com.example.note', rkey: 'a' },
      SESSION,
      { 'accept-signature': 'mac=("atproto-space-record";sf)' },
    );
    expect(read.status).toBe(200);
    expect(read.headers).toMatchObject({ vary: 'Accept-Signature', signature: 'sig', 'signature-input': 'in' });
    expect(read.headers['access-control-expose-headers']).toContain('atproto-space-record');

    const commit = await xrpc.handle('/xrpc/com.atproto.space.getLatestCommit', { space: SPACE, repo: DID }, SESSION);
    expect(commit.body).toEqual({ commit: { ...COMMIT, data: { $bytes: COMMIT.data } } });

    const star = await xrpc.handle('/xrpc/com.atproto.space.getRepo', { space: SPACE, repo: DID }, SESSION);
    expect(star.headers['content-type']).toBe('application/vnd.dasl.star');
    expect(Buffer.isBuffer(star.body)).toBe(true);

    const spaces = await xrpc.handle('/xrpc/com.atproto.space.listSpaces', {}, SESSION);
    expect(spaces.body).toEqual({
      spaces: [{ space: SPACE, repoRev: COMMIT.rev, data: { $bytes: COMMIT.data } }, { space: OWN_SPACE }],
    });

    const otherRepo = await xrpc.handle('/xrpc/com.atproto.space.getLatestCommit', { space: SPACE, repo: 'did:plc:someoneelseentirelyxxxx' }, SESSION);
    expect(otherRepo).toMatchObject({ status: 400, body: { error: 'RepoNotFound' } });
  });

  it('signs a delegation token for one space, for the account itself', async () => {
    const { xrpc } = setup();
    const result = await xrpc.handle('/xrpc/com.atproto.space.getDelegationToken', { space: SPACE }, SESSION);
    expect(result).toMatchObject({ status: 200, body: { token: `delegation-for-${SPACE}` } });
    expect(await xrpc.handle('/xrpc/com.atproto.space.getDelegationToken', { space: 'https://x' }, SESSION)).toMatchObject({
      status: 400,
    });
  });

  it('refuses a taken-down account, and writes from a deactivated one', async () => {
    const suspended = setup({ atprotoDid: DID, status: 'suspended' });
    expect(await suspended.xrpc.handle('/xrpc/com.atproto.space.listSpaces', {}, SESSION)).toMatchObject({
      status: 400,
      body: { error: 'RepoTakendown' },
    });
    const deactivated = setup({ atprotoDid: DID, status: 'deactivated' });
    expect(
      await deactivated.xrpc.handle('/xrpc/com.atproto.space.createRecord', { repo: DID, space: SPACE, collection: 'com.example.note', record: {} }, SESSION),
    ).toMatchObject({ status: 400, body: { error: 'RepoDeactivated' } });
    expect((await deactivated.xrpc.handle('/xrpc/com.atproto.space.listSpaces', {}, SESSION)).status).toBe(200);
  });
});

/** Just enough of Redis for the notifier: a hash, SET NX PX, and its four scripts. */
function fakeRedis() {
  const hash = new Map<string, string>();
  const keys = new Map<string, string>();
  const rev = (raw: string | undefined) => (raw ? (JSON.parse(raw) as { repoRev: string }).repoRev : undefined);
  return {
    hash,
    async hdel(_key: string, field: string) {
      return hash.delete(field) ? 1 : 0;
    },
    async hgetall() {
      return Object.fromEntries(hash);
    },
    async set(key: string, value: string, ..._args: unknown[]) {
      if (keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async eval(script: string, _n: number, _key: string, ...args: string[]) {
      if (script.includes('PEXPIRE')) return keys.get(_key) === args[0] ? 1 : 0;
      const [field, a, b] = args as [string, string, string];
      const current = hash.get(field);
      if (script.includes(">= ARGV[3]")) {
        if (current && (rev(current) as string) >= b) return 0;
        hash.set(field, a);
        return 1;
      }
      if (script.includes('~= ARGV[3]')) {
        if (!current || rev(current) !== b) return 0;
        hash.set(field, a);
        return 1;
      }
      // delete if rev
      if (!current) return 0;
      if ((rev(current) as string) > a) return 0;
      hash.delete(field);
      return 1;
    },
  };
}

describe('SpaceRepoNotifier', () => {
  const update = { space: SPACE, repo: DID, repoRev: '3l3qo2vutsw2b', data: 'AAEC' };

  function make(fetchImpl: typeof fetch, opts: { local?: boolean; status?: () => 'active' | 'held' | 'gone' } = {}) {
    const redis = fakeRedis();
    let now = 1_000_000;
    const signs: Array<Record<string, string>> = [];
    const notifier = new SpaceRepoNotifier({
      redis: redis as never,
      resolvePdsEndpoint: async () => 'https://pds.example.com',
      isLocalAccount: async () => opts.local ?? false,
      signServiceAuth: async (req) => {
        signs.push(req);
        return { token: 'tok' };
      },
      ...(opts.status ? { accountStatus: async () => opts.status!() } : {}),
      fetchImpl,
      now: () => now,
    });
    return { notifier, redis, signs, advance: (ms: number) => (now += ms) };
  }

  it('posts notifyRepoUpdate to the authority’s PDS with a space-host token', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const { notifier, signs, redis } = make(fetchImpl as never);
    expect(await notifier.notify(update, ACCOUNT)).toBe('sent');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://pds.example.com/xrpc/com.atproto.space.notifyRepoUpdate');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(JSON.parse(String(init.body))).toEqual({ space: SPACE, repo: DID, repoRev: update.repoRev, data: { $bytes: 'AAEC' } });
    expect(signs[0]).toEqual({ canonicalAccountId: ACCOUNT, did: DID, aud: `${AUTHORITY}#atproto_pds`, lxm: 'com.atproto.space.notifyRepoUpdate' });
    expect(redis.hash.size).toBe(0);
  });

  it('keeps a retryable failure, newest rev only, and retries it when its time comes', async () => {
    let status = 503;
    const fetchImpl = vi.fn(async () => new Response('{}', { status }));
    const { notifier, redis, advance } = make(fetchImpl as never);
    expect(await notifier.notify(update, ACCOUNT)).toBe('queued');
    expect(await notifier.notify({ ...update, repoRev: '3l3qo2vutsw2a' }, ACCOUNT)).toBe('queued');
    expect([...redis.hash.values()].map((raw) => JSON.parse(raw).repoRev)).toEqual([update.repoRev]);

    // Not due yet.
    await notifier.retryPending();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    advance(2 * 60_000);
    status = 200;
    await notifier.retryPending();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(redis.hash.size).toBe(0);
  });

  it('drops what cannot succeed, and does not call out for a space hosted here', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 400 }));
    const { notifier, redis } = make(fetchImpl as never);
    expect(await notifier.notify(update, ACCOUNT)).toBe('dropped');
    expect(redis.hash.size).toBe(0);
    const local = make(fetchImpl as never, { local: true });
    expect(await local.notifier.notify(update, ACCOUNT)).toBe('local');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('holds retries while the account is taken down or deactivated, and drops them once it is gone', async () => {
    let status: 'active' | 'held' | 'gone' = 'held';
    let answer = 503;
    const fetchImpl = vi.fn(async () => new Response('{}', { status: answer }));
    const { notifier, redis, advance } = make(fetchImpl as never, { status: () => status });
    expect(await notifier.notify(update, ACCOUNT)).toBe('queued');
    advance(2 * 60_000);
    await notifier.retryPending();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(redis.hash.size).toBe(1);
    status = 'active';
    answer = 200;
    advance(5 * 60_000);
    await notifier.retryPending();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(redis.hash.size).toBe(0);

    answer = 503;
    expect(await notifier.notify(update, ACCOUNT)).toBe('queued');
    status = 'gone';
    advance(5 * 60_000);
    await notifier.retryPending();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(redis.hash.size).toBe(0);
  });

  it('backs off from one minute to one hour', () => {
    expect(nextRetryAt(1, 0)).toBeGreaterThanOrEqual(30_000);
    expect(nextRetryAt(1, 0)).toBeLessThanOrEqual(60_000);
    expect(nextRetryAt(20, 0)).toBeLessThanOrEqual(3_600_000);
    expect(nextRetryAt(20, 0)).toBeGreaterThanOrEqual(1_800_000);
  });
});
