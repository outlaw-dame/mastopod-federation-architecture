import { buildClientAttestation, spaceHostAud } from '@atproto/space';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import { ClientAttestationVerifier } from '../ClientAttestationVerifier.js';

const CLIENT = 'https://app.example/client-metadata.json';
const AUTHORITY = 'did:plc:zyxwvutsrqponmlkjihgfedc';
const AUD = spaceHostAud(AUTHORITY);

function fakeRedis() {
  const keys = new Map<string, string>();
  return {
    keys,
    async get(key: string) {
      return keys.get(key) ?? null;
    },
    async set(key: string, value: string, ...args: unknown[]) {
      if (args.includes('NX') && keys.has(key)) return null;
      keys.set(key, value);
      return 'OK';
    },
  };
}

async function app(opts: { jwksUri?: boolean; clientId?: string } = {}) {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const docs: Record<string, unknown> = {
    [CLIENT]: {
      client_id: opts.clientId ?? CLIENT,
      ...(opts.jwksUri ? { jwks_uri: 'https://app.example/jwks.json' } : { jwks: { keys: [jwk] } }),
    },
    'https://app.example/jwks.json': { keys: [jwk] },
  };
  const fetched: string[] = [];
  const attest = async (overrides: { aud?: string; iss?: string } = {}) => {
    const { header, payload } = buildClientAttestation({ clientId: CLIENT, aud: overrides.aud ?? AUD } as never);
    return new SignJWT({ ...payload, ...(overrides.iss ? { iss: overrides.iss, sub: overrides.iss } : {}) } as never)
      .setProtectedHeader({ ...header, alg: 'ES256', kid: 'k1' } as never)
      .sign(privateKey);
  };
  const verifier = new ClientAttestationVerifier({
    redis: fakeRedis() as never,
    fetchJson: async (url) => {
      fetched.push(url);
      return docs[url] ?? null;
    },
  });
  return { verifier, attest, fetched };
}

describe('ClientAttestationVerifier', () => {
  it('returns the client_id for an attestation signed with the key its metadata publishes, once', async () => {
    const { verifier, attest, fetched } = await app();
    const token = await attest();
    await expect(verifier.verify(token, AUD)).resolves.toBe(CLIENT);
    await expect(verifier.verify(token, AUD)).rejects.toMatchObject({ error: 'InvalidClientAttestation' });
    await expect(verifier.verify(await attest(), AUD)).resolves.toBe(CLIENT);
    // The metadata document is cached.
    expect(fetched).toEqual([CLIENT]);
  });

  it('follows jwks_uri, and refuses another audience, another key or a document for another client', async () => {
    const withUri = await app({ jwksUri: true });
    await expect(withUri.verifier.verify(await withUri.attest(), AUD)).resolves.toBe(CLIENT);
    await expect(withUri.verifier.verify(await withUri.attest({ aud: spaceHostAud('did:plc:bbbbbbbbbbbbbbbbbbbbbbbb') }), AUD)).rejects.toThrow();
    const other = await app();
    await expect(withUri.verifier.verify(await other.attest(), AUD)).rejects.toThrow(/Invalid client attestation/);
    const mismatch = await app({ clientId: 'https://evil.example/client-metadata.json' });
    await expect(mismatch.verifier.verify(await mismatch.attest(), AUD)).rejects.toThrow(/Could not resolve client metadata/);
  });

  it('refuses an issuer that is not an https client_id, and a malformed token', async () => {
    const { verifier, attest } = await app();
    await expect(verifier.verify(await attest({ iss: 'http://app.example/client-metadata.json' }), AUD)).rejects.toThrow(/not a client_id/);
    await expect(verifier.verify('a.b.c', AUD)).rejects.toThrow(/Malformed/);
  });
});
