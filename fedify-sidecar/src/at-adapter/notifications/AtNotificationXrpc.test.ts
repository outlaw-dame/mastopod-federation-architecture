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

describe('the app’s grouped notifications', () => {
  const ME = session.did;
  const DAVE = 'did:plc:dddddddddddddddddddddddd';
  const GROUPED = '/xrpc/app.bsky.notification.getGroupedNotifications';
  const NSID = 'app.bsky.notification.getGroupedNotifications';
  const MINE = `at://${ME}/app.bsky.feed.post/3kpost`;
  const at = (hours: number) => new Date(Date.parse('2026-12-24T12:00:00.000Z') - hours * 3_600_000).toISOString();
  const row = (id: string, kind: string, actorDid: string, hours: number, more: Record<string, unknown> = {}) => ({
    id, kind, actorDid, uri: `at://${actorDid}/app.bsky.graph.follow/${id}`, reasonSubject: null, createdAt: at(hours), isRead: false, ...more,
  });
  const like = (id: string, actor: string, hours: number, subject = MINE, more = {}) =>
    row(id, 'favourite', actor, hours, { uri: `at://${actor}/app.bsky.feed.like/${id}`, reasonSubject: subject, ...more });
  const post = (uri: string, parent?: string) => ({
    uri, cid: `cid-${uri.slice(-5)}`, author: { did: uri.split('/')[2], handle: 'x.test' }, indexedAt: at(0),
    record: { $type: 'app.bsky.feed.post', text: 't', createdAt: at(0), ...(parent ? { reply: { parent: { uri: parent, cid: 'c' }, root: { uri: parent, cid: 'c' } } } : {}) },
  });

  function grouped(pages: Array<ReturnType<typeof row>[]>) {
    const known = new Map([post(MINE), post(REPLY, MINE), post(`at://${BOB}/app.bsky.feed.post/3knew`, `at://${BOB}/app.bsky.feed.post/3kgone`)].map((p) => [p.uri, p]));
    const calls: string[] = [];
    const appView = {
      handle: vi.fn(async (req: { nsid: string; rawQuery: string }) => {
        calls.push(req.nsid);
        const asked = new URLSearchParams(req.rawQuery);
        if (req.nsid === 'app.bsky.actor.getProfiles') {
          return json({ profiles: asked.getAll('actors').filter((d) => d !== 'did:plc:gone').map((did) => ({
            did, handle: 'x.test', followersCount: 3, ...(did === CAROL ? { viewer: { following: `at://${ME}/app.bsky.graph.follow/1` } } : {}),
          })) });
        }
        if (req.nsid === 'app.bsky.feed.getPosts') return json({ posts: asked.getAll('uris').flatMap((uri) => known.get(uri) ?? []) });
        return json({ groups: ['from bluesky'] });
      }),
    } as unknown as AtChatProxy;
    const list = vi.fn(async (_id: string, options: { cursor?: string }) => ({
      notifications: (options.cursor ? pages[pages.findIndex((page) => page.at(-1)?.id === options.cursor) + 1] : pages[0]) ?? [],
      seenAt: at(1),
    }));
    const xrpc = new AtNotificationXrpc({
      pod: { list, unreadCount: vi.fn(), seen: vi.fn() } as unknown as AtPodNotificationClient,
      appView,
      records: { getRecord: vi.fn() },
    });
    return { list, calls, ask: async (input = {}) => (await xrpc.handle(GROUPED, input, session, {})).body as any };
  }

  it('puts likes of one post and new followers together, and brings each view once', async () => {
    const { ask, calls } = grouped([[
      row('9', 'reply', CAROL, 0, { uri: REPLY, reasonSubject: MINE }),
      like('8', BOB, 1), like('7', CAROL, 2), row('6', 'follow', BOB, 3), row('5', 'follow', DAVE, 4), like('4', BOB, 5),
    ]]);
    const body = await ask();
    expect(body.groups).toEqual([
      { id: 'reply:9', isRead: false, indexedAt: at(0), count: 1, kind: { $type: `${NSID}#replyNotification`, post: REPLY, parent: MINE } },
      // Bob liked it, took it back and liked it again: there once.
      { id: 'favourite:8', isRead: false, indexedAt: at(1), count: 2, kind: { $type: `${NSID}#likeGroup`, post: MINE, items: [{ actor: BOB }, { actor: CAROL }] } },
      { id: 'follow:6', isRead: false, indexedAt: at(3), count: 2, kind: { $type: `${NSID}#followGroup`, items: [{ actor: BOB }, { actor: DAVE }] } },
    ]);
    expect(body.relatedViews.map((v: any) => [v.$type, v.did ?? v.uri]).sort()).toEqual([
      ['app.bsky.actor.defs#profileViewBasic', BOB], ['app.bsky.actor.defs#profileViewBasic', CAROL], ['app.bsky.actor.defs#profileViewBasic', DAVE],
      ['app.bsky.feed.defs#postView', MINE], ['app.bsky.feed.defs#postView', REPLY],
    ].sort());
    expect(body.relatedViews[0]).not.toHaveProperty('followersCount');
    expect(body).toMatchObject({ seenAt: at(1) });
    expect(body).not.toHaveProperty('cursor');
    // The reply's parent was among the posts already: one read of each kind.
    expect(calls.sort()).toEqual(['app.bsky.actor.getProfiles', 'app.bsky.feed.getPosts']);
  });

  it('starts another group for older ones, read ones and other posts, and leaves out what can’t be shown', async () => {
    const { ask } = grouped([[
      like('9', BOB, 0), like('8', CAROL, 1, MINE, { isRead: true }), like('7', DAVE, 60, MINE, { isRead: true }),
      like('6', BOB, 61, `at://${ME}/app.bsky.feed.post/3kdeleted`), like('5', BOB, 62, `at://${ME}/app.bsky.feed.generator/f`),
      row('4', 'follow', 'did:plc:gone', 63),
    ]]);
    expect((await ask()).groups.map((g: any) => g.id)).toEqual(['favourite:9', 'favourite:8', 'favourite:7']);
  });

  it('serves each tab from the Pod’s kinds, reading on past pages with nothing to show', async () => {
    const newPost = `at://${BOB}/app.bsky.feed.post/3knew`;
    const alerts = grouped([[row('3', 'status', BOB, 0, { uri: newPost })]]);
    const activity = await alerts.ask({ feed: 'activity' });
    expect(alerts.list).toHaveBeenCalledWith(ALICE, { limit: 30, types: ['status'] });
    const parent = `at://${BOB}/app.bsky.feed.post/3kgone`;
    expect(activity.groups[0].kind).toEqual({ $type: `${NSID}#subscribedPostGroup`, items: [{ actor: BOB, post: newPost, parent }] });
    expect(activity.relatedViews).toContainEqual({ $type: 'app.bsky.feed.defs#notFoundPost', uri: parent, notFound: true });

    const followers = grouped([[row('3', 'follow', BOB, 0), row('2', 'follow', DAVE, 0)]]);
    expect((await followers.ask({ feed: 'followers' })).groups).toHaveLength(2);

    const followed = grouped([[row('9', 'follow', BOB, 0), like('8', BOB, 0)], [like('7', CAROL, 0), like('6', BOB, 0)], [like('5', CAROL, 0)]]);
    const body = await followed.ask({ feed: 'people-i-follow', limit: '2' });
    expect(body.groups.map((g: any) => g.kind.items)).toEqual([[{ actor: CAROL }]]);
    expect(body.cursor).toBe('6');
    expect(followed.list).toHaveBeenCalledTimes(2);

    expect(await followers.ask({ feed: 'constructor' })).toEqual({ groups: [], relatedViews: [] });
    expect(await followers.ask({ limit: '51' })).toMatchObject({ error: 'InvalidRequest' });
  });

  it('gives Bluesky’s own when the Pod has no list', async () => {
    const { xrpc, appViewCalls } = build({ list: vi.fn(async () => null) });
    await xrpc.handle(GROUPED, { feed: 'all' }, session, {}, 'feed=all');
    expect(appViewCalls).toEqual([{ nsid: NSID, rawQuery: 'feed=all' }]);
  });
});

describe('request bodies on the running server, which hands JSON over as text', () => {
  it('reach the Pod and Bluesky parsed', async () => {
    const { xrpc, podClient } = build();
    const passedOn = vi.fn(async () => json({}));
    const app = Fastify({ logger: false });
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    registerAtXrpcRoutes(app, {
      xrpcServer: { handleAuthenticatedRequest: vi.fn() } as never,
      sessionService: { verifyAccessToken: vi.fn(async () => session) } as never,
      appViewProxy: { handle: passedOn } as unknown as AtChatProxy,
      chatProxy: { handle: passedOn } as unknown as AtChatProxy,
      notifications: xrpc,
    });
    const post = (nsid: string, payload: string) => app.inject({
      method: 'POST', url: `/xrpc/${nsid}`, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, payload,
    });
    expect((await post('app.bsky.notification.updateSeen', '{"seenAt":"2026-12-24T12:00:00Z"}')).statusCode).toBe(200);
    expect(podClient.seen).toHaveBeenCalledWith(ALICE, '2026-12-24T12:00:00Z');
    await post('chat.bsky.convo.updateRead', '{"convoId":"c1"}');
    expect(passedOn).toHaveBeenLastCalledWith(expect.objectContaining({ nsid: 'chat.bsky.convo.updateRead', body: { convoId: 'c1' } }));
    await post('app.bsky.notification.putPreferencesV2', '{"like":{"push":false}}');
    expect(passedOn).toHaveBeenLastCalledWith(expect.objectContaining({ body: { like: { push: false } } }));
    expect((await post('app.bsky.notification.updateSeen', '{oops')).json()).toMatchObject({ error: 'InvalidRequest' });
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
