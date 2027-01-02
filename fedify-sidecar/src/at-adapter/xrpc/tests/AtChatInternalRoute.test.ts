import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { AtChatProxy } from '../AtChatProxy.js';
import { registerAtChatInternalRoute } from '../AtChatInternalRoute.js';
import type { IdentityBinding } from '../../../core-domain/identity/IdentityBinding.js';

const TOKEN = 'sidecar-token';
const WEBID = 'https://pod.example/alice/profile/card#me';
const chatDidDoc = {
  id: 'did:web:api.bsky.chat',
  service: [{ id: '#bsky_chat', type: 'BskyChatService', serviceEndpoint: 'https://api.bsky.chat' }],
};

function build(binding: Partial<IdentityBinding> | null = { canonicalAccountId: 'acct-1', atprotoDid: 'did:plc:alice', atprotoHandle: 'alice.pod.example', atprotoSource: 'local' }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/did.json')) return new Response(JSON.stringify(chatDidDoc), { headers: { 'content-type': 'application/json' } });
    calls.push({ url, init: init ?? {} });
    return new Response(JSON.stringify({ convos: [] }), { headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const signServiceAuth = vi.fn(async () => ({ token: 'svc' }));
  const proxy = new AtChatProxy({ signServiceAuth, fetchImpl });
  const app = Fastify();
  registerAtChatInternalRoute(app, {
    sidecarToken: TOKEN,
    getChatProxy: () => proxy,
    getIdentity: async (webId) => (webId === WEBID && binding ? (binding as IdentityBinding) : null),
  });
  return { app, calls, signServiceAuth };
}

const post = (app: ReturnType<typeof Fastify>, payload: unknown, token = TOKEN) =>
  app.inject({ method: 'POST', url: '/internal/atproto/chat', headers: { authorization: `Bearer ${token}` }, payload: payload as object });

describe('POST /internal/atproto/chat', () => {
  it('needs the sidecar token', async () => {
    const { app } = build();
    expect((await post(app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.convo.listConvos' }, 'wrong')).statusCode).toBe(401);
  });

  it('passes a call on as the account, with a service-auth token for its DID', async () => {
    const { app, calls, signServiceAuth } = build();
    const res = await post(app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.convo.listConvos', query: { limit: '20' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ convos: [] });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(calls[0]!.url).toBe('https://api.bsky.chat/xrpc/chat.bsky.convo.listConvos?limit=20');
    expect(signServiceAuth).toHaveBeenCalledWith({ canonicalAccountId: 'acct-1', did: 'did:plc:alice', aud: 'did:web:api.bsky.chat', lxm: 'chat.bsky.convo.listConvos' });
  });

  it('sends a message body on POST', async () => {
    const { app, calls } = build();
    const res = await post(app, { webId: WEBID, method: 'POST', nsid: 'chat.bsky.convo.sendMessage', body: { convoId: 'c1', message: { text: 'hi' } } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ convoId: 'c1', message: { text: 'hi' } });
  });

  it('takes only the listed conversation methods, each by its own method', async () => {
    const { app, calls } = build();
    for (const nsid of ['chat.bsky.moderation.getActorMetadata', 'app.bsky.feed.getTimeline', 'chat.bsky.convo.list.extra', 'com.atproto.server.deleteAccount', 'chat.bsky.convo.sendMessage']) {
      expect((await post(app, { webId: WEBID, method: 'GET', nsid })).statusCode).toBe(400);
    }
    for (const nsid of ['chat.bsky.actor.deleteAccount', 'chat.bsky.actor.exportAccountData', 'chat.bsky.convo.listConvos']) {
      expect((await post(app, { webId: WEBID, method: 'POST', nsid, body: {} })).statusCode).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it('passes on Bluesky group chat calls', async () => {
    const { app, calls, signServiceAuth } = build();
    const res = await post(app, { webId: WEBID, method: 'POST', nsid: 'chat.bsky.group.createGroup', body: { name: 'Pottery', members: ['did:plc:bob', 'did:plc:cat'] } });
    expect(res.statusCode).toBe(200);
    expect(calls[0]!.url).toBe('https://api.bsky.chat/xrpc/chat.bsky.group.createGroup');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: 'Pottery', members: ['did:plc:bob', 'did:plc:cat'] });
    expect(signServiceAuth).toHaveBeenLastCalledWith(expect.objectContaining({ lxm: 'chat.bsky.group.createGroup' }));
    expect((await post(app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.actor.getStatus' })).statusCode).toBe(200);
    expect((await post(app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.group.listMutualGroups' })).statusCode).toBe(400);
  });

  it('refuses an account without a Bluesky identity here, or one hosted elsewhere', async () => {
    expect((await post(build(null).app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.convo.listConvos' })).statusCode).toBe(404);
    const external = build({ canonicalAccountId: 'acct-1', atprotoDid: 'did:plc:alice', atprotoSource: 'external' });
    expect((await post(external.app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.convo.listConvos' })).statusCode).toBe(404);
    expect(external.calls).toHaveLength(0);
  });

  it('refuses malformed requests', async () => {
    const { app } = build();
    expect((await post(app, { webId: 'not a url', method: 'GET', nsid: 'chat.bsky.convo.listConvos' })).statusCode).toBe(400);
    expect((await post(app, { webId: WEBID, method: 'DELETE', nsid: 'chat.bsky.convo.listConvos' })).statusCode).toBe(400);
    expect((await post(app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.convo.getMessages', body: {} })).statusCode).toBe(400);
    expect((await post(app, { webId: WEBID, method: 'GET', nsid: 'chat.bsky.convo.getMessages', query: { convoId: 5 } })).statusCode).toBe(400);
  });
});
