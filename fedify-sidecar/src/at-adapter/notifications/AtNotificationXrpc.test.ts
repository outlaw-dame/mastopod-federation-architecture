/**
 * The Bluesky app's notifications from the Pod's own list, with profiles and records filled in.
 */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { AtNotificationXrpc, HttpAtPodNotificationClient, type AtPodNotificationClient } from './AtNotificationXrpc.js';
import { registerAtXrpcRoutes } from '../xrpc/AtXrpcFastifyBridge.js';
import type { AtChatProxy } from '../xrpc/AtChatProxy.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';

const ALICE = 'https://pod.example/alice';
const BOB = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const CAROL = 'did:plc:cccccccccccccccccccccccc';
const POST = 'at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/3kpost';
const LIKE = `at://${BOB}/app.bsky.feed.like/3klike`;
const REPLY = `at://${CAROL}/app.bsky.feed.post/3kreply`;
const session = { canonicalAccountId: ALICE, did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', handle: 'alice.test', scope: 'full', credential: 'password' } as AtSessionContext;

function json(body: unknown) {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) };
}

function build(pod: Partial<AtPodNotificationClient> = {}) {
  const appViewCalls: Array<{ nsid: string; rawQuery: string }> = [];
  const appView = {
    handle: vi.fn(async (req: { nsid: string; rawQuery: string }) => {
      appViewCalls.push({ nsid: req.nsid, rawQuery: req.rawQuery });
      if (req.nsid === 'app.bsky.actor.getProfiles') {
        return json({ profiles: [{ did: BOB, handle: 'bob.test' }, { did: CAROL, handle: 'carol.test', viewer: { following: 'x' } }] });
      }
      if (req.nsid === 'app.bsky.feed.getPosts') {
        return json({ posts: [{ uri: REPLY, cid: 'bafyreply', record: { $type: 'app.bsky.feed.post', text: 'hi' }, author: {} }] });
      }
      return json({ notifications: ['from bluesky'] });
    }),
  } as unknown as AtChatProxy;
  const getRecord = vi.fn(async (did: string, collection: string, rkey: string) =>
    did === BOB && collection === 'app.bsky.feed.like' && rkey === '3klike'
      ? { cid: 'bafylike', value: { $type: 'app.bsky.feed.like', subject: { uri: POST, cid: 'bafypost' } } }
      : null,
  );
  const podClient: AtPodNotificationClient = {
    list: vi.fn(async () => ({
      notifications: [
        { id: '9', kind: 'reply', actorDid: CAROL, uri: REPLY, reasonSubject: POST, createdAt: '2026-12-24T12:00:00.000Z', isRead: false },
        { id: '8', kind: 'favourite', actorDid: BOB, uri: LIKE, reasonSubject: POST, createdAt: '2026-12-24T11:00:00.000Z', isRead: true },
        // A like whose record is gone: left out, the cursor still moves past it.
        { id: '7', kind: 'favourite', actorDid: BOB, uri: `at://${BOB}/app.bsky.feed.like/3kgone`, reasonSubject: POST, createdAt: '2026-12-24T10:00:00.000Z', isRead: true },
      ],
      seenAt: '2026-12-24T11:30:00.000Z',
    })),
    unreadCount: vi.fn(async () => 1),
    seen: vi.fn(async () => true),
    ...pod,
  };
  const xrpc = new AtNotificationXrpc({ pod: podClient, appView, records: { getRecord } });
  return { xrpc, podClient, appView, appViewCalls, getRecord };
}

describe('Bluesky app notifications from the Pod', () => {
  it('answers the Pod’s list with profiles, posts and records filled in, as the lexicon asks', async () => {
    const { xrpc, podClient, appViewCalls } = build();
    const answer = await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', { limit: '3' }, session, {});
    expect(podClient.list).toHaveBeenCalledWith(ALICE, { limit: 3 });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      notifications: [
        {
          uri: REPLY,
          cid: 'bafyreply',
          author: { did: CAROL, handle: 'carol.test', viewer: { following: 'x' } },
          reason: 'reply',
          reasonSubject: POST,
          record: { $type: 'app.bsky.feed.post', text: 'hi' },
          isRead: false,
          indexedAt: '2026-12-24T12:00:00.000Z',
          labels: [],
        },
        {
          uri: LIKE,
          cid: 'bafylike',
          author: { did: BOB, handle: 'bob.test' },
          reason: 'like',
          reasonSubject: POST,
          record: { $type: 'app.bsky.feed.like', subject: { uri: POST, cid: 'bafypost' } },
          isRead: true,
          indexedAt: '2026-12-24T11:00:00.000Z',
          labels: [],
        },
      ],
      cursor: '7',
      priority: false,
      seenAt: '2026-12-24T11:30:00.000Z',
    });
    // One profile read and one post read for the page.
    expect(appViewCalls.map((c) => c.nsid).sort()).toEqual(['app.bsky.actor.getProfiles', 'app.bsky.feed.getPosts']);
  });

  it('maps reasons to the Pod’s kinds, and checks limit and cursor', async () => {
    const { xrpc, podClient } = build();
    await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', { reasons: ['like', 'follow', 'starterpack-joined'], cursor: '42' }, session, {});
    expect(podClient.list).toHaveBeenCalledWith(ALICE, { limit: 50, cursor: '42', types: ['favourite', 'follow'] });
    expect((await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', { reasons: 'verified' }, session, {})).body).toEqual({
      notifications: [],
      priority: false,
    });
    expect((await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', { limit: '500' }, session, {})).status).toBe(400);
    expect((await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', { cursor: 'x; drop' }, session, {})).status).toBe(400);
  });

  it('keeps a like record a while instead of reading it again', async () => {
    const { xrpc, getRecord } = build();
    await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', {}, session, {});
    await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', {}, session, {});
    expect(getRecord.mock.calls.filter((c) => c[2] === '3klike')).toHaveLength(1);
  });

  it('serves the unread count and updateSeen from the Pod', async () => {
    const { xrpc, podClient } = build();
    expect((await xrpc.handle('/xrpc/app.bsky.notification.getUnreadCount', {}, session, {})).body).toEqual({ count: 1 });
    expect((await xrpc.handle('/xrpc/app.bsky.notification.updateSeen', { seenAt: '2026-12-24T12:00:00Z' }, session, {})).status).toBe(200);
    expect(podClient.seen).toHaveBeenCalledWith(ALICE, '2026-12-24T12:00:00Z');
    expect((await xrpc.handle('/xrpc/app.bsky.notification.updateSeen', { seenAt: 'soon' }, session, {})).status).toBe(400);
  });

  it('gives Bluesky’s own list when the Pod has none, and refuses a narrow OAuth token', async () => {
    const { xrpc, appViewCalls } = build({ list: vi.fn(async () => null), unreadCount: vi.fn(async () => null) });
    const answer = await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', {}, session, {}, 'limit=10');
    expect(appViewCalls.at(-1)).toEqual({ nsid: 'app.bsky.notification.listNotifications', rawQuery: 'limit=10' });
    expect(JSON.parse((answer.body as Buffer).toString())).toEqual({ notifications: ['from bluesky'] });
    expect((await xrpc.handle('/xrpc/app.bsky.notification.getUnreadCount', {}, session, {})).status).toBe(200);
    const narrow = { ...session, oauthScopes: ['atproto'] } as AtSessionContext;
    expect((await xrpc.handle('/xrpc/app.bsky.notification.listNotifications', {}, narrow, {})).status).toBe(403);
  });

  it('is reached by its own routes, ahead of the AppView pipethrough', async () => {
    const { xrpc } = build();
    const proxied = vi.fn(async () => json({}));
    const app = Fastify({ logger: false });
    registerAtXrpcRoutes(app, {
      xrpcServer: { handleAuthenticatedRequest: vi.fn() } as never,
      sessionService: { verifyAccessToken: vi.fn(async () => session) } as never,
      appViewProxy: { handle: proxied } as unknown as AtChatProxy,
      notifications: xrpc,
    });
    const auth = { authorization: 'Bearer t' };
    expect((await app.inject({ method: 'GET', url: '/xrpc/app.bsky.notification.getUnreadCount', headers: auth })).json()).toEqual({ count: 1 });
    expect((await app.inject({ method: 'POST', url: '/xrpc/app.bsky.notification.updateSeen', headers: auth, payload: { seenAt: '2026-12-24T12:00:00Z' } })).statusCode).toBe(200);
    expect(proxied).not.toHaveBeenCalled();
    await app.inject({ method: 'POST', url: '/xrpc/app.bsky.notification.registerPush', headers: auth, payload: {} });
    expect(proxied).toHaveBeenCalledWith(expect.objectContaining({ nsid: 'app.bsky.notification.registerPush' }));
    await app.close();
  });
});

describe('the Pod’s internal endpoint', () => {
  it('posts with the internal token and reads 404 and 503 as "no list here"', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let status = 200;
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(status === 200 ? JSON.stringify({ count: 3 }) : '{}', { status });
    }) as unknown as typeof fetch;
    const client = new HttpAtPodNotificationClient({ activityPodsBaseUrl: 'http://pod-backend:3000', bearerToken: 'secret', fetchImpl });
    expect(await client.unreadCount(ALICE)).toBe(3);
    expect(calls[0]!.url).toBe('http://pod-backend:3000/api/internal/notifications/atproto/unread-count');
    expect((calls[0]!.init.headers as Record<string, string>)['authorization']).toBe('Bearer secret');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ canonicalAccountId: ALICE });
    status = 503;
    expect(await client.unreadCount(ALICE)).toBeNull();
    status = 404;
    expect(await client.list(ALICE, { limit: 5 })).toBeNull();
    status = 500;
    await expect(client.unreadCount(ALICE)).rejects.toMatchObject({ status: 502 });
  });
});
