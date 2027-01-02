import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { InMemorySessionRevocationStore } from '../../auth/SessionRevocationStore.js';
import { OAuthAsKeyManager } from '../OAuthAsKeyManager.js';
import { OAuthAuthorizationServer } from '../OAuthAuthorizationServer.js';
import { OAuthAuthorizationCodeStore, OAuthRefreshTokenStore } from '../OAuthRedisStores.js';
import { OAuthTokenVerifier } from '../OAuthTokenVerifier.js';
import type { OAuthTokenPayload } from '../OAuthTypes.js';

/**
 * Gap 16 of the app permissions review: an ATProto OAuth sign-in ends when the owner resets or changes their
 * password (the account-wide cutoff ActivityPods already raises for password sessions), when the app revokes
 * its token (RFC 7009), and when a used renewal token is presented again (as Bluesky's servers do).
 */

/** The few Redis commands the key manager and the code and refresh stores use. */
class FakeRedis {
  readonly values = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();

  async get(key: string) {
    return this.values.get(key) ?? null;
  }
  async set(key: string, value: string) {
    this.values.set(key, value);
    return 'OK';
  }
  async del(key: string) {
    return this.values.delete(key) ? 1 : 0;
  }
  async exists(key: string) {
    return this.values.has(key) ? 1 : 0;
  }
  // Only the store's put-unless-revoked script: KEYS token, family set, revoked marker; ARGV value, ttl.
  async eval(_script: string, _numKeys: number, token: string, family: string, revoked: string, value: string) {
    if (this.values.has(revoked)) return 0;
    this.values.set(token, value);
    this.sets.set(family, new Set([...(this.sets.get(family) ?? []), token]));
    return 1;
  }
  async mget(...keys: string[]) {
    return keys.map((key) => this.values.get(key) ?? null);
  }
  async sscan(key: string) {
    return ['0', [...(this.sets.get(key) ?? [])]];
  }
  multi() {
    const ops: Array<() => void> = [];
    const tx = {
      set: (key: string, value: string) => (ops.push(() => this.values.set(key, value)), tx),
      sadd: (key: string, member: string) =>
        (ops.push(() => this.sets.set(key, new Set([...(this.sets.get(key) ?? []), member]))), tx),
      expire: () => tx,
      exec: async () => ops.map((op) => op()),
    };
    return tx;
  }
}

const ISSUER = 'https://as.example';
const RESOURCE = 'https://pds.example';
const CLIENT = 'https://app.example/client-metadata.json';
const ACCOUNT = 'https://pod.example/alice';
const DID = 'did:plc:alice';

async function setup(now: { ms: number }) {
  const redis = new FakeRedis();
  const keyManager = new OAuthAsKeyManager(redis as never);
  await keyManager.initialize();
  const codeStore = new OAuthAuthorizationCodeStore(redis as never);
  const refreshStore = new OAuthRefreshTokenStore(redis as never);
  const revocations = new InMemorySessionRevocationStore(2_592_000, () => now.ms);
  const server = new OAuthAuthorizationServer({
    issuer: ISSUER,
    authorizationServerOrigin: ISSUER,
    resourceServerOrigin: RESOURCE,
    keyManager,
    clientMetadataFetcher: {} as never,
    parStore: {} as never,
    codeStore,
    refreshStore,
    grantStore: {} as never,
    nonceStore: {} as never,
    revocationStore: revocations,
  });
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const jkt = createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }))
    .digest('base64url');
  const verifier = new OAuthTokenVerifier({
    issuer: ISSUER,
    resourceServerOrigin: RESOURCE,
    keyManager,
    // The proof itself is checked elsewhere (DpopVerifier tests); here only its key matters.
    dpopVerifier: { verify: async () => ({ jkt }) } as never,
    nonceFactory: async () => 'nonce',
    revocationStore: revocations,
  });
  void privateKey;

  async function signIn() {
    const code = randomUUID();
    const verifierText = 'v'.repeat(48);
    await codeStore.put({
      code,
      clientId: CLIENT,
      redirectUri: 'https://app.example/callback',
      subjectDid: DID,
      canonicalAccountId: ACCOUNT,
      scope: 'atproto transition:generic',
      codeChallenge: createHash('sha256').update(verifierText).digest('base64url'),
      codeChallengeMethod: 'S256',
      grantId: 'grant-1',
      createdAtEpochSec: Math.floor(now.ms / 1000),
      expiresAtEpochSec: Math.floor(now.ms / 1000) + 300,
      dpopJkt: jkt,
    } as never);
    return server.exchangeToken(
      {
        grant_type: 'authorization_code',
        client_id: CLIENT,
        code,
        redirect_uri: 'https://app.example/callback',
        code_verifier: verifierText,
      },
      jkt,
    );
  }
  const renew = (refresh_token: string) =>
    server.exchangeToken({ grant_type: 'refresh_token', client_id: CLIENT, refresh_token }, jkt);
  const access = (token: string) => verifier.verify(`DPoP ${token}`, 'proof', 'GET', `${RESOURCE}/xrpc/x`);
  return { server, revocations, signIn, renew, access, keyManager, refreshStore, redis };
}

/** Sets the clock that jose, the stores and the revocation store read (Date) to `now.ms`. */
function atTime(now: { ms: number }) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now.ms);
}

function advance(now: { ms: number }, ms: number) {
  now.ms += ms;
  vi.setSystemTime(now.ms);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ATProto OAuth sign-out', () => {
  it('a password reset ends the sign-in: renewals and access tokens issued before it are refused', async () => {
    const now = { ms: 1_800_000_000_000 };
    atTime(now);
    try {
      const { signIn, renew, access, revocations } = await setup(now);
      const first = await signIn();
      expect((await access(first.access_token)).session?.canonicalAccountId).toBe(ACCOUNT);

      advance(now, 60_000);
      const renewed = await renew(first.refresh_token);
      expect(renewed.refresh_token).not.toBe(first.refresh_token);

      advance(now, 60_000);
      await revocations.revoke(ACCOUNT);
      advance(now, 1_000);

      expect((await access(renewed.access_token)).session).toBeNull();
      await expect(renew(renewed.refresh_token)).rejects.toMatchObject({ code: 'invalid_grant' });

      // A new sign-in after the reset works.
      advance(now, 1_000);
      const after = await signIn();
      expect((await access(after.access_token)).session).not.toBeNull();
      await expect(renew(after.refresh_token)).resolves.toMatchObject({ token_type: 'DPoP' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an approval made before the reset cannot be exchanged after it', async () => {
    const now = { ms: 1_800_000_000_000 };
    atTime(now);
    try {
      const { server, revocations, keyManager } = await setup(now);
      void keyManager;
      const codeStore = (server as unknown as { deps: { codeStore: OAuthAuthorizationCodeStore } }).deps.codeStore;
      const verifierText = 'w'.repeat(48);
      await codeStore.put({
        code: 'old-code',
        clientId: CLIENT,
        redirectUri: 'https://app.example/callback',
        subjectDid: DID,
        canonicalAccountId: ACCOUNT,
        scope: 'atproto',
        codeChallenge: createHash('sha256').update(verifierText).digest('base64url'),
        codeChallengeMethod: 'S256',
        grantId: 'grant-1',
        createdAtEpochSec: Math.floor(now.ms / 1000),
        expiresAtEpochSec: Math.floor(now.ms / 1000) + 300,
      } as never);
      advance(now, 1_000);
      await revocations.revoke(ACCOUNT);
      await expect(
        server.exchangeToken(
          {
            grant_type: 'authorization_code',
            client_id: CLIENT,
            code: 'old-code',
            redirect_uri: 'https://app.example/callback',
            code_verifier: verifierText,
          },
          'jkt',
        ),
      ).rejects.toMatchObject({ code: 'invalid_grant' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a sign-in whose approval predates a reset cannot renew, even if exchanged after the reset was read', async () => {
    const now = { ms: 1_800_000_000_000 };
    atTime(now);
    const { server, revocations, renew } = await setup(now);
    const codeStore = (server as unknown as { deps: { codeStore: OAuthAuthorizationCodeStore } }).deps.codeStore;
    const verifierText = 'x'.repeat(48);
    const approvedAt = Math.floor(now.ms / 1000);
    await codeStore.put({
      code: 'race-code',
      clientId: CLIENT,
      redirectUri: 'https://app.example/callback',
      subjectDid: DID,
      canonicalAccountId: ACCOUNT,
      scope: 'atproto',
      codeChallenge: createHash('sha256').update(verifierText).digest('base64url'),
      codeChallengeMethod: 'S256',
      grantId: 'grant-1',
      createdAtEpochSec: approvedAt,
      expiresAtEpochSec: approvedAt + 300,
    } as never);
    // The reset lands after the approval; the exchange's read of the cutoff raced it and saw none.
    advance(now, 2_000);
    await revocations.revoke(ACCOUNT);
    advance(now, 1_000);
    vi.spyOn(revocations, 'cutoffFor').mockResolvedValueOnce(0);
    const pair = await server.exchangeToken(
      {
        grant_type: 'authorization_code',
        client_id: CLIENT,
        code: 'race-code',
        redirect_uri: 'https://app.example/callback',
        code_verifier: verifierText,
      },
      'jkt',
    );
    advance(now, 1_000);
    await expect(
      server.exchangeToken({ grant_type: 'refresh_token', client_id: CLIENT, refresh_token: pair.refresh_token }, 'jkt'),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
    void renew;
    vi.restoreAllMocks();
  });

  it('presenting a used renewal token again ends the whole sign-in', async () => {
    const now = { ms: 1_800_000_000_000 };
    atTime(now);
    try {
      const { signIn, renew } = await setup(now);
      const first = await signIn();
      advance(now, 1_000);
      const second = await renew(first.refresh_token);
      await expect(renew(first.refresh_token)).rejects.toMatchObject({ code: 'invalid_grant' });
      // The newer token, which an attacker or the app may hold, no longer works either.
      await expect(renew(second.refresh_token)).rejects.toMatchObject({ code: 'invalid_grant' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('the app can sign itself out with either token (RFC 7009); another app cannot', async () => {
    const now = { ms: 1_800_000_000_000 };
    atTime(now);
    try {
      const a = await setup(now);
      const byRefresh = await a.signIn();
      await a.server.revokeToken(byRefresh.refresh_token, 'https://other.example/client-metadata.json');
      advance(now, 1_000);
      const stillWorks = await a.renew(byRefresh.refresh_token);
      await a.server.revokeToken(stillWorks.refresh_token, CLIENT);
      await expect(a.renew(stillWorks.refresh_token)).rejects.toMatchObject({ code: 'invalid_grant' });

      const byAccess = await a.signIn();
      await a.server.revokeToken(byAccess.access_token, CLIENT);
      await expect(a.renew(byAccess.refresh_token)).rejects.toMatchObject({ code: 'invalid_grant' });

      // Garbage, foreign and already revoked tokens are ignored without an error.
      await expect(a.server.revokeToken('not-a-token', CLIENT)).resolves.toBeUndefined();
      const { privateKey } = await generateKeyPair('ES256');
      const foreign = await new SignJWT({ token_use: 'refresh', client_id: CLIENT } as Partial<OAuthTokenPayload>)
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer(ISSUER)
        .setAudience(ISSUER)
        .setJti(randomUUID())
        .sign(privateKey);
      await expect(a.server.revokeToken(foreign, CLIENT)).resolves.toBeUndefined();
      await expect(a.server.revokeToken(stillWorks.refresh_token, CLIENT)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a renewal that was under way when the sign-in was revoked stores no live token', async () => {
    const now = { ms: 1_800_000_000_000 };
    atTime(now);
    const { signIn, refreshStore, renew } = await setup(now);
    const first = await signIn();
    const record = (await refreshStore.get(
      JSON.parse(Buffer.from(first.refresh_token.split('.')[1]!, 'base64url').toString()).jti,
    ))!;
    // The revocation lands after the renewal read the token and before it stores the next one.
    await refreshStore.revokeFamily(record.familyId, Math.floor(now.ms / 1000));
    await expect(
      refreshStore.put({ ...record, refreshTokenId: randomUUID(), revokedAtEpochSec: undefined, familyRevoked: undefined }),
    ).resolves.toBe(false);
    await expect(renew(first.refresh_token)).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('advertises the revocation endpoint', async () => {
    const { server } = await setup({ ms: Date.now() });
    expect(server.getAuthorizationServerMetadata().revocation_endpoint).toBe(`${ISSUER}/oauth/revoke`);
  });
});
