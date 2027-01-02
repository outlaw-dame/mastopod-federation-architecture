/**
 * An OAuth app with narrow repo:, blob: and rpc: permissions, through the HTTP routes to the write methods.
 */
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { AtSessionContext } from '../../auth/AtSessionTypes.js';
import type { OAuthTokenVerifyResult } from '../../oauth/OAuthTypes.js';
import { AtNotificationXrpc } from '../../notifications/AtNotificationXrpc.js';
import type { AtChatProxyRequest } from '../AtChatProxy.js';
import { registerAtXrpcRoutes } from '../AtXrpcFastifyBridge.js';
import { mapToXrpcError } from '../middleware/XrpcErrorMapper.js';
import { RepoApplyWritesRoute } from '../routes/RepoApplyWritesRoute.js';
import { RepoCreateRecordRoute } from '../routes/RepoCreateRecordRoute.js';
import { RepoDeleteRecordRoute } from '../routes/RepoDeleteRecordRoute.js';
import { RepoPutRecordRoute } from '../routes/RepoPutRecordRoute.js';

const DID = 'did:plc:abc';
const POST = 'app.bsky.feed.post';
const LIKE = 'app.bsky.feed.like';

function session(oauthScopes: string[]): AtSessionContext {
  return { canonicalAccountId: 'account-1', did: DID, handle: 'alice.example.com', scope: 'app_password_restricted', oauthScopes };
}

function build(verified: OAuthTokenVerifyResult) {
  const result = { uri: `at://${DID}/${POST}/1`, cid: 'bafy' };
  const gateway = {
    createRecord: vi.fn(async () => result),
    putRecord: vi.fn(async () => result),
    deleteRecord: vi.fn(async () => ({})),
  };
  const routes: Record<string, { handle: (body: never, auth: AtSessionContext) => Promise<{ headers: Record<string, string>; body: unknown }> }> = {
    createRecord: new RepoCreateRecordRoute(gateway as never),
    putRecord: new RepoPutRecordRoute(gateway as never),
    deleteRecord: new RepoDeleteRecordRoute(gateway as never),
    applyWrites: new RepoApplyWritesRoute(gateway as never),
  };
  const handleUploadBlob = vi.fn(async () => ({ status: 200, headers: {}, body: { blob: {} } }));
  const verifyAccessToken = vi.fn(async () => null);
  const verify = vi.fn(async () => verified);
  const app = Fastify({ logger: false, trustProxy: true });
  registerAtXrpcRoutes(app, {
    xrpcServer: {
      handleUploadBlob,
      handleAuthenticatedRequest: async (_method: string, path: string, body: never, auth: AtSessionContext) => {
        try {
          return { status: 200, ...(await routes[path.split('.').at(-1)!]!.handle(body, auth)) };
        } catch (error) {
          return { headers: {}, ...mapToXrpcError(error) };
        }
      },
    } as never,
    sessionService: { verifyAccessToken } as never,
    oauthTokenVerifier: { verify } as never,
  });
  const call = (method: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: `/xrpc/com.atproto.repo.${method}`,
      headers: { authorization: 'DPoP token', dpop: 'proof', 'content-type': 'application/json', ...headers },
      payload: payload as never,
    });
  return { call, gateway, handleUploadBlob, verify, verifyAccessToken };
}

const record = { text: 'hi' };

describe('narrow OAuth permissions on writes', () => {
  it('writes the granted collection and refuses any other, naming the missing permission', async () => {
    const { call, gateway } = build({ session: session(['atproto', `repo:${POST}?action=create`]) });
    expect((await call('createRecord', { repo: DID, collection: POST, record })).statusCode).toBe(200);
    const like = await call('createRecord', { repo: DID, collection: LIKE, record });
    expect(like.statusCode).toBe(403);
    expect(like.json()).toEqual({ error: 'ScopeMissingError', message: `Missing required scope "repo:${LIKE}?action=create"` });
    expect(gateway.createRecord).toHaveBeenCalledTimes(1);
  });

  it('putRecord needs create and update; deleteRecord needs delete', async () => {
    const { call, gateway } = build({ session: session(['atproto', `repo:${POST}?action=create`]) });
    expect((await call('putRecord', { repo: DID, collection: POST, rkey: '1', record })).statusCode).toBe(403);
    expect((await call('deleteRecord', { repo: DID, collection: POST, rkey: '1' })).statusCode).toBe(403);
    expect(gateway.putRecord).not.toHaveBeenCalled();
    expect(gateway.deleteRecord).not.toHaveBeenCalled();

    const all = build({ session: session(['atproto', `repo:${POST}`]) });
    expect((await all.call('putRecord', { repo: DID, collection: POST, rkey: '1', record })).statusCode).toBe(200);
    expect((await all.call('deleteRecord', { repo: DID, collection: POST, rkey: '1' })).statusCode).toBe(200);
  });

  it('creating a profile replaces the one there is, so it needs update too', async () => {
    const collection = 'app.bsky.actor.profile';
    const writes = [{ $type: 'com.atproto.repo.applyWrites#create', collection, rkey: 'self', value: record }];
    const { call, gateway } = build({ session: session(['atproto', `repo:${collection}?action=create`]) });
    const refused = await call('createRecord', { repo: DID, collection, record });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().message).toBe(`Missing required scope "repo:${collection}?action=update"`);
    expect((await call('applyWrites', { repo: DID, writes })).statusCode).toBe(403);
    expect(gateway.createRecord).not.toHaveBeenCalled();

    const both = build({ session: session(['atproto', `repo:${collection}?action=create&action=update`]) });
    expect((await both.call('createRecord', { repo: DID, collection, record })).statusCode).toBe(200);
    expect((await both.call('applyWrites', { repo: DID, writes })).statusCode).toBe(200);
  });

  it('applyWrites writes nothing when one of its writes is not granted', async () => {
    const { call, gateway } = build({ session: session(['atproto', `repo:${POST}`]) });
    const write = (collection: string) => ({ $type: 'com.atproto.repo.applyWrites#create', collection, value: record });
    expect((await call('applyWrites', { repo: DID, writes: [write(POST), write(LIKE)] })).statusCode).toBe(403);
    expect(gateway.createRecord).not.toHaveBeenCalled();
    expect((await call('applyWrites', { repo: DID, writes: [write(POST), write(POST)] })).statusCode).toBe(200);
  });

  it('uploads only the granted media types', async () => {
    const { call, handleUploadBlob } = build({ session: session(['atproto', 'blob:image/*']) });
    expect((await call('uploadBlob', Buffer.from('x'), { 'content-type': 'image/png' })).statusCode).toBe(200);
    expect((await call('uploadBlob', Buffer.from('x'), { 'content-type': 'video/mp4' })).statusCode).toBe(403);
    expect(handleUploadBlob).toHaveBeenCalledTimes(1);
  });
});

describe('Authorization: DPoP', () => {
  it('checks the proof against the address the app called, not this service\'s own', async () => {
    const { call, verify } = build({ session: session(['atproto', `repo:${POST}`]) });
    const answer = await call('createRecord', { repo: DID, collection: POST, record }, {
      host: 'fedify-sidecar:8080',
      'x-forwarded-host': 'pds.example.com',
      'x-forwarded-proto': 'https',
    });
    expect(answer.statusCode).toBe(200);
    expect(verify).toHaveBeenCalledWith('DPoP token', 'proof', 'POST', 'https://pds.example.com/xrpc/com.atproto.repo.createRecord');
  });

  it('is never tried as a password session, and asks the app to refresh its token', async () => {
    const { call, verifyAccessToken } = build({ session: null, errorCode: 'invalid_token' });
    const dpop = await call('createRecord', { repo: DID, collection: POST, record });
    expect(dpop.statusCode).toBe(401);
    expect(dpop.headers['www-authenticate']).toBe('DPoP error="invalid_token"');
    expect(verifyAccessToken).not.toHaveBeenCalled();

    const bearer = await call('createRecord', { repo: DID, collection: POST, record }, { authorization: 'Bearer token' });
    expect(bearer.statusCode).toBe(401);
    expect(bearer.headers['www-authenticate']).toBeUndefined();
    expect(verifyAccessToken).toHaveBeenCalledWith('token');
  });
});

describe('an rpc: grant for the notifications list alone', () => {
  const route = '/xrpc/app.bsky.notification.listNotifications';
  const actorDid = 'did:plc:bob';
  const uri = `at://${actorDid}/${POST}/2`;

  function build() {
    const handle = vi.fn(async (req: AtChatProxyRequest) => {
      const body = req.nsid === 'app.bsky.actor.getProfiles'
        ? { profiles: [{ did: actorDid, handle: 'bob.example.com' }] }
        : { posts: [{ uri, cid: 'bafy', record: { text: 'hello' } }] };
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
    });
    const list = vi.fn(async () => ({
      notifications: [{ id: '1', kind: 'mention', uri, actorDid, isRead: false, createdAt: '2026-12-25T00:00:00.000Z' }],
      seenAt: null,
    }));
    return { handle, xrpc: new AtNotificationXrpc({ pod: { list }, appView: { handle }, records: {} } as never) };
  }

  it('fills in the profiles and posts of the list, and is refused without the grant', async () => {
    const grant = 'rpc:app.bsky.notification.listNotifications?aud=did:web:api.bsky.app%23bsky_appview';
    const { xrpc, handle } = build();
    const answer = await xrpc.handle(route, {}, session(['atproto', grant]), {});
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ notifications: [{ uri, author: { handle: 'bob.example.com' } }] });
    expect(handle.mock.calls.every(([req]) => req.session.oauthScopes === undefined)).toBe(true);
    expect((await xrpc.handle(route, {}, session(['atproto', `repo:${POST}`]), {})).status).toBe(403);
    const elsewhere = 'rpc:app.bsky.notification.listNotifications?aud=did:web:other.example%23bsky_appview';
    const headers = { 'atproto-proxy': 'did:web:other.example#bsky_appview' };
    expect((await xrpc.handle(route, {}, session(['atproto', elsewhere]), headers)).status).toBe(403);
  });
});
