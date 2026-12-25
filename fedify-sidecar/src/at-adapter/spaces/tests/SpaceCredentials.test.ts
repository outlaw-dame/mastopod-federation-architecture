import { P256Keypair, Secp256k1Keypair } from '@atproto/crypto';
import { createSpaceCredential, createSpaceSigHeaders } from '@atproto/space';
import { describe, expect, it, vi } from 'vitest';
import { AtSpaceXrpc } from '../AtSpaceXrpc.js';
import { SpaceCredentials, atprotoDidKey } from '../SpaceCredentials.js';

const MEMBER = 'did:plc:abcdefghijklmnopqrstuvwx';
const AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const SPACE = `at:space/${AUTHORITY}/com.example.group/self`;

function fakeRedis() {
  const keys = new Map<string, string>();
  return {
    keys,
    async set(key: string, value: string, ...args: unknown[]) {
      if (args.includes('NX') && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
    async exists(key: string) {
      return keys.has(key) ? 1 : 0;
    },
  };
}

async function world() {
  const authorityKey = await Secp256k1Keypair.create();
  const readerKey = await P256Keypair.create();
  const docs: Record<string, Record<string, unknown>> = {
    [AUTHORITY]: {
      id: AUTHORITY,
      verificationMethod: [
        { id: `${AUTHORITY}#atproto`, type: 'Multikey', publicKeyMultibase: authorityKey.did().slice('did:key:'.length) },
      ],
    },
  };
  const redis = fakeRedis();
  const credentials = new SpaceCredentials({
    redis: redis as never,
    resolveDidDocument: async (did) => docs[did] ?? null,
    isLocalAccount: async (did) => did === MEMBER,
  });
  const credential = await createSpaceCredential({ iss: AUTHORITY, sub: SPACE, keyId: readerKey.did() as never, keypair: authorityKey });
  const signed = async (audience = MEMBER, token = credential) => {
    const { headers } = await createSpaceSigHeaders({
      authorization: `Atproto-Space-Credential ${token}`,
      audience: audience as never,
      keypair: readerKey,
    });
    return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  };
  return { authorityKey, readerKey, credentials, credential, signed, redis, docs };
}

/** An inter-service token as @atproto/xrpc-server createServiceJwt makes it. */
async function serviceJwt(keypair: Secp256k1Keypair, claims: Record<string, unknown>) {
  const enc = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const input = `${enc({ typ: 'JWT', alg: 'ES256K' })}.${enc({ iat: now, exp: now + 60, jti: Math.random().toString(16).slice(2), ...claims })}`;
  const sig = await keypair.sign(Buffer.from(input));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

describe('SpaceCredentials', () => {
  it('reads the #atproto Multikey of a DID document', () => {
    expect(atprotoDidKey({ id: 'did:plc:x', verificationMethod: [{ id: '#atproto', type: 'Multikey', publicKeyMultibase: 'zQ3shvwZb3e3smjLRyJCiSxGkUckfzVgHPvQgW4RNmFpmVf74' }] })).toBe(
      'did:key:zQ3shvwZb3e3smjLRyJCiSxGkUckfzVgHPvQgW4RNmFpmVf74',
    );
    expect(atprotoDidKey({ verificationMethod: [{ id: '#other', type: 'Multikey', publicKeyMultibase: 'zQ3s' }] })).toBeNull();
    expect(atprotoDidKey(null)).toBeNull();
  });

  it('accepts a credential signed by the authority and a request signed by its holder', async () => {
    const { credentials, signed } = await world();
    expect(await credentials.verifyRequest(await signed())).toMatchObject({ space: SPACE, iss: AUTHORITY, audience: MEMBER });
  });

  it('refuses another issuer, an unsigned request, a foreign audience and a revoked credential', async () => {
    const { credentials, signed, credential, readerKey, authorityKey } = await world();
    const impostor = await Secp256k1Keypair.create();
    const forged = await createSpaceCredential({ iss: AUTHORITY, sub: SPACE, keyId: readerKey.did() as never, keypair: impostor });
    await expect(credentials.verifyRequest(await signed(MEMBER, forged))).rejects.toMatchObject({ status: 401 });
    const otherSubject = await createSpaceCredential({
      iss: AUTHORITY,
      sub: `at:space/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/com.example.group/self` as never,
      keyId: readerKey.did() as never,
      keypair: authorityKey,
    });
    await expect(credentials.verifyRequest(await signed(MEMBER, otherSubject))).rejects.toMatchObject({ error: 'BadJwtIss' });
    await expect(credentials.verifyRequest({ authorization: `Atproto-Space-Credential ${credential}`, 'atproto-space-audience': MEMBER })).rejects.toMatchObject({ status: 401 });
    await expect(credentials.verifyRequest(await signed('did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'))).rejects.toMatchObject({ error: 'BadSpaceAudience' });

    const jti = JSON.parse(Buffer.from(credential.split('.')[1] as string, 'base64url').toString()).jti;
    const token = await serviceJwt(authorityKey, { iss: AUTHORITY, aud: MEMBER, lxm: 'com.atproto.space.notifyCredentialsRevoked' });
    await credentials.revoke({ authorization: `Bearer ${token}` }, { space: SPACE, credentials: [jti] });
    await expect(credentials.verifyRequest(await signed())).rejects.toMatchObject({ error: 'CredentialRevoked' });
    // The same service token is used once.
    await expect(credentials.revoke({ authorization: `Bearer ${token}` }, { space: SPACE, credentials: [jti] })).rejects.toMatchObject({ status: 401 });
  });

  it('takes revocations only from the space authority, for an account hosted here, by a valid token', async () => {
    const { credentials, authorityKey } = await world();
    const other = await Secp256k1Keypair.create();
    const bad = await serviceJwt(other, { iss: AUTHORITY, aud: MEMBER, lxm: 'com.atproto.space.notifyCredentialsRevoked' });
    await expect(credentials.revoke({ authorization: `Bearer ${bad}` }, { space: SPACE, credentials: ['x'] })).rejects.toMatchObject({ error: 'BadJwtSignature' });
    const wrongMethod = await serviceJwt(authorityKey, { iss: AUTHORITY, aud: MEMBER, lxm: 'com.atproto.space.notifyRepoUpdate' });
    await expect(credentials.revoke({ authorization: `Bearer ${wrongMethod}` }, { space: SPACE, credentials: ['x'] })).rejects.toMatchObject({ error: 'BadJwtLexiconMethod' });
    const elsewhere = await serviceJwt(authorityKey, { iss: AUTHORITY, aud: 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb', lxm: 'com.atproto.space.notifyCredentialsRevoked' });
    await expect(credentials.revoke({ authorization: `Bearer ${elsewhere}` }, { space: SPACE, credentials: ['x'] })).rejects.toMatchObject({ status: 403 });
    const notAuthority = await serviceJwt(authorityKey, { iss: AUTHORITY, aud: MEMBER, lxm: 'com.atproto.space.notifyCredentialsRevoked' });
    await expect(
      credentials.revoke({ authorization: `Bearer ${notAuthority}` }, { space: `at:space/${MEMBER}/com.example.group/self`, credentials: ['x'] }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('serves a credential read of the audience’s repo, only with the MAC requested', async () => {
    const { credentials, signed } = await world();
    const spaceCall = vi.fn(async () => ({ commit: { ver: 1, repo: MEMBER, space: SPACE, rev: '3l3qo2vutsw2b', data: 'AAEC' }, macHeaders: { signature: 's' } }));
    const xrpc = new AtSpaceXrpc({
      podRepo: { spaceCall, spaceGetRepo: vi.fn() } as never,
      identityRepo: { getByCanonicalAccountId: async () => null, getByAtprotoDid: async () => ({ atprotoDid: MEMBER, status: 'active' }) as never },
      credentials,
    });
    const headers = { ...(await signed()), 'accept-signature': 'mac=("atproto-space-commit";sf);tag="atproto-space-commit"' };
    const ok = await xrpc.handleCredentialRead('/xrpc/com.atproto.space.getLatestCommit', { space: SPACE, repo: MEMBER }, headers);
    expect(ok.status).toBe(200);
    expect(spaceCall).toHaveBeenCalledWith(MEMBER, 'spaceGetLatestCommit', expect.objectContaining({ space: SPACE }));

    const noMac = await xrpc.handleCredentialRead('/xrpc/com.atproto.space.getLatestCommit', { space: SPACE, repo: MEMBER }, await signed());
    expect(noMac).toMatchObject({ status: 400, body: { error: 'InvalidSpaceMac' } });
    const otherSpace = await xrpc.handleCredentialRead('/xrpc/com.atproto.space.getLatestCommit', { space: `at:space/${AUTHORITY}/com.example.group/two`, repo: MEMBER }, headers);
    expect(otherSpace).toMatchObject({ status: 400, body: { error: 'InvalidCredential' } });
    const listSpaces = await xrpc.handleCredentialRead('/xrpc/com.atproto.space.listSpaces', {}, headers);
    expect(listSpaces.status).toBe(401);
  });
});
