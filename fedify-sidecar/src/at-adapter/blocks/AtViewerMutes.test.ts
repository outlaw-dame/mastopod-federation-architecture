/**
 * Mutes kept in the Pod, marked on the AppView's profile views so the Bluesky app hides muted accounts.
 */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { AtViewerMutes, markMuted } from './AtViewerMutes.js';
import { registerAtXrpcRoutes } from '../xrpc/AtXrpcFastifyBridge.js';
import type { AtChatProxy } from '../xrpc/AtChatProxy.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { AtPrivateStateXrpc } from './AtPrivateStateXrpc.js';

const MUTED = 'did:plc:mmmmmmmmmmmmmmmmmmmmmmmm';
const LISTED = 'did:plc:llllllllllllllllllllllll';
const OTHER = 'did:plc:oooooooooooooooooooooooo';
const LIST = 'at://did:plc:xxxxxxxxxxxxxxxxxxxxxxxx/app.bsky.graph.list/3kmod';
const session = { canonicalAccountId: 'https://pod.example/alice', did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', handle: 'alice.test', scope: 'full', credential: 'password' } as AtSessionContext;

const timeline = {
  feed: [
    { post: { uri: 'at://x/app.bsky.feed.post/1', author: { did: MUTED, handle: 'm.test', viewer: { following: 'f' } }, record: { text: 'hi' } } },
    { post: { uri: 'at://x/app.bsky.feed.post/2', author: { did: OTHER, handle: 'o.test' } }, reason: { $type: 'app.bsky.feed.defs#reasonRepost', by: { did: LISTED, handle: 'l.test' } } },
  ],
};

function mutes(source = { list: vi.fn(async () => [MUTED]), listLists: vi.fn(async () => [LIST]) }) {
  const lists = { cached: (uri: string) => (uri === LIST ? { items: new Map([['3kitem', LISTED]]) } : null) };
  return { viewerMutes: new AtViewerMutes({ source, lists }), source };
}

describe('viewer mutes', () => {
  it('marks muted and muted-list accounts on every profile view, keeping the rest of the viewer state', async () => {
    const { viewerMutes } = mutes();
    const out = await viewerMutes.markBody(session.canonicalAccountId, Buffer.from(JSON.stringify(timeline)), 'application/json; charset=utf-8');
    const body = JSON.parse(out!.toString());
    expect(body.feed[0].post.author.viewer).toEqual({ following: 'f', muted: true });
    expect(body.feed[1].reason.by.viewer).toEqual({ muted: true });
    expect(body.feed[1].post.author.viewer).toBeUndefined();
    expect(body.feed[0].post.record).toEqual({ text: 'hi' });
  });

  it('sends an answer with nothing to mark as it came, and reads the Pod once per 30 seconds', async () => {
    const { viewerMutes, source } = mutes();
    const plain = Buffer.from(JSON.stringify({ feed: [{ post: { author: { did: OTHER, handle: 'o.test' } } }] }));
    expect(await viewerMutes.markBody(session.canonicalAccountId, plain, 'application/json')).toBeNull();
    expect(await viewerMutes.markBody(session.canonicalAccountId, plain, 'application/json')).toBeNull();
    expect(source.list).toHaveBeenCalledTimes(1);
    viewerMutes.forget(session.canonicalAccountId);
    await viewerMutes.markBody(session.canonicalAccountId, plain, 'application/json');
    expect(source.list).toHaveBeenCalledTimes(2);
    expect(await viewerMutes.markBody(session.canonicalAccountId, Buffer.from('x'), 'image/png')).toBeNull();
  });

  it('marks nothing when the Pod can’t be read, and asks again next time', async () => {
    const source = { list: vi.fn(async () => { throw new Error('down'); }), listLists: vi.fn(async () => []) };
    const { viewerMutes } = mutes(source);
    expect(await viewerMutes.markBody(session.canonicalAccountId, Buffer.from(JSON.stringify(timeline)), 'application/json')).toBeNull();
    await viewerMutes.markBody(session.canonicalAccountId, Buffer.from(JSON.stringify(timeline)), 'application/json');
    expect(source.list).toHaveBeenCalledTimes(2);
  });

  it('leaves a muted account’s reposts out of feeds, and keeps them on its own profile', async () => {
    const { viewerMutes } = mutes();
    const read = async (nsid: string) =>
      JSON.parse(
        (await viewerMutes.markBody(session.canonicalAccountId, Buffer.from(JSON.stringify(timeline)), 'application/json', nsid))!.toString(),
      ).feed;
    for (const nsid of ['app.bsky.feed.getTimeline', 'app.bsky.feed.getFeed', 'app.bsky.feed.getListFeed']) {
      expect((await read(nsid)).some((item: { reason?: unknown }) => item.reason)).toBe(false);
      expect(await read(nsid)).toHaveLength(timeline.feed.length - 1);
    }
    expect(await read('app.bsky.feed.getAuthorFeed')).toHaveLength(timeline.feed.length);
  });

  it('only marks objects that are profile views', () => {
    const value = { did: MUTED, text: 'not a profile' };
    expect(markMuted(value, new Set([MUTED]))).toBe(0);
    expect(value).toEqual({ did: MUTED, text: 'not a profile' });
  });

  it('marks what the AppView pipethrough answers, and a mute shows at once', async () => {
    const { viewerMutes, source } = mutes();
    const proxy = { handle: vi.fn(async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(timeline)) })) };
    const privateHandle = vi.fn(async () => ({ status: 200, body: {} }));
    const app = Fastify({ logger: false });
    registerAtXrpcRoutes(app, {
      xrpcServer: { handleAuthenticatedRequest: vi.fn() } as never,
      sessionService: { verifyAccessToken: vi.fn(async () => session) } as never,
      appViewProxy: proxy as unknown as AtChatProxy,
      privateState: { handle: privateHandle, headers: {} } as unknown as AtPrivateStateXrpc,
      viewerMutes,
    });
    const auth = { authorization: 'Bearer t' };
    const res = await app.inject({ method: 'GET', url: '/xrpc/app.bsky.feed.getTimeline', headers: auth });
    expect(res.json().feed[0].post.author.viewer.muted).toBe(true);
    await app.inject({ method: 'POST', url: '/xrpc/app.bsky.graph.muteActor', headers: auth, payload: { actor: OTHER } });
    await app.inject({ method: 'GET', url: '/xrpc/app.bsky.feed.getTimeline', headers: auth });
    expect(source.list).toHaveBeenCalledTimes(2);
    await app.close();
  });
});
