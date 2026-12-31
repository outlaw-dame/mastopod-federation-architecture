/** com.atproto.moderation.createReport passed on to a labeler, as a PDS does for the Bluesky app and for Paper. */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createReportProxy, type AtChatProxy } from '../AtChatProxy.js';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import { oauthScopesAllowRoute } from '../../oauth/OAuthScopePolicy.js';
import type { AtSessionContext } from '../../auth/AtSessionTypes.js';

const BLUESKY = 'did:plc:ar7c4by46qjdydhdevvrndac';
const NSID = 'com.atproto.moderation.createReport';
const session = (extra: Partial<AtSessionContext> = {}): AtSessionContext =>
  ({ canonicalAccountId: 'account-1', did: 'did:plc:alice', handle: 'alice.example.com', scope: 'full', credential: 'password', ...extra }) as AtSessionContext;
const report = { reasonType: 'tools.ozone.report.defs#reasonOther', subject: { $type: 'com.atproto.admin.defs#repoRef', did: 'did:plc:bob' } };

function build() {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const answer = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const did = url === 'https://labels.example/.well-known/did.json' ? 'did:web:labels.example' : url.replace('https://plc.directory/', '');
    return url.includes('/xrpc/')
      ? new Response('{"id":7}', { headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ id: did, service: [{ id: '#atproto_labeler', type: 'AtprotoLabeler', serviceEndpoint: 'https://mod.example' }] }));
  };
  const signServiceAuth = vi.fn(async () => ({ token: 'signed' }));
  const proxy = createReportProxy({
    signServiceAuth,
    fetchImpl: vi.fn(async () => { throw new Error('labelers are reached at public addresses only'); }) as unknown as typeof fetch,
    feedFetchImpl: answer as unknown as typeof fetch,
  });
  const send = (header?: string, extra = {}, method: 'GET' | 'POST' = 'POST') =>
    proxy.handle({ method, nsid: NSID, rawQuery: '', body: report, headers: header ? { 'atproto-proxy': header } : {}, session: session(extra) });
  return { proxy, calls, signServiceAuth, send };
}

describe('report pipethrough', () => {
  it.each([
    [undefined, BLUESKY, `https://plc.directory/${BLUESKY}`],
    [`${BLUESKY}#atproto_labeler`, BLUESKY, `https://plc.directory/${BLUESKY}`],
    ['did:web:labels.example#atproto_labeler', 'did:web:labels.example', 'https://labels.example/.well-known/did.json'],
  ])('sends the report to the labeler named (%s)', async (header, did, doc) => {
    const { calls, signServiceAuth, send } = build();
    const answer = await send(header);
    expect(answer.status).toBe(200);
    expect(signServiceAuth).toHaveBeenCalledWith({ canonicalAccountId: 'account-1', did: 'did:plc:alice', aud: did, lxm: NSID });
    expect(calls.map((call) => call.url)).toEqual([doc, `https://mod.example/xrpc/${NSID}`]);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual(report);
    expect((calls[1]!.init.headers as Record<string, string>)['authorization']).toBe('Bearer signed');
  });

  it('takes no other service, address, method or session', async () => {
    const { calls, signServiceAuth, send } = build();
    expect((await send(`${BLUESKY}#bsky_appview`)).status).toBe(400);
    expect((await send('did:web:labels.example:8080#atproto_labeler')).status).toBe(400);
    expect((await send(undefined, {}, 'GET')).status).toBe(400);
    expect((await send(undefined, { oauthScopes: ['atproto'] })).status).toBe(403);
    expect(calls).toEqual([]);
    expect(signServiceAuth).not.toHaveBeenCalled();
  });

  it('is reached by an rpc: grant for it, and by no other grant', () => {
    const path = `/xrpc/${NSID}`;
    expect(oauthScopesAllowRoute(['atproto', `rpc:${NSID}?aud=*`], path)).toBe(true);
    expect(oauthScopesAllowRoute(['atproto', 'rpc:app.bsky.feed.getTimeline?aud=*'], path)).toBe(false);
    expect(oauthScopesAllowRoute(['atproto', 'transition:generic'], path)).toBe(true);
  });

  it('has a route that needs a session', async () => {
    const handle = vi.fn(async () => ({ status: 200, headers: {}, body: Buffer.from('{"id":7}') }));
    const app = Fastify();
    registerAtXrpcRoutes(app, {
      xrpcServer: {} as never,
      sessionService: { verifyAccessToken: vi.fn(async () => session()) } as never,
      reportProxy: { handle } as unknown as AtChatProxy,
    });
    const url = `/xrpc/${NSID}`;
    expect((await app.inject({ method: 'POST', url, payload: report })).statusCode).toBe(401);
    expect(handle).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer t' }, payload: report })).statusCode).toBe(200);
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ method: 'POST', nsid: NSID, body: report }));
    await app.close();
  });
});
