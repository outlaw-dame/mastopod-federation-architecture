/**
 * app.bsky.* reads passed on to Bluesky's AppView, as a PDS does for the Bluesky app.
 */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createAppViewProxy, sessionMayUseAppView, type AtChatProxy } from '../AtChatProxy.js';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import type { AtSessionContext } from '../../auth/AtSessionTypes.js';
import type { AtPrivateStateXrpc } from '../../blocks/AtPrivateStateXrpc.js';

const session = (extra: Partial<AtSessionContext> = {}): AtSessionContext =>
  ({ canonicalAccountId: 'account-1', did: 'did:plc:alice', handle: 'alice.example.com', scope: 'full', credential: 'password', ...extra }) as AtSessionContext;

const appViewDidDoc = {
  id: 'did:web:api.bsky.app',
  service: [{ id: '#bsky_appview', type: 'BskyAppView', serviceEndpoint: 'https://api.bsky.app' }],
};

function buildProxy() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url === 'https://api.bsky.app/.well-known/did.json') {
      return new Response(JSON.stringify(appViewDidDoc), { headers: { 'content-type': 'application/json' } });
    }
    return new Response('{"feed":[]}', { headers: { 'content-type': 'application/json', 'atproto-repo-rev': '3l' } });
  }) as unknown as typeof fetch;
  const signServiceAuth = vi.fn(async () => ({ token: 'signed.service.token' }));
  return { proxy: createAppViewProxy({ signServiceAuth, fetchImpl }), calls, signServiceAuth };
}

describe('AppView pipethrough', () => {
  it('lets password, app-password and full OAuth sessions read, but not an OAuth token without transition:generic', () => {
    expect(sessionMayUseAppView(session())).toBe(true);
    expect(sessionMayUseAppView(session({ scope: 'app_password_restricted', credential: 'app:x' } as never))).toBe(true);
    expect(sessionMayUseAppView(session({ oauthScopes: ['atproto', 'transition:generic'] } as never))).toBe(true);
    expect(sessionMayUseAppView(session({ oauthScopes: ['atproto'] } as never))).toBe(false);
  });

  it('signs a token for Bluesky’s AppView and the method, and passes the read on with its query', async () => {
    const { proxy, calls, signServiceAuth } = buildProxy();
    const answer = await proxy.handle({
      method: 'GET',
      nsid: 'app.bsky.feed.getTimeline',
      rawQuery: 'limit=30',
      headers: { 'atproto-proxy': 'did:web:api.bsky.app#bsky_appview', 'atproto-accept-labelers': 'did:plc:ar7c4by46qjdydhdevvrndac;redact' },
      session: session(),
    });
    expect(signServiceAuth).toHaveBeenCalledWith({
      canonicalAccountId: 'account-1',
      did: 'did:plc:alice',
      aud: 'did:web:api.bsky.app',
      lxm: 'app.bsky.feed.getTimeline',
    });
    const upstream = calls.at(-1)!;
    expect(upstream.url).toBe('https://api.bsky.app/xrpc/app.bsky.feed.getTimeline?limit=30');
    expect((upstream.init.headers as Record<string, string>)['authorization']).toBe('Bearer signed.service.token');
    expect((upstream.init.headers as Record<string, string>)['atproto-accept-labelers']).toContain('did:plc:ar7c4by46qjdydhdevvrndac');
    expect(answer.status).toBe(200);
    expect(answer.headers['atproto-repo-rev']).toBe('3l');
  });

  it('refuses chat methods, another service and a narrow OAuth token, without signing', async () => {
    const { proxy, signServiceAuth } = buildProxy();
    const base = { method: 'GET' as const, rawQuery: '', headers: {}, session: session() };
    expect((await proxy.handle({ ...base, nsid: 'chat.bsky.convo.listConvos' })).status).toBe(400);
    expect((await proxy.handle({ ...base, nsid: 'app.bsky.feed.getTimeline', headers: { 'atproto-proxy': 'did:web:evil.example#bsky_appview' } })).status).toBe(400);
    expect((await proxy.handle({ ...base, nsid: 'app.bsky.feed.getTimeline', session: session({ oauthScopes: ['atproto'] } as never) })).status).toBe(403);
    expect(signServiceAuth).not.toHaveBeenCalled();
  });

  it('keeps preferences, mutes and bookmarks here: they are served locally and never passed on', async () => {
    const handle = vi.fn(async () => ({ status: 200, headers: {}, body: Buffer.from('{}') }));
    const privateHandle = vi.fn(async () => ({ status: 200, body: { preferences: [] } }));
    const build = (withPrivate: boolean) => {
      const app = Fastify({ logger: false });
      registerAtXrpcRoutes(app, {
        xrpcServer: { handleAuthenticatedRequest: vi.fn() } as never,
        sessionService: { verifyAccessToken: vi.fn(async () => session()) } as never,
        appViewProxy: { handle } as unknown as AtChatProxy,
        ...(withPrivate ? { privateState: { handle: privateHandle, headers: {} } as unknown as AtPrivateStateXrpc } : {}),
      });
      return app;
    };
    const auth = { authorization: 'Bearer t' };
    const app = build(true);
    expect((await app.inject({ method: 'GET', url: '/xrpc/app.bsky.actor.getPreferences', headers: auth })).statusCode).toBe(200);
    expect(privateHandle).toHaveBeenCalled();
    expect((await app.inject({ method: 'GET', url: '/xrpc/app.bsky.actor.getProfile?actor=bob.test', headers: auth })).statusCode).toBe(200);
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ nsid: 'app.bsky.actor.getProfile', rawQuery: 'actor=bob.test' }));
    await app.close();

    handle.mockClear();
    const without = build(false);
    expect((await without.inject({ method: 'POST', url: '/xrpc/app.bsky.actor.putPreferences', headers: auth, payload: { preferences: [] } })).statusCode).toBe(501);
    expect((await without.inject({ method: 'GET', url: '/xrpc/app.bsky.graph.getMutes', headers: auth })).statusCode).toBe(501);
    expect(handle).not.toHaveBeenCalled();
    await without.close();
  });
});
