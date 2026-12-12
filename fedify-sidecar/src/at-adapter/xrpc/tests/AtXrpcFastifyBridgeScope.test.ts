import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import type { OAuthAccessTokenVerifier } from '../../oauth/OAuthTokenVerifier.js';
import type { OAuthTokenVerifyResult } from '../../oauth/OAuthTypes.js';

function buildApp(result: OAuthTokenVerifyResult) {
  const handleAuthenticatedRequest = vi.fn(async () => ({
    status: 200,
    headers: {},
    body: { ok: true },
  }));
  const verifyAccessToken = vi.fn(async () => null);
  const app = Fastify({ logger: false });
  registerAtXrpcRoutes(app, {
    xrpcServer: { handleAuthenticatedRequest } as never,
    sessionService: { verifyAccessToken } as never,
    oauthTokenVerifier: { verify: async () => result } as OAuthAccessTokenVerifier,
  });
  return { app, handleAuthenticatedRequest, verifyAccessToken };
}

const request = {
  method: 'POST' as const,
  url: '/xrpc/com.atproto.repo.createRecord',
  headers: { authorization: 'Bearer token', dpop: 'proof', 'content-type': 'application/json' },
  payload: { repo: 'did:plc:abc', collection: 'app.bsky.feed.post', record: {} },
};

describe('XRPC write routes: OAuth scope denial', () => {
  it('returns 403 and never falls back to the password-session check', async () => {
    const { app, handleAuthenticatedRequest, verifyAccessToken } = buildApp({
      session: null,
      errorCode: 'insufficient_scope',
    });
    const res = await app.inject(request);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'InsufficientScope' });
    expect(res.headers['www-authenticate']).toBe('DPoP error="insufficient_scope"');
    expect(verifyAccessToken).not.toHaveBeenCalled();
    expect(handleAuthenticatedRequest).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes an app-password level OAuth session to the write handler', async () => {
    const session = {
      canonicalAccountId: 'account-1',
      did: 'did:plc:abc',
      handle: 'alice.example.com',
      scope: 'app_password_restricted' as const,
    };
    const { app, handleAuthenticatedRequest } = buildApp({ session });
    const res = await app.inject(request);
    expect(res.statusCode).toBe(200);
    expect(handleAuthenticatedRequest).toHaveBeenCalledWith(
      'POST',
      '/xrpc/com.atproto.repo.createRecord',
      expect.anything(),
      session,
    );
    await app.close();
  });

  it('refuses an identity-only OAuth session on a repo write', async () => {
    const session = {
      canonicalAccountId: 'account-1',
      did: 'did:plc:abc',
      handle: 'alice.example.com',
      scope: 'app_password_restricted' as const,
      oauthScopes: ['atproto', 'identity:*'],
    };
    const { app, handleAuthenticatedRequest, verifyAccessToken } = buildApp({ session });
    const res = await app.inject(request);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'InsufficientScope' });
    expect(verifyAccessToken).not.toHaveBeenCalled();
    expect(handleAuthenticatedRequest).not.toHaveBeenCalled();
    await app.close();
  });

  it('passes a transition:generic OAuth session to the write handler', async () => {
    const session = {
      canonicalAccountId: 'account-1',
      did: 'did:plc:abc',
      handle: 'alice.example.com',
      scope: 'app_password_restricted' as const,
      oauthScopes: ['atproto', 'transition:generic'],
    };
    const { app, handleAuthenticatedRequest } = buildApp({ session });
    const res = await app.inject(request);
    expect(res.statusCode).toBe(200);
    expect(handleAuthenticatedRequest).toHaveBeenCalled();
    await app.close();
  });
});
