/**
 * app.bsky.* reads passed on to Bluesky's AppView, as a PDS does for the Bluesky app.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createAppViewProxy, readAppViewAs, sessionMayUseAppView, type AtChatProxy } from '../AtChatProxy.js';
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

  describe('feedback to a feed', () => {
    const build = () => {
      const seen: string[] = [];
      const signServiceAuth = vi.fn(async () => ({ token: 't' }));
      const answer = (doc: string, id: string) => async (input: string | URL | Request) => {
        const url = String(input);
        seen.push(url);
        return url === doc
          ? new Response(JSON.stringify({ id, service: [{ id: '#bsky_fg', type: 'BskyFeedGenerator', serviceEndpoint: 'https://feeds.example' }] }))
          : new Response('{}', { headers: { 'content-type': 'application/json' } });
      };
      const make = (doc: string, id: string) => createAppViewProxy({
        signServiceAuth,
        fetchImpl: vi.fn(async () => { throw new Error('not for a feed server'); }) as unknown as typeof fetch,
        feedFetchImpl: answer(doc, id) as unknown as typeof fetch,
      });
      return { make, seen, signServiceAuth };
    };
    const send = (proxy: AtChatProxy, target: string, nsid = 'app.bsky.feed.sendInteractions', extra = {}) =>
      proxy.handle({ method: 'POST', nsid, rawQuery: '', body: { interactions: [] }, headers: { 'atproto-proxy': target }, session: session(extra) });

    it.each([
      ['did:web:feeds.example', 'https://feeds.example/.well-known/did.json'],
      [`did:plc:${'a'.repeat(24)}`, `https://plc.directory/did:plc:${'a'.repeat(24)}`],
    ])('goes to the server of any feed: %s', async (did, doc) => {
      const { make, seen, signServiceAuth } = build();
      expect((await send(make(doc, did), `${did}#bsky_fg`)).status).toBe(200);
      expect(seen).toEqual([doc, 'https://feeds.example/xrpc/app.bsky.feed.sendInteractions']);
      expect(signServiceAuth).toHaveBeenCalledWith(expect.objectContaining({ aud: did, lxm: 'app.bsky.feed.sendInteractions' }));
    });

    it('takes no other method, service id or session there', async () => {
      const { make, seen, signServiceAuth } = build();
      const proxy = make('https://feeds.example/.well-known/did.json', 'did:web:feeds.example');
      expect((await send(proxy, 'did:web:feeds.example#bsky_fg', 'app.bsky.feed.getTimeline')).status).toBe(400);
      expect((await send(proxy, 'did:web:feeds.example#bsky_appview')).status).toBe(400);
      expect((await send(proxy, 'did:web:feeds.example:8080#bsky_fg')).status).toBe(400);
      expect((await send(proxy, 'did:web:feeds.example#bsky_fg', undefined, { oauthScopes: ['atproto'] })).status).toBe(403);
      expect(seen).toEqual([]);
      expect(signServiceAuth).not.toHaveBeenCalled();
    });

    it('never reaches an inside address', async () => {
      // A server that would answer: an address written out is never looked up, so the socket's own check never sees it.
      let reached = 0;
      const inside = createServer((_, res) => { reached += 1; res.end('{}'); }).on('connection', () => { reached += 1; });
      await new Promise<void>((resolve) => { inside.listen(0, '127.0.0.1', resolve); });
      const { port } = inside.address() as AddressInfo;
      const signServiceAuth = async () => ({ token: 't' });
      expect((await send(createAppViewProxy({ signServiceAuth }), 'did:web:localhost#bsky_fg')).status).toBe(502);
      const publicOnly = createAppViewProxy({ signServiceAuth }) as unknown as { feedFetchImpl: typeof fetch };
      await expect(publicOnly.feedFetchImpl(`https://127.0.0.1:${port}/xrpc/x`, {})).rejects.toThrow('Not a public address');
      await new Promise((resolve) => { inside.close(resolve); });
      expect(reached).toBe(0);
    });
  });

  describe('a custom feed', () => {
    const feed = 'at://did:plc:maker/app.bsky.feed.generator/mutuals';
    const build = (service: unknown, signs = true) => {
      const signServiceAuth = vi.fn(async ({ aud, lxm }: { aud: string; lxm: string }) => {
        if (!signs && lxm === 'app.bsky.feed.getFeedSkeleton') throw new Error('403');
        return { token: `${aud} ${lxm}` };
      });
      const tokens: string[] = [];
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/did.json')) return new Response(JSON.stringify(appViewDidDoc));
        if (url.includes('getFeedGenerator?')) {
          expect((init?.headers as Record<string, string>)['authorization']).toBeUndefined();
          return new Response(JSON.stringify({ view: { did: service } }));
        }
        tokens.push((init?.headers as Record<string, string>)['authorization']!);
        return new Response('{"feed":[]}');
      });
      const proxy = createAppViewProxy({ signServiceAuth, fetchImpl: fetchImpl as unknown as typeof fetch });
      const read = () => proxy.handle({ method: 'GET', nsid: 'app.bsky.feed.getFeed', rawQuery: new URLSearchParams({ feed }).toString(), headers: {}, session: session() });
      return { proxy, read, tokens, fetchImpl };
    };

    it('is asked with a token for its own server and nothing else, and its server is looked up once', async () => {
      const { read, tokens, fetchImpl } = build('did:web:feeds.example');
      await read();
      expect((await read()).status).toBe(200);
      expect(tokens).toEqual(Array(2).fill('Bearer did:web:feeds.example app.bsky.feed.getFeedSkeleton'));
      expect(fetchImpl.mock.calls.filter(([url]) => String(url).includes('getFeedGenerator?'))).toHaveLength(1);
    });

    it('falls back to the AppView token when its server is unknown or the signer refuses', async () => {
      for (const { read, tokens } of [build('https://evil.example'), build(undefined), build('did:web:feeds.example', false)]) {
        expect((await read()).status).toBe(200);
        expect(tokens).toEqual(['Bearer did:web:api.bsky.app app.bsky.feed.getFeed']);
      }
    });

    it('is read as an account hosted here, not as one that lives elsewhere', async () => {
      const { proxy } = build('did:web:feeds.example');
      const account = { canonicalAccountId: 'account-1', atprotoDid: 'did:plc:alice' };
      expect(await readAppViewAs(proxy, account, 'app.bsky.feed.getFeed', { feed })).toEqual({ feed: [] });
      expect(await readAppViewAs(proxy, { ...account, atprotoSource: 'external' }, 'app.bsky.feed.getFeed', { feed })).toBeNull();
      await expect(readAppViewAs({ handle: async () => ({ status: 401, headers: {}, body: Buffer.from('{}') }) }, account, 'app.bsky.feed.getFeed', { feed })).rejects.toThrow('HTTP 401');
    });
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
