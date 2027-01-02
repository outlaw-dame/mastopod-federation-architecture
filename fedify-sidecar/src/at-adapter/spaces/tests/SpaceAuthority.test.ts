import { P256Keypair, Secp256k1Keypair } from '@atproto/crypto';
import { createDelegationToken, parseSpaceToken } from '@atproto/space';
import { describe, expect, it, vi } from 'vitest';
import { SpaceAuthority } from '../SpaceAuthority.js';
import { ClientAttestationError } from '../ClientAttestationVerifier.js';
import { SpaceCredentials } from '../SpaceCredentials.js';
import { SpaceSyncers } from '../SpaceSyncers.js';
import { SpaceRepoNotifier } from '../SpaceRepoNotifier.js';

const AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const MEMBER = 'did:plc:abcdefghijklmnopqrstuvwx';
const STRANGER = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const SPACE = `at:space/${AUTHORITY}/com.example.group/self`;
const DIGEST = Buffer.alloc(32, 7).toString('base64');
const MEMBERSPACE = { $type: 'com.atproto.memberspace.policy', publicRead: false, publicWrite: false };

function fakeRedis() {
  const keys = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const hash = (key: string) => hashes.get(key) ?? hashes.set(key, new Map()).get(key)!;
  return {
    keys,
    hashes,
    async set(key: string, value: string, ...args: unknown[]) {
      if (args.includes('NX') && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async exists(key: string) {
      return keys.has(key) ? 1 : 0;
    },
    async incr(key: string) {
      const next = Number(keys.get(key) ?? '0') + 1;
      keys.set(key, String(next));
      return next;
    },
    async pexpire() {
      return 1;
    },
    async hget(key: string, field: string) {
      return hash(key).get(field) ?? null;
    },
    async hset(key: string, field: string, value: string) {
      hash(key).set(field, value);
      return 1;
    },
    async hdel(key: string, field: string) {
      return hash(key).delete(field) ? 1 : 0;
    },
    async hgetall(key: string) {
      return Object.fromEntries(hash(key));
    },
    async eval() {
      return 0;
    },
  };
}

/** An inter-service token as @atproto/xrpc-server createServiceJwt makes it. */
async function serviceJwt(keypair: Secp256k1Keypair, claims: Record<string, unknown>) {
  const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ typ: 'JWT', alg: 'ES256K' })}.${enc({ iat: now, exp: now + 60, jti: Math.random().toString(16).slice(2), ...claims })}`;
  return `${input}.${Buffer.from(await keypair.sign(Buffer.from(input))).toString('base64url')}`;
}

function docFor(did: string, key: Secp256k1Keypair, services: Array<Record<string, unknown>> = []) {
  return {
    id: did,
    verificationMethod: [{ id: `${did}#atproto`, type: 'Multikey', publicKeyMultibase: key.did().slice('did:key:'.length) }],
    service: services,
  };
}

async function world(
  opts: {
    policy?: Record<string, unknown>;
    members?: Record<string, { read: boolean; write: boolean }>;
    attestations?: { verify(token: string, aud: string): Promise<string> };
  } = {},
) {
  const memberKey = await Secp256k1Keypair.create();
  const authorityKey = await Secp256k1Keypair.create();
  const docs: Record<string, Record<string, unknown>> = {
    [MEMBER]: docFor(MEMBER, memberKey),
    [AUTHORITY]: docFor(AUTHORITY, authorityKey),
  };
  const redis = fakeRedis();
  const state = {
    policy: opts.policy ?? MEMBERSPACE,
    members: opts.members ?? { [MEMBER]: { read: true, write: true } },
    deleted: false,
    registered: false,
    spaceRev: undefined as string | undefined,
    writers: [] as Array<Record<string, unknown>>,
    registrations: [] as Array<Record<string, unknown>>,
  };
  const spaceCall = vi.fn(async (did: string, method: string, input: Record<string, unknown>) => {
    expect(did).toBe(AUTHORITY);
    switch (method) {
      case 'spaceGet':
        return { space: SPACE, policy: state.policy };
      case 'spaceGetMember':
        return { member: state.members[input['member'] as string] ?? null };
      case 'spaceRecordWriter': {
        state.spaceRev = '3l3qo2vutsw2c';
        state.writers.push(input);
        return { entry: { repo: input['repo'], repoRev: input['repoRev'], data: input['data'], spaceRev: state.spaceRev } };
      }
      case 'spaceSyncState':
        return state.deleted
          ? { deleted: true }
          : { deleted: false, policy: state.policy, registered: state.registered, ...(state.spaceRev ? { spaceRev: state.spaceRev } : {}) };
      case 'spacePutNotifyRegistration':
        state.registrations.push(input);
        return { ok: true };
      case 'spaceClaimNotifyTargets':
        return { active: [{ endpoint: 'https://sync.example', token: 'tok' }], lapsed: [] };
      case 'spaceListWriters':
        return { repos: [{ repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: DIGEST, spaceRev: '3l3qo2vutsw2c' }], cursor: '3l3qo2vutsw2c' };
      case 'spaceCreate':
        return { space: SPACE, commit: { ver: 1, repo: AUTHORITY, space: SPACE, rev: '3l3qo2vutsw2d', data: DIGEST } };
      default:
        throw new Error(`unexpected ${method}`);
    }
  });
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? '{}'));
    if (url.endsWith('/xrpc/com.atproto.space.confirmRegistration')) {
      return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  const credentials = new SpaceCredentials({
    redis: redis as never,
    resolveDidDocument: async (did) => docs[did] ?? null,
    isLocalAccount: async (did) => did === AUTHORITY,
  });
  const syncers = new SpaceSyncers({ redis: redis as never, fetchImpl: fetchImpl as never });
  const signCredential = vi.fn(async (req: { space: string; keyId: string }) => ({
    token: `credential:${req.space}:${req.keyId}`,
    exp: Math.floor(Date.now() / 1000) + 600,
  }));
  const authority = new SpaceAuthority({
    podRepo: { spaceCall } as never,
    identityRepo: {
      getByAtprotoDid: async (did: string) =>
        did === AUTHORITY ? ({ atprotoDid: AUTHORITY, canonicalAccountId: 'acct', status: 'active' } as never) : null,
    },
    credentials,
    syncers,
    redis: redis as never,
    resolveDidDocument: async (did) => docs[did] ?? null,
    signCredential,
    signServiceAuth: vi.fn(async () => ({ token: 'svc' })),
    ...(opts.attestations ? { attestations: opts.attestations } : {}),
    fetchImpl: fetchImpl as never,
  });
  return { authority, memberKey, authorityKey, spaceCall, fetchImpl, state, signCredential, redis, docs, signServiceAuth: authority['options'].signServiceAuth as ReturnType<typeof vi.fn> };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('SpaceAuthority: notifyRepoUpdate', () => {
  it('records a member write under a service token from the member, and tells the syncers', async () => {
    const { authority, memberKey, state, fetchImpl } = await world();
    const token = await serviceJwt(memberKey, { iss: MEMBER, aud: `${AUTHORITY}#atproto_pds`, lxm: 'com.atproto.space.notifyRepoUpdate' });
    const result = await authority.notifyRepoUpdate(
      { space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: { $bytes: DIGEST } },
      { authorization: `Bearer ${token}` },
    );
    expect(result.status).toBe(200);
    expect(state.writers).toEqual([{ space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: DIGEST }]);
    await flush();
    const notice = fetchImpl.mock.calls.find(([url]) => String(url).endsWith('notifySpaceUpdate'));
    expect(JSON.parse(String(notice?.[1].body))).toEqual({
      space: SPACE,
      token: 'tok',
      update: {
        $type: 'com.atproto.space.defs#repoWrite',
        repo: MEMBER,
        repoRev: '3l3qo2vutsw2b',
        data: { $bytes: DIGEST },
        spaceRev: '3l3qo2vutsw2c',
      },
    });
  });

  it('refuses a notice for another repo, for another authority, or from an account without write', async () => {
    const { authority, memberKey, state } = await world({ members: { [MEMBER]: { read: true, write: false } } });
    const forOther = await serviceJwt(memberKey, { iss: MEMBER, aud: `${AUTHORITY}#atproto_pds`, lxm: 'com.atproto.space.notifyRepoUpdate' });
    await expect(
      authority.notifyRepoUpdate({ space: SPACE, repo: STRANGER, repoRev: '3l3qo2vutsw2b', data: { $bytes: DIGEST } }, { authorization: `Bearer ${forOther}` }),
    ).rejects.toMatchObject({ status: 403 });
    const wrongAud = await serviceJwt(memberKey, { iss: MEMBER, aud: `${STRANGER}#atproto_pds`, lxm: 'com.atproto.space.notifyRepoUpdate' });
    await expect(
      authority.notifyRepoUpdate({ space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: { $bytes: DIGEST } }, { authorization: `Bearer ${wrongAud}` }),
    ).rejects.toMatchObject({ status: 403 });
    const ok = await serviceJwt(memberKey, { iss: MEMBER, aud: AUTHORITY, lxm: 'com.atproto.space.notifyRepoUpdate' });
    await expect(
      authority.notifyRepoUpdate({ space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: { $bytes: DIGEST } }, { authorization: `Bearer ${ok}` }),
    ).rejects.toMatchObject({ status: 403, message: 'Repo is not authorized to write to the space' });
    expect(state.writers).toEqual([]);
    await expect(
      authority.notifyRepoUpdate({ space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: { $bytes: DIGEST } }, {}),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('takes a public write from a non-member under publicWrite, and never from a member without write', async () => {
    const { authority } = await world({
      policy: { ...MEMBERSPACE, publicWrite: true },
      members: { [MEMBER]: { read: true, write: false } },
    });
    await expect(
      authority.processRepoUpdate({ space: SPACE, repo: STRANGER, repoRev: '3l3qo2vutsw2b', data: DIGEST }),
    ).resolves.toBeUndefined();
    await expect(
      authority.processRepoUpdate({ space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: DIGEST }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('SpaceAuthority: authorizeSpaceSync', () => {
  it('issues a credential for a member under its delegation token, used once; registers a confirmed endpoint', async () => {
    const { authority, memberKey, signCredential, state, fetchImpl } = await world();
    const holder = await P256Keypair.create();
    const delegationToken = await createDelegationToken({
      iss: MEMBER,
      sub: SPACE,
      aud: `${AUTHORITY}#atproto_pds`,
      keypair: memberKey,
    } as never);
    const result = await authority.authorizeSpaceSync({
      space: SPACE,
      credentialKey: holder.did(),
      delegationToken,
      notify: { endpoint: 'https://sync.example', token: 'tok' },
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ credential: `credential:${SPACE}:${holder.did()}` });
    expect(signCredential).toHaveBeenCalledWith({ canonicalAccountId: 'acct', did: AUTHORITY, space: SPACE, keyId: holder.did() });
    expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('confirmRegistration'))).toBe(true);
    expect(state.registrations).toEqual([
      expect.objectContaining({ space: SPACE, endpoint: 'https://sync.example', token: 'tok', expiresAt: expect.any(String) }),
    ]);
    // The same delegation token is refused the second time.
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), delegationToken }),
    ).rejects.toMatchObject({ error: 'InvalidDelegationToken' });
  });

  it('answers SpaceNotFound to an account the policy refuses, and withdraws its registration', async () => {
    const { authority, state } = await world();
    const strangerKey = await Secp256k1Keypair.create();
    const holder = await P256Keypair.create();
    // Without a delegation token the reader is no account; a memberspace without publicRead refuses it.
    await expect(
      authority.authorizeSpaceSync({
        space: SPACE,
        credentialKey: holder.did(),
        notify: { endpoint: 'https://sync.example', token: 'tok' },
      }),
    ).rejects.toMatchObject({ error: 'SpaceNotFound' });
    expect(state.registrations).toEqual([expect.objectContaining({ remove: true })]);
    // A delegation token signed by someone else's key does not verify.
    const forged = await createDelegationToken({ iss: MEMBER, sub: SPACE, aud: `${AUTHORITY}#atproto_pds`, keypair: strangerKey } as never);
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), delegationToken: forged }),
    ).rejects.toMatchObject({ error: 'InvalidDelegationToken' });
    await expect(authority.authorizeSpaceSync({ space: SPACE, credentialKey: 'did:key:z6Mk' })).rejects.toMatchObject({ status: 400 });
  });

  it('answers SpaceDeleted for a deleted space to anyone, and refuses an endpoint that does not confirm', async () => {
    const { authority, state, fetchImpl } = await world({ policy: { ...MEMBERSPACE, publicRead: true } });
    const holder = await P256Keypair.create();
    fetchImpl.mockImplementation(async () => new Response(JSON.stringify({ challenge: 'wrong' }), { status: 200 }));
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), notify: { endpoint: 'https://sync.example', token: 'tok' } }),
    ).rejects.toMatchObject({ error: 'RegistrationNotConfirmed' });
    // A public-read space answers a reader without a delegation token.
    await expect(authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did() })).resolves.toMatchObject({ status: 200 });
    state.deleted = true;
    await expect(authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did() })).rejects.toMatchObject({
      error: 'SpaceDeleted',
    });
  });

  it('admits only the allowed apps of a memberspace, each shown by its client attestation', async () => {
    const audiences: string[] = [];
    const attestations = {
      async verify(token: string, aud: string) {
        audiences.push(aud);
        if (token === 'bad') throw new ClientAttestationError('Invalid client attestation');
        return token;
      },
    };
    const { authority } = await world({ policy: { ...MEMBERSPACE, publicRead: true, allowedApps: ['https://app.example'] }, attestations });
    const holder = await P256Keypair.create();
    await expect(authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did() })).rejects.toMatchObject({
      error: 'AppNotAuthorized',
    });
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), clientAttestation: 'https://other.example' }),
    ).rejects.toMatchObject({ error: 'AppNotAuthorized' });
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), clientAttestation: 'https://app.example' }),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), clientAttestation: 'bad' }),
    ).rejects.toMatchObject({ error: 'InvalidClientAttestation' });
    expect(audiences.every((aud) => aud === `${AUTHORITY}#atproto_pds`)).toBe(true);
  });

  it('refuses an attestation it cannot check, even for a space that names no apps', async () => {
    const { authority } = await world({ policy: { ...MEMBERSPACE, publicRead: true } });
    const holder = await P256Keypair.create();
    await expect(
      authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did(), clientAttestation: 'x' }),
    ).rejects.toMatchObject({ error: 'InvalidClientAttestation' });
  });
});

describe('SpaceAuthority: owner methods and listWriters', () => {
  it('createSpace records the published policy commit in the writer set; other authorities are refused', async () => {
    const { authority, state } = await world();
    const session = { did: AUTHORITY, canonicalAccountId: 'acct' } as never;
    const created = await authority.owner('/xrpc/com.atproto.space.createSpace', { spaceType: 'com.example.group', skey: 'self', policy: MEMBERSPACE }, session);
    expect(created.body).toEqual({ space: SPACE });
    expect(state.writers).toEqual([{ space: SPACE, repo: AUTHORITY, repoRev: '3l3qo2vutsw2d', data: DIGEST }]);
    await expect(
      authority.owner('/xrpc/com.atproto.space.getSpace', { space: `at:space/${MEMBER}/com.example.group/self` }, session),
    ).rejects.toMatchObject({ error: 'NotAuthorized' });
  });

  it('lists writers under a credential whose audience is the authority, for that space only', async () => {
    const { authority } = await world();
    const credential = { space: SPACE, iss: AUTHORITY, audience: AUTHORITY, jti: 'x' };
    const listed = await authority.listWriters({ space: SPACE }, credential);
    expect(listed.body).toEqual({
      cursor: '3l3qo2vutsw2c',
      repos: [
        { $type: 'com.atproto.space.defs#repoWrite', repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: { $bytes: DIGEST }, spaceRev: '3l3qo2vutsw2c' },
      ],
    });
    await expect(authority.listWriters({ space: SPACE }, { ...credential, audience: MEMBER })).rejects.toMatchObject({
      error: 'BadSpaceAudience',
    });
    await expect(
      authority.listWriters({ space: SPACE }, { ...credential, space: `at:space/${AUTHORITY}/com.example.group/two` }),
    ).rejects.toMatchObject({ error: 'InvalidCredential' });
  });
});

describe('SpaceRepoNotifier with a local authority', () => {
  it('hands the notice to the authority here; a refusal is final, anything else is kept for retry', async () => {
    const deliverLocal = vi.fn(async () => undefined);
    const redis = fakeRedis();
    const notifier = new SpaceRepoNotifier({
      redis: redis as never,
      resolvePdsEndpoint: async () => null,
      isLocalAccount: async () => true,
      signServiceAuth: async () => ({ token: 't' }),
      deliverLocal,
    });
    const update = { space: SPACE, repo: MEMBER, repoRev: '3l3qo2vutsw2b', data: DIGEST };
    expect(await notifier.notify(update, 'acct')).toBe('local');
    expect(deliverLocal).toHaveBeenCalledWith(update);
    deliverLocal.mockRejectedValueOnce(Object.assign(new Error('no'), { status: 403 }));
    expect(await notifier.notify(update, 'acct')).toBe('dropped');
    deliverLocal.mockRejectedValueOnce(new Error('pod down'));
    expect(await notifier.notify(update, 'acct')).toBe('queued');
  });
});

describe('SpaceSyncers', () => {
  it('keeps a deletion notice that failed for retry, and an expiry notice never replaces it', async () => {
    const redis = fakeRedis();
    const fetchImpl = vi.fn(async () => new Response('', { status: 503 }));
    const syncers = new SpaceSyncers({ redis: redis as never, fetchImpl: fetchImpl as never });
    await syncers.notifySyncers(SPACE, [{ endpoint: 'https://sync.example', token: 'tok' }], { kind: 'spaceDeleted' });
    await syncers.notifySyncers(SPACE, [{ endpoint: 'https://sync.example', token: 'tok' }], {
      kind: 'registrationExpired',
      spaceRev: '3l3qo2vutsw2c',
    });
    const pending = [...(redis.hashes.get('at:space:syncer:pending')?.values() ?? [])].map((raw) => JSON.parse(raw));
    expect(pending).toEqual([expect.objectContaining({ notice: { kind: 'spaceDeleted' }, attempts: 1 })]);
    // A syncer endpoint that is not public HTTPS is never fetched.
    fetchImpl.mockClear();
    await syncers.notifySyncers(SPACE, [{ endpoint: 'http://sync.example', token: 'tok' }], { kind: 'spaceDeleted' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(parseSpaceToken).toBeTypeOf('function');
  });

  it('retries a deletion notice on the reference schedule for 72 hours, then gives up', async () => {
    const redis = fakeRedis();
    let now = 1_000_000;
    const fetchImpl = vi.fn(async () => new Response('', { status: 503 }));
    const syncers = new SpaceSyncers({ redis: redis as never, fetchImpl: fetchImpl as never, now: () => now });
    await syncers.notifySyncers(SPACE, [{ endpoint: 'https://sync.example', token: 'tok' }], { kind: 'spaceDeleted' });
    const read = () => [...(redis.hashes.get('at:space:syncer:pending')?.values() ?? [])].map((raw) => JSON.parse(raw));
    const start = now;
    expect(read()[0].expiresAt - start).toBe(72 * 60 * 60_000);
    // Each delay is 50 to 100 per cent of 1 min, 10 min, 1 h, 6 h, then 12 h every time after.
    const MIN = 60_000;
    for (const base of [10 * MIN, 60 * MIN, 360 * MIN, 720 * MIN, 720 * MIN]) {
      now = read()[0].retryAt;
      redis.keys.delete('at:space:syncer:lease');
      await syncers.retryPending();
      const delay = read()[0].retryAt - now;
      expect(delay).toBeGreaterThanOrEqual(base / 2);
      expect(delay).toBeLessThanOrEqual(base);
    }
    now = start + 72 * 60 * 60_000;
    redis.keys.delete('at:space:syncer:lease');
    await syncers.retryPending();
    expect(read()).toEqual([]);
  });
});

describe('SpaceAuthority: managed spaces (com.atproto.managedspace.checkAccess)', () => {
  const APP = 'did:web:newsletter.example';
  const MANAGED = { $type: 'com.atproto.managedspace.policy', managingApp: `${APP}#managed_space` };

  async function managed(answer: (url: URL) => Response) {
    const attestations = { verify: async (token: string) => token };
    const w = await world({ policy: MANAGED, attestations });
    w.docs[APP] = { id: APP, service: [{ id: '#managed_space', type: 'ManagedSpace', serviceEndpoint: 'https://newsletter.example' }] };
    const asked: URL[] = [];
    w.fetchImpl.mockImplementation(async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/xrpc/com.atproto.managedspace.checkAccess') {
        asked.push(parsed);
        expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer svc');
        return answer(parsed);
      }
      const body = JSON.parse(String(init.body ?? '{}'));
      if (url.endsWith('/xrpc/com.atproto.space.confirmRegistration')) {
        return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });
    return { ...w, asked };
  }
  const delegation = (w: Awaited<ReturnType<typeof world>>) =>
    createDelegationToken({ iss: MEMBER, sub: SPACE, aud: `${AUTHORITY}#atproto_pds`, keypair: w.memberKey } as never);

  it('asks the managing app for each reader, with the account and the app asking, under the authority’s token', async () => {
    const w = await managed((url) =>
      new Response(JSON.stringify({ read: url.searchParams.get('repo') === MEMBER, write: false }), { status: 200 }),
    );
    const holder = await P256Keypair.create();
    const ok = await w.authority.authorizeSpaceSync({
      space: SPACE,
      credentialKey: holder.did(),
      delegationToken: await delegation(w),
      clientAttestation: 'https://reader.example/client-metadata.json',
    });
    expect(ok.status).toBe(200);
    expect(Object.fromEntries(w.asked[0]!.searchParams)).toEqual({
      space: SPACE,
      repo: MEMBER,
      clientId: 'https://reader.example/client-metadata.json',
    });
    expect(w.signServiceAuth).toHaveBeenCalledWith({
      canonicalAccountId: 'acct',
      did: AUTHORITY,
      aud: MANAGED.managingApp,
      lxm: 'com.atproto.managedspace.checkAccess',
    });
    // Without a delegation token the reader is no account: the app refuses, and the space is not disclosed.
    await expect(w.authority.authorizeSpaceSync({ space: SPACE, credentialKey: holder.did() })).rejects.toMatchObject({
      error: 'SpaceNotFound',
    });
  });

  it('fails rather than deciding when the managing app does not answer, or answers badly, keeping the registration', async () => {
    for (const answer of [new Response('', { status: 503 }), new Response(JSON.stringify({ read: 'yes' }), { status: 200 })]) {
      const w = await managed(() => answer);
      const holder = await P256Keypair.create();
      await expect(
        w.authority.authorizeSpaceSync({
          space: SPACE,
          credentialKey: holder.did(),
          delegationToken: await delegation(w),
          notify: { endpoint: 'https://sync.example', token: 'tok' },
        }),
      ).rejects.toMatchObject({ status: 502, error: 'UpstreamFailure' });
      expect(w.state.registrations).toEqual([]);
    }
  });
});
