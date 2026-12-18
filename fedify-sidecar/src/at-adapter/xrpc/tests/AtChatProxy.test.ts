import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  AtChatProxy,
  parseProxyHeader,
  serviceEndpointFromDidDoc,
  sessionMayUseChat,
} from '../AtChatProxy.js';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import type { AtSessionContext } from '../../auth/AtSessionTypes.js';

const fullSession: AtSessionContext = {
  canonicalAccountId: 'account-1',
  did: 'did:plc:alice',
  handle: 'alice.example.com',
  scope: 'full',
  credential: 'password',
} as AtSessionContext;

const chatDidDoc = {
  id: 'did:web:api.bsky.chat',
  service: [{ id: '#bsky_chat', type: 'BskyChatService', serviceEndpoint: 'https://api.bsky.chat' }],
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function buildProxy(upstream: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url === 'https://api.bsky.chat/.well-known/did.json') return jsonResponse(chatDidDoc);
    return upstream(url, init ?? {});
  }) as unknown as typeof fetch;
  const signServiceAuth = vi.fn(async () => ({ token: 'signed.service.token' }));
  const proxy = new AtChatProxy({ signServiceAuth, fetchImpl });
  return { proxy, calls, signServiceAuth, fetchImpl };
}

describe('sessionMayUseChat', () => {
  it('allows a password session and refuses an app password', () => {
    expect(sessionMayUseChat(fullSession)).toBe(true);
    expect(sessionMayUseChat({ ...fullSession, scope: 'app_password_restricted', credential: 'app:1' } as AtSessionContext)).toBe(false);
    expect(sessionMayUseChat({ ...fullSession, credential: 'app:1' } as AtSessionContext)).toBe(false);
  });

  it('needs transition:chat.bsky for OAuth', () => {
    const oauth = { ...fullSession, scope: 'app_password_restricted', oauthScopes: ['atproto', 'transition:generic'] } as AtSessionContext;
    expect(sessionMayUseChat(oauth)).toBe(false);
    expect(sessionMayUseChat({ ...oauth, oauthScopes: ['atproto', 'transition:generic', 'transition:chat.bsky'] } as AtSessionContext)).toBe(true);
  });
});

describe('parseProxyHeader and serviceEndpointFromDidDoc', () => {
  it('defaults to the Bluesky chat service and rejects malformed headers', () => {
    expect(parseProxyHeader(undefined)).toEqual({ did: 'did:web:api.bsky.chat', serviceId: 'bsky_chat' });
    expect(parseProxyHeader('did:web:api.bsky.chat#bsky_chat')).toEqual({ did: 'did:web:api.bsky.chat', serviceId: 'bsky_chat' });
    expect(parseProxyHeader('did:web:api.bsky.chat')).toBeNull();
    expect(parseProxyHeader('did:web:a#b#c')).toBeNull();
    expect(parseProxyHeader('did:web:a #b')).toBeNull();
  });

  it('accepts only a bare https origin from the matching DID document', () => {
    expect(serviceEndpointFromDidDoc(chatDidDoc, 'did:web:api.bsky.chat', 'bsky_chat')).toBe('https://api.bsky.chat');
    expect(serviceEndpointFromDidDoc(chatDidDoc, 'did:web:other.example', 'bsky_chat')).toBeNull();
    const bad = (endpoint: string) => ({ ...chatDidDoc, service: [{ id: '#bsky_chat', serviceEndpoint: endpoint }] });
    expect(serviceEndpointFromDidDoc(bad('http://api.bsky.chat'), 'did:web:api.bsky.chat', 'bsky_chat')).toBeNull();
    expect(serviceEndpointFromDidDoc(bad('https://u:p@api.bsky.chat'), 'did:web:api.bsky.chat', 'bsky_chat')).toBeNull();
    expect(serviceEndpointFromDidDoc(bad('https://api.bsky.chat/x'), 'did:web:api.bsky.chat', 'bsky_chat')).toBeNull();
  });
});

describe('AtChatProxy.handle', () => {
  it('signs a token for the method and passes the call on', async () => {
    const { proxy, calls, signServiceAuth } = buildProxy(() => jsonResponse({ convos: [] }, 200, { 'set-cookie': 'x=1' }));
    const res = await proxy.handle({
      method: 'GET',
      nsid: 'chat.bsky.convo.listConvos',
      rawQuery: 'limit=2',
      headers: { 'accept-language': 'en', cookie: 'leak=1' },
      session: fullSession,
    });
    expect(res.status).toBe(200);
    expect(JSON.parse((res.body as Buffer).toString('utf8'))).toEqual({ convos: [] });
    expect(res.headers).toEqual({ 'content-type': 'application/json' });
    expect(signServiceAuth).toHaveBeenCalledWith({
      canonicalAccountId: 'account-1',
      did: 'did:plc:alice',
      aud: 'did:web:api.bsky.chat',
      lxm: 'chat.bsky.convo.listConvos',
    });
    const forwarded = calls.at(-1)!;
    expect(forwarded.url).toBe('https://api.bsky.chat/xrpc/chat.bsky.convo.listConvos?limit=2');
    const headers = forwarded.init.headers as Record<string, string>;
    expect(headers['authorization']).toBe('Bearer signed.service.token');
    expect(headers['accept-language']).toBe('en');
    expect(headers['cookie']).toBeUndefined();
    expect(forwarded.init.redirect).toBe('manual');
  });

  it('sends POST bodies as JSON and passes upstream errors back', async () => {
    const { proxy, calls } = buildProxy(() => jsonResponse({ error: 'InvalidRequest', message: 'no' }, 400));
    const res = await proxy.handle({
      method: 'POST',
      nsid: 'chat.bsky.convo.sendMessage',
      rawQuery: '',
      body: { convoId: 'c1', message: { text: 'hi' } },
      headers: {},
      session: fullSession,
    });
    expect(res.status).toBe(400);
    const forwarded = calls.at(-1)!;
    expect(forwarded.init.method).toBe('POST');
    expect(JSON.parse(String(forwarded.init.body))).toEqual({ convoId: 'c1', message: { text: 'hi' } });
  });

  it('refuses a non-chat method, an app password and another service', async () => {
    const { proxy, signServiceAuth } = buildProxy(() => jsonResponse({}));
    const base = { method: 'GET' as const, rawQuery: '', headers: {}, session: fullSession };
    expect((await proxy.handle({ ...base, nsid: 'app.bsky.feed.getTimeline' })).status).toBe(400);
    expect((await proxy.handle({ ...base, nsid: 'chat.bsky.convo.listConvos', session: { ...fullSession, credential: 'app:1' } as AtSessionContext })).status).toBe(403);
    expect((await proxy.handle({ ...base, nsid: 'chat.bsky.convo.listConvos', headers: { 'atproto-proxy': 'did:web:evil.example#bsky_chat' } })).status).toBe(400);
    expect(signServiceAuth).not.toHaveBeenCalled();
  });

  it('refuses a redirect and an oversized answer, and caches the DID document', async () => {
    let mode: 'redirect' | 'large' = 'redirect';
    const { proxy, calls } = buildProxy(() =>
      mode === 'redirect'
        ? new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } })
        : new Response('x'.repeat(16), { status: 200, headers: { 'content-length': String(8 * 1024 * 1024) } }),
    );
    const call = () => proxy.handle({ method: 'GET', nsid: 'chat.bsky.convo.listConvos', rawQuery: '', headers: {}, session: fullSession });
    expect((await call()).status).toBe(502);
    mode = 'large';
    expect((await call()).status).toBe(502);
    expect(calls.filter((c) => c.url.endsWith('/.well-known/did.json'))).toHaveLength(1);
  });

  it('answers 500 when signing fails, without calling the chat service', async () => {
    const { proxy, calls, signServiceAuth } = buildProxy(() => jsonResponse({}));
    signServiceAuth.mockRejectedValueOnce(new Error('signer down'));
    const res = await proxy.handle({ method: 'GET', nsid: 'chat.bsky.convo.listConvos', rawQuery: '', headers: {}, session: fullSession });
    expect(res.status).toBe(500);
    expect(calls.some((c) => c.url.includes('/xrpc/'))).toBe(false);
  });
});

describe('chat.bsky.* route', () => {
  function buildApp(withProxy: boolean) {
    const handle = vi.fn(async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') }));
    const app = Fastify({ logger: false });
    registerAtXrpcRoutes(app, {
      xrpcServer: { handleAuthenticatedRequest: vi.fn() } as never,
      sessionService: { verifyAccessToken: vi.fn(async () => fullSession) } as never,
      ...(withProxy ? { chatProxy: { handle } as unknown as AtChatProxy } : {}),
    });
    return { app, handle };
  }

  it('authenticates and passes the method and query to the proxy', async () => {
    const { app, handle } = buildApp(true);
    const res = await app.inject({
      method: 'GET',
      url: '/xrpc/chat.bsky.convo.getLog?cursor=abc',
      headers: { authorization: 'Bearer t' },
    });
    expect(res.statusCode).toBe(200);
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({
      method: 'GET',
      nsid: 'chat.bsky.convo.getLog',
      rawQuery: 'cursor=abc',
    }));
    await app.close();
  });

  it('needs a token, and is absent when switched off', async () => {
    const on = buildApp(true);
    expect((await on.app.inject({ method: 'GET', url: '/xrpc/chat.bsky.convo.listConvos' })).statusCode).toBe(401);
    expect(on.handle).not.toHaveBeenCalled();
    await on.app.close();
    const off = buildApp(false);
    expect((await off.app.inject({ method: 'GET', url: '/xrpc/chat.bsky.convo.listConvos', headers: { authorization: 'Bearer t' } })).statusCode).toBe(404);
    await off.app.close();
  });
});
