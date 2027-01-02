/** The com.atproto.server methods with which an account leaves for another server, over the whole XRPC path. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBlobLifecycleIndex, AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import { DefaultAtBlobStore } from '../blob/AtBlobStore.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import {
  buildPodRepoHarness,
  TEST_CANONICAL_ID,
  TEST_DID,
  TEST_HANDLE,
  TEST_PASSWORD,
  type PodRepoHarness,
} from '../tests/support/podRepoHarness.js';
import { AtAccountServerXrpc } from './AtAccountServerXrpc.js';
import { AtPlcIdentityXrpc, type AtPodPlcAnswer } from './AtPlcIdentityXrpc.js';
import { applyIdentityProjectionLocally } from './IdentityBindingSyncService.js';

const NEW_SERVER = 'did:web:pds.new.example';
const CREATE_ACCOUNT = 'com.atproto.server.createAccount';
let harness: PodRepoHarness;
afterEach(() => harness?.close());

/** ActivityPods as far as these methods reach it: it keeps the status, the sidecar takes it over. */
async function start(answers: Partial<Record<string, AtPodPlcAnswer>> = {}) {
  const store = new DefaultAtBlobStore();
  const blobs = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex());
  const calls: Array<[string, Record<string, unknown>]> = [];
  const signServiceAuth = vi.fn(async () => ({ token: 'a.service.token' }));
  let status: IdentityBinding['status'] = 'active';
  let accountServer!: AtAccountServerXrpc;
  harness = await buildPodRepoHarness({
    xrpc: ({ identityRepo }) => ({
      blobStore: store,
      blobLifecycle: blobs,
      accountStatus: async (did: string) => (await identityRepo.getByAtprotoDid(did))?.status ?? null,
    }),
    bridge: ({ identityRepo, shard }) => {
      accountServer = new AtAccountServerXrpc({
        pod: {
          call: async (method, payload) => {
            calls.push([method, payload]);
            const answer = answers[method];
            if (answer) return answer;
            if (method === 'account-status') {
              return {
                status: 200,
                body: {
                  email: 'alice@example.com', emailConfirmed: true, validDid: true,
                  repoCommit: 'bafyhead', repoRev: '3krev', repoBlocks: 7, indexedRecords: 5, expectedBlobs: 2,
                },
              };
            }
            status = method === 'activate' ? 'active' : 'deactivated';
            shard.setStatus(TEST_DID, status === 'active' ? undefined : status);
            return { status: 200, body: {} };
          },
        },
        identityRepo,
        signServiceAuth,
        syncAccount: async () => {
          await identityRepo.update({ ...(await identityRepo.getByAtprotoDid(TEST_DID))!, status });
        },
        blobs,
        preferenceCount: async () => 3,
      });
      return { accountServer };
    },
  });
  const { app } = harness;
  const signIn = async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/xrpc/com.atproto.server.createSession',
      payload: { identifier: TEST_HANDLE, password: TEST_PASSWORD },
    });
    return res.json() as { accessJwt: string; refreshJwt: string; active?: boolean; status?: string };
  };
  const { accessJwt } = await signIn();
  const as = { authorization: `Bearer ${accessJwt}` };
  const get = (method: string, query: Record<string, string> = {}, headers: Record<string, string> = as) =>
    app.inject({ method: 'GET', url: `/xrpc/com.atproto.${method}?${new URLSearchParams(query)}`, headers });
  const post = (method: string, payload?: object, headers: Record<string, string> = as) =>
    app.inject({ method: 'POST', url: `/xrpc/com.atproto.${method}`, headers, ...(payload ? { payload } : {}) });
  return { app, get, post, signIn, calls, signServiceAuth, accountServer, blobs };
}

const session = (more: Partial<AtSessionContext> = {}): AtSessionContext => ({
  canonicalAccountId: TEST_CANONICAL_ID,
  did: TEST_DID,
  handle: TEST_HANDLE,
  scope: 'full',
  ...more,
});
const SERVER = '/xrpc/com.atproto.server.';

describe('getServiceAuth', () => {
  it('gives a token to create the account at the new server, and for nothing else', async () => {
    const { get, signServiceAuth } = await start();
    const res = await get('server.getServiceAuth', { aud: NEW_SERVER, lxm: CREATE_ACCOUNT });
    expect([res.statusCode, res.json()]).toEqual([200, { token: 'a.service.token' }]);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(signServiceAuth).toHaveBeenCalledWith({
      canonicalAccountId: TEST_CANONICAL_ID, did: TEST_DID, aud: NEW_SERVER, lxm: CREATE_ACCOUNT,
    });
    for (const query of [
      { aud: NEW_SERVER },
      { aud: NEW_SERVER, lxm: 'com.atproto.identity.signPlcOperation' },
      { aud: 'https://pds.new.example', lxm: CREATE_ACCOUNT },
      { lxm: CREATE_ACCOUNT },
    ]) {
      expect((await get('server.getServiceAuth', query as Record<string, string>)).statusCode).toBe(400);
    }
    expect(signServiceAuth).toHaveBeenCalledTimes(1);
  });

  it('lets it live as long as asked, up to an hour', async () => {
    const { get, signServiceAuth } = await start();
    const now = Math.floor(Date.now() / 1000);
    const ask = (exp: string) => get('server.getServiceAuth', { aud: NEW_SERVER, lxm: CREATE_ACCOUNT, exp });
    expect((await ask(String(now + 1800))).statusCode).toBe(200);
    expect(signServiceAuth).toHaveBeenLastCalledWith(expect.objectContaining({ exp: now + 1800 }));
    for (const exp of [String(now - 5), String(now + 4000), 'soon', '-1']) {
      expect((await ask(exp)).json().error).toBe('BadExpiration');
    }
  });

  it('needs the account password, or an OAuth token that names the call', async () => {
    const { accountServer, get } = await start();
    const input = { aud: NEW_SERVER, lxm: CREATE_ACCOUNT };
    const ask = (more: Partial<AtSessionContext>) => accountServer.handle(`${SERVER}getServiceAuth`, input, session(more));
    expect((await get('server.getServiceAuth', input, {})).statusCode).toBe(401);
    expect((await ask({ scope: 'app_password_restricted' })).status).toBe(400);
    expect((await ask({ oauthScopes: ['atproto', 'transition:generic'] })).status).toBe(403);
    expect((await ask({ oauthScopes: ['atproto', `rpc:${CREATE_ACCOUNT}?aud=*`] })).status).toBe(200);
  });
});

describe('getSession and checkAccountStatus', () => {
  it('say what is kept here, and the address only to the owner', async () => {
    const { get, accountServer, blobs } = await start();
    expect((await get('server.getSession')).json()).toEqual({
      did: TEST_DID, handle: TEST_HANDLE, email: 'alice@example.com', emailConfirmed: true, active: true,
    });
    const narrow = await accountServer.handle(`${SERVER}getSession`, {}, session({ scope: 'app_password_restricted' }));
    expect(narrow.body).not.toHaveProperty('email');

    await blobs.linkImported(TEST_DID, [
      { cid: 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku', recordUris: [`at://${TEST_DID}/a.b.c/1`] },
    ]);
    expect((await get('server.checkAccountStatus')).json()).toEqual({
      activated: true, validDid: true, repoCommit: 'bafyhead', repoRev: '3krev', repoBlocks: 7, indexedRecords: 5,
      privateStateValues: 3, expectedBlobs: 2, importedBlobs: 1,
    });
  });
});

describe('deactivateAccount and activateAccount', () => {
  const READS: Array<[string, Record<string, string>]> = [
    ['sync.getRepo', { did: TEST_DID }],
    ['sync.getLatestCommit', { did: TEST_DID }],
    ['sync.listBlobs', { did: TEST_DID }],
    ['repo.listRecords', { repo: TEST_DID, collection: 'app.bsky.feed.post' }],
    ['repo.describeRepo', { repo: TEST_DID }],
  ];

  it('turn the account off for everyone but its owner, and on again', async () => {
    const { get, post, signIn, calls } = await start();
    const write = () =>
      post('repo.createRecord', {
        repo: TEST_DID,
        collection: 'app.bsky.feed.post',
        record: { $type: 'app.bsky.feed.post', text: 'hello', createdAt: new Date().toISOString() },
      });
    expect((await write()).statusCode).toBe(200);
    for (const [method, query] of READS) expect((await get(method, query, {})).statusCode, method).toBe(200);

    const off = await post('server.deactivateAccount', { deleteAfter: '2027-03-01T00:00:00.000Z' });
    expect([off.statusCode, off.body]).toEqual([200, '']);
    expect(calls.at(-1)).toEqual(['deactivate', { canonicalAccountId: TEST_CANONICAL_ID, did: TEST_DID }]);

    for (const [method, query] of READS) {
      const refused = await get(method, query, {});
      expect([refused.statusCode, refused.json().error], method).toEqual([400, 'RepoDeactivated']);
      expect((await get(method, query)).statusCode, `${method}, as the owner`).toBe(200);
      // A second name beside the one the route reads opens nothing.
      const both = await get(method, { did: 'x', repo: 'x', ...query }, {});
      expect(both.statusCode, `${method}, naming two`).toBe(400);
    }
    expect((await get('server.getServiceAuth', { aud: NEW_SERVER, lxm: CREATE_ACCOUNT })).json().error).toBe('AccountDeactivated');
    expect((await get('sync.getRepoStatus', { did: TEST_DID }, {})).json()).toMatchObject({
      active: false, status: 'deactivated',
    });
    expect((await write()).statusCode).toBeGreaterThanOrEqual(400);

    // The owner can still sign in, to see its state or to come back.
    const again = await signIn();
    expect(again).toMatchObject({ active: false, status: 'deactivated' });
    expect((await get('server.getSession')).json()).toMatchObject({ active: false, status: 'deactivated' });
    expect((await get('server.checkAccountStatus')).json()).toMatchObject({ activated: false });
    const renewed = await post('server.refreshSession', undefined, { authorization: `Bearer ${again.refreshJwt}` });
    expect(renewed.json()).toMatchObject({ active: false, status: 'deactivated' });

    expect((await post('server.activateAccount')).statusCode).toBe(200);
    expect(await signIn()).toMatchObject({ active: true });
    expect((await write()).statusCode).toBe(200);
  });

  it('need the account password, or an OAuth token that may manage the account', async () => {
    const { accountServer, post, calls } = await start();
    expect((await post('server.deactivateAccount', {}, {})).statusCode).toBe(401);
    const off = (more: Partial<AtSessionContext>) => accountServer.handle(`${SERVER}deactivateAccount`, {}, session(more));
    expect((await off({ scope: 'app_password_restricted' })).status).toBe(400);
    expect((await off({ oauthScopes: ['atproto', 'transition:generic'] })).status).toBe(403);
    expect((await off({ oauthScopes: ['atproto', 'account:status'] })).status).toBe(403);
    expect(calls).toEqual([]);
    expect((await off({ oauthScopes: ['atproto', 'account:status?action=manage'] })).status).toBe(200);
  });

  it('cannot undo a takedown, and say why ActivityPods refused', async () => {
    const { get, post, calls } = await start({
      activate: { status: 400, body: { type: 'InvalidRequest', message: 'The account is active there' } },
    });
    const refused = await post('server.activateAccount');
    expect([refused.statusCode, refused.json().message]).toEqual([400, 'The account is active there']);
    const binding = (await harness.identityRepo.getByAtprotoDid(TEST_DID))!;
    await harness.identityRepo.update({ ...binding, status: 'suspended' });
    const before = calls.length;
    for (const method of ['server.activateAccount', 'server.deactivateAccount']) {
      expect((await post(method)).json().error).toBe('AccountTakedown');
    }
    expect(calls).toHaveLength(before);
    expect((await get('repo.listRecords', { repo: TEST_DID, collection: 'a.b.c' })).json().error).toBe('RepoSuspended');
    const identity = new AtPlcIdentityXrpc({
      pod: { call: async () => { throw new Error('not asked'); } },
      accountStatus: async () => 'suspended',
    });
    const signed = await identity.handle('/xrpc/com.atproto.identity.signPlcOperation', {}, session());
    expect(signed.body).toMatchObject({ error: 'AccountTakedown' });
  });

  it('a takedown outlives what ActivityPods says of the account', async () => {
    await start();
    const { identityRepo } = harness;
    const binding = (await identityRepo.getByAtprotoDid(TEST_DID))!;
    const sync = (status: 'active' | 'deactivated') =>
      applyIdentityProjectionLocally(
        {
          canonicalAccountId: TEST_CANONICAL_ID, webId: binding.webId!, atprotoDid: TEST_DID, atprotoHandle: TEST_HANDLE,
          atSigningKeyRef: 'signing', atRotationKeyRef: 'rotation', status,
        } as never,
        { identityBindingRepository: identityRepo },
      );
    await identityRepo.update({ ...binding, status: 'suspended', statusBeforeTakedown: 'active' });
    for (const status of ['deactivated', 'active', 'deactivated'] as const) {
      await sync(status);
      expect(await identityRepo.getByAtprotoDid(TEST_DID)).toMatchObject({ status: 'suspended', statusBeforeTakedown: status });
    }
  });
});
