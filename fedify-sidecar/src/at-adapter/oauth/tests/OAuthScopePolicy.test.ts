import { describe, expect, it, vi, afterEach } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { assertOAuthRepoWrite, oauthScopesAllowRoute, resolveOAuthPdsAccess, splitOAuthScope } from '../OAuthScopePolicy.js';
import { OAuthTokenVerifier } from '../OAuthTokenVerifier.js';
import { BackendIntrospectionTokenVerifier } from '../BackendIntrospectionTokenVerifier.js';
import type { OAuthAsKeyManager } from '../OAuthAsKeyManager.js';
import type { DpopVerifier } from '../DpopVerifier.js';

const ISSUER = 'https://pds.example.com';
const RESOURCE = 'https://pds.example.com';
const DID = 'did:plc:abcdefghijklmnopqrstuvwx';
const JKT = 'test-dpop-thumbprint';

const dpopVerifier = {
  verify: async () => ({ jkt: JKT }),
} as unknown as DpopVerifier;

describe('resolveOAuthPdsAccess (atproto OAuth spec)', () => {
  it('grants no PDS access to the bare atproto scope', () => {
    expect(resolveOAuthPdsAccess(['atproto'])).toBeNull();
  });

  it('maps transition:generic to app-password level, never full', () => {
    expect(resolveOAuthPdsAccess(['atproto', 'transition:generic'])).toBe('app_password_restricted');
  });

  it('requires the atproto scope', () => {
    expect(resolveOAuthPdsAccess(['transition:generic'])).toBeNull();
    expect(resolveOAuthPdsAccess([])).toBeNull();
  });

  it('keeps a session for repo:, blob: and rpc: grants, never without atproto', () => {
    for (const grant of ['blob:*/*', 'repo:app.bsky.feed.post', 'rpc:app.bsky.feed.getTimeline?aud=*']) {
      expect(resolveOAuthPdsAccess(['atproto', grant])).toBe('app_password_restricted');
      expect(resolveOAuthPdsAccess([grant])).toBeNull();
    }
  });

  it('gives nothing for a scope that is malformed or that this server does not serve', () => {
    for (const scope of [
      'repo:',
      'repo:app.bsky.*',
      'repo:app.bsky.feed.post?action=read',
      'repo:app.bsky.feed.post?unknown=1',
      'blob:image',
      'rpc:*?aud=*',
      'rpc:app.bsky.feed.getTimeline',
      'account:email',
      'include:app.example.authBasic',
    ]) {
      expect(resolveOAuthPdsAccess(['atproto', scope]), scope).toBeNull();
    }
  });

  it('never yields full access for any scope combination', () => {
    const combos = [
      ['atproto'],
      ['atproto', 'transition:generic'],
      ['atproto', 'transition:generic', 'transition:chat.bsky'],
      ['atproto', 'transition:generic', 'transition:email'],
      ['atproto', 'blob:*/*'],
    ];
    for (const combo of combos) {
      expect(resolveOAuthPdsAccess(combo)).not.toBe('full');
    }
  });

  it('splits whitespace-separated scope strings and ignores non-strings', () => {
    expect(splitOAuthScope('  atproto\ttransition:generic \n')).toEqual(['atproto', 'transition:generic']);
    expect(splitOAuthScope(undefined)).toEqual([]);
    expect(splitOAuthScope(42)).toEqual([]);
  });
});

describe('identity-scoped OAuth tokens (identity:*)', () => {
  const plc = '/xrpc/com.atproto.identity.submitPlcOperation';

  it('keeps a session for identity:* and identity?attr=* tokens', () => {
    expect(resolveOAuthPdsAccess(['atproto', 'identity:*'])).toBe('app_password_restricted');
    expect(resolveOAuthPdsAccess(['atproto', 'identity?attr=*'])).toBe('app_password_restricted');
    expect(resolveOAuthPdsAccess(['identity:*'])).toBeNull();
  });

  it('lets an identity-only token reach the PLC identity methods and nothing else', () => {
    const scopes = ['atproto', 'identity:*'];
    for (const route of [
      '/xrpc/com.atproto.identity.requestPlcOperationSignature',
      '/xrpc/com.atproto.identity.signPlcOperation',
      plc,
      '/xrpc/com.atproto.identity.getRecommendedDidCredentials',
    ]) {
      expect(oauthScopesAllowRoute(scopes, route)).toBe(true);
    }
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.createRecord')).toBe(false);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.uploadBlob')).toBe(false);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.identity.updateHandle')).toBe(true);
  });

  it('lets a token for the handle change the handle and nothing else', () => {
    for (const scope of ['identity:handle', 'identity?attr=handle']) {
      const scopes = ['atproto', scope];
      expect(resolveOAuthPdsAccess(scopes)).toBe('app_password_restricted');
      expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.identity.updateHandle')).toBe(true);
      expect(oauthScopesAllowRoute(scopes, plc)).toBe(false);
      expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.createRecord')).toBe(false);
    }
  });

  it('lets transition:generic reach every route and refuses the bare atproto scope everywhere', () => {
    expect(oauthScopesAllowRoute(['atproto', 'transition:generic'], '/xrpc/com.atproto.repo.createRecord')).toBe(true);
    expect(oauthScopesAllowRoute(['atproto', 'transition:generic', 'identity:*'], plc)).toBe(true);
    expect(oauthScopesAllowRoute(['atproto'], plc)).toBe(false);
  });
});

describe('OAuthTokenVerifier scope enforcement', () => {
  async function setup() {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const publicJwk = (await exportJWK(publicKey)) as JWK;
    const keyManager = { getPublicJwk: async () => publicJwk } as unknown as OAuthAsKeyManager;
    const verifier = new OAuthTokenVerifier({
      issuer: ISSUER,
      resourceServerOrigin: RESOURCE,
      keyManager,
      dpopVerifier,
      nonceFactory: async () => 'nonce',
    });
    const mint = (scope: string) =>
      new SignJWT({
        scope,
        token_use: 'access',
        grant_id: 'grant-1',
        client_id: 'https://client.example.com/client-metadata.json',
        act: 'account-1',
        cnf: { jkt: JKT },
      })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer(ISSUER)
        .setAudience(RESOURCE)
        .setSubject(DID)
        .setJti('jti-1')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
    return { verifier, mint };
  }

  it('rejects a token that carries only the atproto scope', async () => {
    const { verifier, mint } = await setup();
    const token = await mint('atproto');
    const result = await verifier.verify(`Bearer ${token}`, 'dpop-proof', 'POST', `${RESOURCE}/xrpc/x`);
    expect(result.session).toBeNull();
    expect(result.errorCode).toBe('insufficient_scope');
  });

  it('gives app-password level access, not full, for transition:generic', async () => {
    const { verifier, mint } = await setup();
    const token = await mint('atproto transition:generic');
    const result = await verifier.verify(`Bearer ${token}`, 'dpop-proof', 'POST', `${RESOURCE}/xrpc/x`);
    expect(result.errorCode).toBeUndefined();
    expect(result.session?.scope).toBe('app_password_restricted');
    expect(result.session?.did).toBe(DID);
  });
});

describe('BackendIntrospectionTokenVerifier scope enforcement', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setup(scope: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            active: true,
            sub: DID,
            scope,
            canonical_account_id: 'account-1',
            cnf: { jkt: JKT },
            exp: Math.floor(Date.now() / 1000) + 300,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    return new BackendIntrospectionTokenVerifier({
      introspectionUrl: 'https://provider.example.com/oauth/introspect',
      introspectionBearerToken: 'internal-token',
      dpopVerifier,
      nonceFactory: async () => 'nonce',
      identityBindings: {
        getByCanonicalAccountId: async () =>
          ({
            canonicalAccountId: 'account-1',
            atprotoDid: DID,
            atprotoHandle: 'alice.example.com',
          }) as never,
      },
      maxAttempts: 1,
    });
  }

  it('rejects an introspected token that carries only the atproto scope', async () => {
    const verifier = setup('atproto');
    const result = await verifier.verify('Bearer opaque', 'dpop-proof', 'POST', `${RESOURCE}/xrpc/x`);
    expect(result.session).toBeNull();
    expect(result.errorCode).toBe('insufficient_scope');
  });

  it('gives app-password level access for transition:generic', async () => {
    const verifier = setup('atproto transition:generic');
    const result = await verifier.verify('Bearer opaque', 'dpop-proof', 'POST', `${RESOURCE}/xrpc/x`);
    expect(result.session?.scope).toBe('app_password_restricted');
    expect(result.session?.handle).toBe('alice.example.com');
  });
});

describe('space-scoped OAuth tokens (space:)', () => {
  it('reach the space methods only', () => {
    const scopes = ['atproto', 'space:com.example.group'];
    expect(resolveOAuthPdsAccess(scopes)).toBe('app_password_restricted');
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.space.createRecord')).toBe(true);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.memberspace.listMembers')).toBe(true);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.createRecord')).toBe(false);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.server.getSession')).toBe(false);
    expect(resolveOAuthPdsAccess(['space:com.example.group'])).toBeNull();
  });

  it('a space-only token may upload a blob its blob: grant covers, and nothing else outside the space methods', () => {
    const scopes = ['atproto', 'space:com.example.group?action=create', 'blob:image/*'];
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.uploadBlob', 'image/png')).toBe(true);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.uploadBlob', 'video/mp4')).toBe(false);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.uploadBlob')).toBe(false);
    expect(oauthScopesAllowRoute(['atproto', 'space:com.example.group'], '/xrpc/com.atproto.repo.uploadBlob', 'image/png')).toBe(false);
    expect(oauthScopesAllowRoute(scopes, '/xrpc/com.atproto.repo.createRecord')).toBe(false);
  });
});

describe('granular OAuth tokens (repo:, blob:, rpc:)', () => {
  const create = '/xrpc/com.atproto.repo.createRecord';
  const upload = '/xrpc/com.atproto.repo.uploadBlob';

  it('reach only the methods their grants name', () => {
    const repo = ['atproto', 'repo:app.bsky.feed.post'];
    for (const method of ['createRecord', 'putRecord', 'deleteRecord', 'applyWrites']) {
      expect(oauthScopesAllowRoute(repo, `/xrpc/com.atproto.repo.${method}`)).toBe(true);
    }
    for (const route of [
      upload,
      '/xrpc/app.bsky.feed.getTimeline',
      '/xrpc/app.bsky.actor.getPreferences',
      '/xrpc/chat.bsky.convo.listConvos',
      '/xrpc/com.atproto.space.createRecord',
      '/xrpc/com.atproto.identity.signPlcOperation',
      '/xrpc/com.atproto.repo.listMissingBlobs',
    ]) {
      expect(oauthScopesAllowRoute(repo, route, 'image/png'), route).toBe(false);
    }

    const blob = ['atproto', 'blob:image/*', 'blob:application/x-sqlite3'];
    expect(oauthScopesAllowRoute(blob, upload, 'image/png')).toBe(true);
    expect(oauthScopesAllowRoute(blob, upload, 'Application/X-SQLite3; v=1')).toBe(true);
    expect(oauthScopesAllowRoute(blob, upload, 'video/mp4')).toBe(false);
    expect(oauthScopesAllowRoute(blob, upload)).toBe(false);
    expect(oauthScopesAllowRoute(blob, create)).toBe(false);
  });

  it('an rpc: grant covers its method at its service: the one the header names, or the default', () => {
    const route = '/xrpc/app.bsky.feed.getTimeline';
    const bsky = ['atproto', 'rpc:app.bsky.feed.getTimeline?aud=did:web:api.bsky.app%23bsky_appview'];
    expect(oauthScopesAllowRoute(bsky, route)).toBe(true);
    expect(oauthScopesAllowRoute(bsky, route, undefined, 'did:web:api.bsky.app#bsky_appview')).toBe(true);
    expect(oauthScopesAllowRoute(bsky, route, undefined, 'did:web:other.example#bsky_appview')).toBe(false);
    expect(oauthScopesAllowRoute(bsky, route, undefined, 'nonsense')).toBe(false);
    expect(oauthScopesAllowRoute(bsky, '/xrpc/app.bsky.actor.getPreferences')).toBe(false);
    expect(oauthScopesAllowRoute(bsky, '/xrpc/chat.bsky.convo.listConvos')).toBe(false);
  });

  it('a method answered here is checked against the default service, whatever the header names', () => {
    const other = 'did:web:other.example#bsky_appview';
    for (const lxm of ['app.bsky.actor.getPreferences', 'app.bsky.graph.muteActor', 'app.bsky.notification.listNotifications', 'app.bsky.notification.updateSeen']) {
      const route = `/xrpc/${lxm}`;
      expect(oauthScopesAllowRoute(['atproto', `rpc:${lxm}?aud=did:web:other.example%23bsky_appview`], route, undefined, other), lxm).toBe(false);
      expect(oauthScopesAllowRoute(['atproto', `rpc:${lxm}?aud=did:web:api.bsky.app%23bsky_appview`], route), lxm).toBe(true);
    }
  });

  it('checks each write by collection and action', () => {
    const may = (scopes: string[] | undefined, collection: string, ...actions: ('create' | 'update' | 'delete')[]) => {
      try {
        assertOAuthRepoWrite({ oauthScopes: scopes }, collection, actions);
        return true;
      } catch (error) {
        expect(error).toMatchObject({ status: 403, error: 'ScopeMissingError' });
        return false;
      }
    };
    const post = 'app.bsky.feed.post';
    expect(may(undefined, post, 'create')).toBe(true);
    expect(may(['atproto', 'transition:generic'], post, 'create', 'update')).toBe(true);
    expect(may(['atproto', `repo:${post}`], post, 'create', 'update')).toBe(true);
    expect(may(['atproto', `repo:${post}`], 'app.bsky.feed.like', 'create')).toBe(false);
    expect(may(['atproto', `repo:${post}?action=create`], post, 'create')).toBe(true);
    expect(may(['atproto', `repo:${post}?action=create`], post, 'create', 'update')).toBe(false);
    expect(may(['atproto', `repo:${post}?action=create`], post, 'delete')).toBe(false);
    expect(may(['atproto', 'repo:*?action=delete'], post, 'delete')).toBe(true);
    expect(may([`repo:${post}`], post, 'create')).toBe(false);
    expect(may([], post, 'create')).toBe(false);
  });
});
