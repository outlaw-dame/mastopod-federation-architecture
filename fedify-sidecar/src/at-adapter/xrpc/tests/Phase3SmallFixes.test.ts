/**
 * Phase 3 small fixes found on staging (contract §5): describeServer's handle domains and invite policy, and
 * describeRepo's didDoc carrying the #atproto verification method from the resolved DID document.
 */
import { describe, expect, it } from 'vitest';
import {
  ServerDescribeServerRoute,
  parseAvailableUserDomains,
  parseInviteCodeRequired,
} from '../routes/ServerDescribeServerRoute.js';
import { RepoDescribeRepoRoute } from '../routes/RepoDescribeRepoRoute.js';
import type { PodRepoClient } from '../../repo/PodRepoClient.js';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';

describe('describeServer', () => {
  it('always names the server by DID, which the lexicon requires and the Bluesky app checks', async () => {
    const config = { hostname: 'PDS.Example.Social', inviteCodeRequired: false, acceptsNewAccounts: false };
    expect((await new ServerDescribeServerRoute(config).handle()).body.did).toBe('did:web:pds.example.social');
    expect((await new ServerDescribeServerRoute({ ...config, hostname: 'localhost:8080' }).handle()).body.did)
      .toBe('did:web:localhost%3A8080');
    expect((await new ServerDescribeServerRoute({ ...config, did: 'did:web:other.example' }).handle()).body.did)
      .toBe('did:web:other.example');
  });

  it('advertises the handle domains with a leading dot, defaulting to the PDS hostname', async () => {
    expect(parseAvailableUserDomains(undefined, 'staging.memorysns.social')).toEqual(['.staging.memorysns.social']);
    expect(parseAvailableUserDomains('', 'PDS.Example.Social')).toEqual(['.pds.example.social']);
    expect(parseAvailableUserDomains('.staging.memorysns.social, users.example.org ,.staging.memorysns.social', 'x.y')).toEqual([
      '.staging.memorysns.social',
      '.users.example.org',
    ]);
    expect(() => parseAvailableUserDomains('.bad_domain!', 'x.y')).toThrow(/AT_HANDLE_DOMAINS/);

    const route = new ServerDescribeServerRoute({
      hostname: 'staging.memorysns.social',
      availableUserDomains: ['.staging.memorysns.social'],
      inviteCodeRequired: parseInviteCodeRequired('true'),
      acceptsNewAccounts: false,
    });
    expect((await route.handle()).body).toMatchObject({
      availableUserDomains: ['.staging.memorysns.social'],
      inviteCodeRequired: true,
    });

    const defaults = new ServerDescribeServerRoute({
      hostname: 'pds.example.social',
      inviteCodeRequired: parseInviteCodeRequired(undefined),
      acceptsNewAccounts: false,
    });
    expect((await defaults.handle()).body).toMatchObject({
      availableUserDomains: ['.pds.example.social'],
      inviteCodeRequired: false,
    });
  });

  it('reads AT_INVITE_CODE_REQUIRED as a boolean defaulting to false', () => {
    expect(parseInviteCodeRequired(undefined)).toBe(false);
    expect(parseInviteCodeRequired('false')).toBe(false);
    expect(parseInviteCodeRequired('yes please')).toBe(false);
    expect(parseInviteCodeRequired('TRUE')).toBe(true);
    expect(parseInviteCodeRequired('1')).toBe(true);
  });
});

describe('describeRepo didDoc', () => {
  const did = 'did:plc:describerepoaaaaaaaaaaaa';
  const key = 'zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF';
  const podRepo = {
    describeRepo: async () => ({ did, rev: '3kaaaaaaaaaa2', collections: ['app.bsky.feed.post'] }),
  } as unknown as PodRepoClient;
  const resolver = {
    resolveRepoInput: async () => ({ did, handle: 'alice.example.social' }),
    resolveHandle: async () => did,
  } as unknown as HandleResolutionReader;

  it('includes the #atproto Multikey verification method and the PDS service of the resolved DID document', async () => {
    const route = new RepoDescribeRepoRoute(podRepo, resolver, undefined, async () => ({
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: did,
      alsoKnownAs: ['at://alice.example.social'],
      verificationMethod: [
        { id: `${did}#atproto`, type: 'Multikey', controller: did, publicKeyMultibase: key },
        { id: `${did}#other`, type: 'Multikey', controller: did, publicKeyMultibase: key },
      ],
      service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.social' }],
    }));
    const { body } = await route.handle(did);
    expect(body.didDoc).toEqual({
      '@context': [
        'https://www.w3.org/ns/did/v1',
        'https://w3id.org/security/multikey/v1',
        'https://w3id.org/security/suites/secp256k1-2019/v1',
      ],
      id: did,
      alsoKnownAs: ['at://alice.example.social'],
      verificationMethod: [{ id: `${did}#atproto`, type: 'Multikey', controller: did, publicKeyMultibase: key }],
      service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.social' }],
    });
    expect(body.handleIsCorrect).toBe(true);
  });

  it('keeps the minimal document when the DID document cannot be resolved or is for another DID', async () => {
    for (const lookup of [async () => null, async () => { throw new Error('plc down'); }, async () => ({ id: 'did:plc:someoneelseaaaaaaaaaaaaa', verificationMethod: [] })]) {
      const route = new RepoDescribeRepoRoute(podRepo, resolver, undefined, lookup);
      const { body } = await route.handle(did);
      expect(body.didDoc).toEqual({
        '@context': ['https://www.w3.org/ns/did/v1'],
        id: did,
        alsoKnownAs: ['at://alice.example.social'],
      });
    }
  });
});
