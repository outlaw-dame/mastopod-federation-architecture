/**
 * V6.5 Phase 7: AT XRPC Fastify Bridge
 *
 * Mounts all XRPC routes onto a Fastify instance.
 * Delegates all request handling to DefaultAtXrpcServer methods —
 * this module owns only the HTTP transport binding.
 *
 * Route categories:
 *   Unauthenticated GET/WS  → xrpcServer.handleRequest()
 *   Session creation (POST) → xrpcServer.handleCreateSession()
 *   Session refresh  (POST) → xrpcServer.handleRefreshSession()
 *   Authenticated writes    → extract Bearer token
 *                             → sessionService.verifyAccessToken()
 *                             → xrpcServer.handleAuthenticatedRequest()
 *   PLC identity methods    → same authentication → AtPlcIdentityXrpc
 *                             (ActivityPods signs and submits)
 *
 * WebSocket (subscribeRepos) is handled via raw 'upgrade' events on the
 * underlying Node HTTP server, not via @fastify/websocket, since the
 * project uses the plain `ws` package.
 */

import { Readable } from 'node:stream';
import {
  AT_SPACE_GET_ROUTES,
  AT_SPACE_IMPORT_MAX_BYTES,
  AT_SPACE_IMPORT_ROUTES,
  AT_SPACE_POST_ROUTES,
  AT_SPACE_SERVICE_ROUTES,
  AtSpaceXrpc,
} from '../spaces/AtSpaceXrpc.js';
import type { IncomingMessage } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';
import type { DefaultAtXrpcServer } from './AtXrpcServer.js';
import { CREATE_REPORT, type AtChatProxy } from './AtChatProxy.js';
import type { AtSessionContext, AtSessionService } from '../auth/AtSessionTypes.js';
import type { OAuthAccessTokenVerifier } from '../oauth/OAuthTokenVerifier.js';
import { OAUTH_IDENTITY_ROUTES, oauthScopesAllowRoute } from '../oauth/OAuthScopePolicy.js';
import { parseAuthorizationHeader } from '../oauth/oauthAuthorizationHeader.js';
import type { CapabilityGateResult } from '../../capabilities/gates.js';
import {
  AT_NOTIFICATION_GET_ROUTES,
  AT_NOTIFICATION_POST_ROUTES,
  type AtNotificationXrpc,
} from '../notifications/AtNotificationXrpc.js';
import type { AtViewerMutes } from '../blocks/AtViewerMutes.js';
import {
  AT_PRIVATE_STATE_GET_ROUTES,
  AT_PRIVATE_STATE_POST_ROUTES,
  type AtPrivateStateXrpc,
} from '../blocks/AtPrivateStateXrpc.js';
import {
  AT_PLC_IDENTITY_GET_ROUTES,
  AT_PLC_IDENTITY_POST_ROUTES,
  type AtPlcIdentityXrpc,
} from '../identity/AtPlcIdentityXrpc.js';
import {
  AT_ACCOUNT_SERVER_GET_ROUTES,
  AT_ACCOUNT_SERVER_POST_ROUTES,
  AT_ACCOUNT_SERVER_ROUTES,
  type AtAccountServerXrpc,
} from '../identity/AtAccountServerXrpc.js';

// ---------------------------------------------------------------------------
// Bridge options
// ---------------------------------------------------------------------------

export interface AtXrpcFastifyBridgeOptions {
  /**
   * The XRPC server that owns all route handling logic.
   */
  xrpcServer: DefaultAtXrpcServer;

  /**
   * Required for authenticated write routes.
   * When omitted, write endpoints return 501 (consistent with the XRPC
   * server's own behaviour when writeGateway is not configured).
   */
  sessionService?: AtSessionService;

  /**
   * Optional OAuth verifier for DPoP-bound access tokens.
   * When provided, write endpoints accept ATProto OAuth DPoP Bearer tokens.
   */
  oauthTokenVerifier?: OAuthAccessTokenVerifier;

  /**
   * Prefix for all XRPC routes.  Defaults to '/xrpc'.
   */
  prefix?: string;

  /**
   * Optional capability gate callback.
   * If provided, XRPC routes enforce feature availability per provider profile.
   */
  capabilityGate?: (capabilityId: string) => CapabilityGateResult;

  /**
   * Private per-account app.bsky.* state served here (preferences, mutes),
   * behind the same authentication as repo writes. Omitted: not registered.
   */
  privateState?: AtPrivateStateXrpc;

  /**
   * com.atproto.identity PLC methods (requestPlcOperationSignature,
   * signPlcOperation, submitPlcOperation, getRecommendedDidCredentials),
   * behind the same authentication; each method checks the session's access
   * itself. Omitted: not registered.
   */
  plcIdentity?: AtPlcIdentityXrpc;

  /**
   * The com.atproto.server methods with which an account leaves for another server (getServiceAuth, getSession,
   * checkAccountStatus, activateAccount, deactivateAccount), behind the same authentication; each checks the
   * session's access itself. Omitted: not registered.
   */
  accountServer?: AtAccountServerXrpc;

  /**
   * chat.bsky.* passed on to Bluesky's chat service (atproto-proxy), with an
   * inter-service token for the caller. Omitted: not registered.
   */
  chatProxy?: AtChatProxy;

  /**
   * app.bsky.* reads (timeline, threads, profiles, search, notifications) passed on to Bluesky's AppView with an
   * inter-service token, as a PDS does for the Bluesky app. The private state above keeps its own routes and is
   * never passed on. Omitted: not registered.
   */
  appViewProxy?: AtChatProxy;

  /**
   * com.atproto.moderation.createReport passed on to the labeler named in atproto-proxy (Bluesky's by default), with
   * an inter-service token for the reporter. Omitted: not registered.
   */
  reportProxy?: AtChatProxy;

  /**
   * The Bluesky app's notification list, unread count and updateSeen, from the account's own Pod (the same list as
   * every other app), with profiles and records filled in. Omitted: those go on to the AppView with the rest.
   */
  notifications?: AtNotificationXrpc;

  /**
   * The account's mutes (kept in its Pod) marked as viewer.muted on the profile views of AppView answers, so the
   * Bluesky app hides muted accounts as it does on Bluesky. Omitted: answers go back as they came.
   */
  viewerMutes?: AtViewerMutes;

  /**
   * com.atproto.space.* for our accounts' own repos in permissioned spaces, behind the same authentication as repo
   * writes. Omitted: not registered.
   */
  spaces?: AtSpaceXrpc;
}

// ---------------------------------------------------------------------------
// Authenticated XRPC POST routes
// ---------------------------------------------------------------------------

const AUTHENTICATED_POST_ROUTES = new Set([
  '/xrpc/com.atproto.repo.createRecord',
  '/xrpc/com.atproto.repo.applyWrites',
  '/xrpc/com.atproto.repo.putRecord',
  '/xrpc/com.atproto.repo.deleteRecord',
]);

// ---------------------------------------------------------------------------
// Bridge registration
// ---------------------------------------------------------------------------

/**
 * Register all XRPC routes on the given Fastify instance.
 * Call this AFTER `app.listen()` returns if you also need WebSocket support,
 * because `app.server` is only populated post-listen.
 */
export function registerAtXrpcRoutes(
  app: FastifyInstance,
  opts: AtXrpcFastifyBridgeOptions
): void {
  const { xrpcServer, sessionService, oauthTokenVerifier, capabilityGate } = opts;

  // The server hands every JSON body over as text, for ActivityPub signatures. Methods here want it parsed: passed on
  // as text, a body reaches Bluesky as a JSON string, which it refuses.
  app.addHook('preValidation', async (req, reply) => {
    if (typeof req.body !== 'string' || !req.url.startsWith('/xrpc/')) return;
    if (!/^application\/json\s*(?:;|$)/iu.test(req.headers['content-type'] ?? '')) return;
    if (!req.body.trim()) {
      req.body = undefined;
      return;
    }
    try {
      req.body = JSON.parse(req.body);
    } catch {
      return reply.status(400).send({ error: 'InvalidRequest', message: 'Body must be JSON' });
    }
  });

  /**
   * Resolves the caller's session from an OAuth (DPoP) or legacy bearer token.
   * Sends the error response itself and returns null when it cannot.
   */
  async function authenticate(
    req: FastifyRequest,
    reply: FastifyReply,
    method: 'GET' | 'POST'
  ): Promise<AtSessionContext | null> {
    const authHeader = (req.headers.authorization as string | undefined) ?? '';
    const dpopHeader = typeof req.headers['dpop'] === 'string' ? req.headers['dpop'] : undefined;
    const authorization = parseAuthorizationHeader(authHeader);
    if (!authorization) {
      reply.status(401).send({ error: 'AuthRequired', message: 'Authorization header with a DPoP or Bearer token is required' });
      return null;
    }
    const { token } = authorization;

    let sessionCtx: AtSessionContext | null = null;
    if (oauthTokenVerifier) {
      // The host the client called, which its DPoP proof names: ActivityPods passes /xrpc calls on with it in
      // X-Forwarded-Host (Fastify reads that where trustProxy allows it), and Host is this service's own.
      const host = req.host || 'localhost';
      const htu = `${req.protocol}://${host}${req.url.split('?')[0]}`;
      const oauthResult = await oauthTokenVerifier.verify(authHeader, dpopHeader, method, htu);
      if (oauthResult.errorCode === 'use_dpop_nonce') {
        if (oauthResult.nonce) reply.header('DPoP-Nonce', oauthResult.nonce);
        reply.header('WWW-Authenticate', 'DPoP error="use_dpop_nonce"');
        reply.status(401).send({ error: 'AuthRequired', message: 'DPoP nonce required' });
        return null;
      }
      // A verified OAuth token whose scope grants no PDS access must be
      // refused here, never retried as a password-session token.
      if (oauthResult.errorCode === 'insufficient_scope') {
        reply.header('WWW-Authenticate', 'DPoP error="insufficient_scope"');
        reply.status(403).send({
          error: 'InsufficientScope',
          message: 'Access token scope does not grant this PDS operation',
        });
        return null;
      }
      if (oauthResult.session) {
        // A token without transition:generic reaches only the methods its own grants name (repo writes also check
        // each record against them); a broader route is refused, never retried as a password-session token. The PLC
        // identity methods check identity:* themselves and answer ScopeMissingError, as the reference PDS does.
        const path = req.url.split('?', 1)[0] ?? '';
        const scopes = oauthResult.session.oauthScopes;
        if (scopes && !OAUTH_IDENTITY_ROUTES.has(path) && !AT_ACCOUNT_SERVER_ROUTES.has(path) && !oauthScopesAllowRoute(scopes, path, headerString(req.headers['content-type']), headerString(req.headers['atproto-proxy']))) {
          reply.header('WWW-Authenticate', 'DPoP error="insufficient_scope"');
          reply.status(403).send({
            error: 'InsufficientScope',
            message: 'Access token scope does not grant this PDS operation',
          });
          return null;
        }
        sessionCtx = oauthResult.session;
      }
    }

    // A token sent under the DPoP scheme is an OAuth one: never tried as a password session. The challenge tells an
    // OAuth client to refresh its token.
    if (!sessionCtx && authorization.dpop) {
      reply.header('WWW-Authenticate', 'DPoP error="invalid_token"');
      reply.status(401).send({ error: 'AuthRequired', message: 'Invalid or expired access token' });
      return null;
    }

    if (!sessionCtx && !sessionService) {
      reply.status(501).send({ error: 'MethodNotImplemented', message: 'No auth verifier configured' });
      return null;
    }
    if (!sessionCtx && sessionService) {
      sessionCtx = await sessionService.verifyAccessToken(token);
    }
    if (!sessionCtx) {
      reply.status(401).send({ error: 'AuthRequired', message: 'Invalid or expired access token' });
      return null;
    }
    return sessionCtx;
  }

  function repoCapabilityBlocked(reply: FastifyReply): boolean {
    if (!capabilityGate) return false;
    const gate = capabilityGate('at.xrpc.repo');
    if (gate.allowed) return false;
    reply.status(403).send({
      error: gate.reasonCode ?? 'feature_disabled',
      message: gate.message ?? 'AT XRPC repo capability is disabled',
      capabilityId: gate.capabilityId,
      retryable: gate.retryable ?? false,
    });
    return true;
  }

  // ---- Blob upload: the raw body is the blob ------------------------------

  app.register(async (scope) => {
    // uploadBlob takes any media type as an opaque body and gets it as a
    // stream: nothing is read before the caller is authenticated, and the
    // route writes it to disk under the upload limit.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    scope.post('/xrpc/com.atproto.repo.uploadBlob', async (req: FastifyRequest, reply: FastifyReply) => {
      if (repoCapabilityBlocked(reply)) return reply;
      const sessionCtx = await authenticate(req, reply, 'POST');
      if (!sessionCtx) return reply;
      const declaredLength = headerString(req.headers['content-length']);
      const result = await xrpcServer.handleUploadBlob(
        req.body instanceof Readable ? req.body : undefined,
        headerString(req.headers['content-type']),
        sessionCtx,
        declaredLength === undefined ? undefined : Number(declaredLength)
      );
      return reply.status(result.status).headers(result.headers).send(result.body);
    });
  });

  // ---- Authenticated GET: listMissingBlobs --------------------------------

  app.get('/xrpc/com.atproto.repo.listMissingBlobs', async (req: FastifyRequest, reply: FastifyReply) => {
    if (repoCapabilityBlocked(reply)) return reply;
    const sessionCtx = await authenticate(req, reply, 'GET');
    if (!sessionCtx) return reply;
    const query = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>).filter(([, value]) => typeof value === 'string')
    ) as Record<string, unknown>;
    const result = await xrpcServer.handleAuthenticatedRequest('GET', '/xrpc/com.atproto.repo.listMissingBlobs', query, sessionCtx);
    return reply.status(result.status).headers(result.headers).send(result.body);
  });

  // ---- chat.bsky.*: passed on to the chat service -------------------------

  if (opts.chatProxy) {
    const chatProxy = opts.chatProxy;
    app.route({
      method: ['GET', 'POST'],
      url: '/xrpc/chat.bsky.*',
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        const method = req.method === 'POST' ? 'POST' : 'GET';
        const sessionCtx = await authenticate(req, reply, method);
        if (!sessionCtx) return reply;
        const queryIndex = req.url.indexOf('?');
        const result = await chatProxy.handle({
          method,
          nsid: `chat.bsky.${(req.params as Record<string, string>)['*'] ?? ''}`,
          rawQuery: queryIndex === -1 ? '' : req.url.slice(queryIndex + 1),
          body: method === 'POST' ? req.body : undefined,
          headers: req.headers,
          session: sessionCtx,
        });
        return reply.status(result.status).headers(result.headers).send(result.body);
      },
    });
  }

  // ---- Reports: passed on to a labeler -------------------------------------

  if (opts.reportProxy) {
    const reportProxy = opts.reportProxy;
    app.post(`/xrpc/${CREATE_REPORT}`, async (req: FastifyRequest, reply: FastifyReply) => {
      const sessionCtx = await authenticate(req, reply, 'POST');
      if (!sessionCtx) return reply;
      const result = await reportProxy.handle({
        method: 'POST',
        nsid: CREATE_REPORT,
        rawQuery: '',
        body: req.body,
        headers: req.headers,
        session: sessionCtx,
      });
      return reply.status(result.status).headers(result.headers).send(result.body);
    });
  }

  // ---- app.bsky.notification.*: the Pod's own list ---------------------------

  if (opts.notifications) {
    const notifications = opts.notifications;
    for (const route of AT_NOTIFICATION_GET_ROUTES) {
      app.get(route, async (req: FastifyRequest, reply: FastifyReply) => {
        const sessionCtx = await authenticate(req, reply, 'GET');
        if (!sessionCtx) return reply;
        const queryIndex = req.url.indexOf('?');
        const result = await notifications.handle(
          route,
          (req.query ?? {}) as Record<string, unknown>,
          sessionCtx,
          req.headers,
          queryIndex === -1 ? '' : req.url.slice(queryIndex + 1),
        );
        return reply.status(result.status).headers(result.headers).send(result.body);
      });
    }
    for (const route of AT_NOTIFICATION_POST_ROUTES) {
      app.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
        const sessionCtx = await authenticate(req, reply, 'POST');
        if (!sessionCtx) return reply;
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
        const result = await notifications.handle(route, body, sessionCtx, req.headers);
        return reply.status(result.status).headers(result.headers).send(result.body);
      });
    }
  }

  // ---- app.bsky.*: passed on to the AppView -------------------------------

  if (opts.appViewProxy) {
    const appViewProxy = opts.appViewProxy;
    // Served here, never passed on, even where the private-state routes are off.
    const keptHere = new Set<string>([...AT_PRIVATE_STATE_GET_ROUTES, ...AT_PRIVATE_STATE_POST_ROUTES]);
    app.route({
      method: ['GET', 'POST'],
      url: '/xrpc/app.bsky.*',
      handler: async (req: FastifyRequest, reply: FastifyReply) => {
        const nsid = `app.bsky.${(req.params as Record<string, string>)['*'] ?? ''}`;
        if (keptHere.has(`/xrpc/${nsid}`)) {
          return reply.status(501).send({ error: 'MethodNotImplemented', message: 'Not served by this server' });
        }
        const method = req.method === 'POST' ? 'POST' : 'GET';
        const sessionCtx = await authenticate(req, reply, method);
        if (!sessionCtx) return reply;
        const queryIndex = req.url.indexOf('?');
        const result = await appViewProxy.handle({
          method,
          nsid,
          rawQuery: queryIndex === -1 ? '' : req.url.slice(queryIndex + 1),
          body: method === 'POST' ? req.body : undefined,
          headers: req.headers,
          session: sessionCtx,
        });
        if (opts.viewerMutes && result.status === 200 && Buffer.isBuffer(result.body)) {
          const marked = await opts.viewerMutes.markBody(
            sessionCtx.canonicalAccountId,
            result.body,
            result.headers['content-type'],
            nsid,
          );
          if (marked) return reply.status(200).headers(result.headers).send(marked);
        }
        return reply.status(result.status).headers(result.headers).send(result.body);
      },
    });
  }

  // ---- Permissioned spaces: the account's own repos ----------------------

  if (opts.spaces) {
    const spaces = opts.spaces;
    for (const route of AT_SPACE_GET_ROUTES) {
      app.get(route, async (req: FastifyRequest, reply: FastifyReply) => {
        if (repoCapabilityBlocked(reply)) return reply;
        const query = Object.fromEntries(
          Object.entries((req.query ?? {}) as Record<string, unknown>).filter(([, value]) => typeof value === 'string')
        ) as Record<string, unknown>;
        // Another member's read, under a space credential from the authority, takes no session.
        if (AtSpaceXrpc.isCredentialRequest(req.headers)) {
          const result = await spaces.handleCredentialRead(route, query, req.headers);
          return reply.status(result.status).headers(result.headers).send(result.body);
        }
        const sessionCtx = await authenticate(req, reply, 'GET');
        if (!sessionCtx) return reply;
        const result = await spaces.handle(route, query, sessionCtx, req.headers);
        return reply.status(result.status).headers(result.headers).send(result.body);
      });
    }
    for (const route of AT_SPACE_POST_ROUTES) {
      app.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
        if (repoCapabilityBlocked(reply)) return reply;
        const sessionCtx = await authenticate(req, reply, 'POST');
        if (!sessionCtx) return reply;
        let body: unknown = req.body;
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body);
          } catch {
            return reply.status(400).send({ error: 'InvalidRequest', message: 'Body must be JSON' });
          }
        }
        const input = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
        const result = await spaces.handle(route, input, sessionCtx, req.headers);
        return reply.status(result.status).headers(result.headers).send(result.body);
      });
    }
    // Importing a space's settings or a space repo: the body is a STAR archive, parsed as a Buffer in its own scope.
    app.register(async (scope) => {
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: AT_SPACE_IMPORT_MAX_BYTES }, (_req, body, done) =>
        done(null, body),
      );
      for (const route of AT_SPACE_IMPORT_ROUTES) {
        scope.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
          if (repoCapabilityBlocked(reply)) return reply;
          const sessionCtx = await authenticate(req, reply, 'POST');
          if (!sessionCtx) return reply;
          const result = await spaces.handleImport(
            route,
            Buffer.isBuffer(req.body) ? req.body : undefined,
            typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
            sessionCtx,
          );
          return reply.status(result.status).headers(result.headers).send(result.body);
        });
      }
    });
    for (const route of AT_SPACE_SERVICE_ROUTES) {
      app.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
        if (repoCapabilityBlocked(reply)) return reply;
        let body: unknown = req.body;
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body);
          } catch {
            return reply.status(400).send({ error: 'InvalidRequest', message: 'Body must be JSON' });
          }
        }
        const input = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
        const result = await spaces.handleService(route, input, req.headers);
        return reply.status(result.status).headers(result.headers).send(result.body);
      });
    }
  }

  // ---- Private per-account state: preferences and mutes -------------------

  if (opts.privateState) {
    const privateState = opts.privateState;
    for (const route of AT_PRIVATE_STATE_GET_ROUTES) {
      app.get(route, async (req: FastifyRequest, reply: FastifyReply) => {
        const sessionCtx = await authenticate(req, reply, 'GET');
        if (!sessionCtx) return reply;
        const query = Object.fromEntries(
          Object.entries((req.query ?? {}) as Record<string, unknown>).filter(([, value]) => typeof value === 'string')
        ) as Record<string, unknown>;
        const result = await privateState.handle(route, query, sessionCtx);
        return reply.status(result.status).headers(privateState.headers).send(result.body);
      });
    }
    for (const route of AT_PRIVATE_STATE_POST_ROUTES) {
      app.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
        const sessionCtx = await authenticate(req, reply, 'POST');
        if (!sessionCtx) return reply;
        let body: unknown = req.body;
        if (typeof body === 'string') {
          try {
            body = JSON.parse(body);
          } catch {
            return reply.status(400).send({ error: 'InvalidRequest', message: 'Body must be JSON' });
          }
        }
        const input = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
        const result = await privateState.handle(route, input, sessionCtx);
        // A new mute or unmute shows in the next AppView answer.
        if (route.includes('.graph.') && result.status < 300) opts.viewerMutes?.forget(sessionCtx.canonicalAccountId);
        return reply.status(result.status).headers(privateState.headers).send(result.body);
      });
    }
  }

  // ---- com.atproto.identity PLC methods ----------------------------------

  if (opts.plcIdentity) {
    const plcIdentity = opts.plcIdentity;
    app.register(async (scope) => {
      // requestPlcOperationSignature has no input: some clients still send a
      // JSON content type with an empty body, which is no input here.
      scope.removeContentTypeParser('application/json');
      scope.addContentTypeParser(
        'application/json',
        { parseAs: 'string', bodyLimit: 64 * 1024 },
        (_req, body, done) => {
          const text = typeof body === 'string' ? body : body.toString('utf8');
          if (!text.trim()) return done(null, undefined);
          try {
            done(null, JSON.parse(text));
          } catch {
            const error = Object.assign(new Error('Body must be JSON'), { statusCode: 400 });
            done(error, undefined);
          }
        }
      );
      for (const route of AT_PLC_IDENTITY_POST_ROUTES) {
        scope.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
          const sessionCtx = await authenticate(req, reply, 'POST');
          if (!sessionCtx) return reply;
          const result = await plcIdentity.handle(route, req.body, sessionCtx);
          reply.status(result.status).headers(plcIdentity.headers);
          return result.body === undefined ? reply.send() : reply.send(result.body);
        });
      }
      for (const route of AT_PLC_IDENTITY_GET_ROUTES) {
        scope.get(route, async (req: FastifyRequest, reply: FastifyReply) => {
          const sessionCtx = await authenticate(req, reply, 'GET');
          if (!sessionCtx) return reply;
          const result = await plcIdentity.handle(route, undefined, sessionCtx);
          reply.status(result.status).headers(plcIdentity.headers);
          return result.body === undefined ? reply.send() : reply.send(result.body);
        });
      }
    });
  }

  // ---- com.atproto.server methods of a move away -------------------------

  if (opts.accountServer) {
    const accountServer = opts.accountServer;
    const answer = async (route: string, method: 'GET' | 'POST', req: FastifyRequest, reply: FastifyReply) => {
      const sessionCtx = await authenticate(req, reply, method);
      if (!sessionCtx) return reply;
      const input = method === 'GET' ? req.query : req.body;
      const result = await accountServer.handle(
        route,
        input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {},
        sessionCtx
      );
      reply.status(result.status).headers(accountServer.headers);
      return result.body === undefined ? reply.send() : reply.send(result.body);
    };
    for (const route of AT_ACCOUNT_SERVER_GET_ROUTES) app.get(route, (req, reply) => answer(route, 'GET', req, reply));
    app.register(async (scope) => {
      // activateAccount has no input: some clients still name a JSON type with an empty body.
      scope.removeContentTypeParser('application/json');
      scope.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 4 * 1024 }, (_req, body, done) =>
        done(null, typeof body === 'string' ? body : body.toString('utf8'))
      );
      for (const route of AT_ACCOUNT_SERVER_POST_ROUTES) {
        scope.post(route, (req, reply) => answer(route, 'POST', req, reply));
      }
    });
  }

  // ---- Unauthenticated GET routes ----------------------------------------

 const getRoutes: string[] = [
    '/xrpc/com.atproto.sync.getRepo',
    '/xrpc/com.atproto.sync.getLatestCommit',
    '/xrpc/com.atproto.sync.listRepos',
    '/xrpc/com.atproto.sync.getRepoStatus',
    '/xrpc/com.atproto.sync.getRecord',
    // Public immutable blob reads used by profile/avatar and media projection.
    '/xrpc/com.atproto.sync.getBlob',
    '/xrpc/com.atproto.sync.listBlobs',
    '/xrpc/com.atproto.repo.getRecord',
    '/xrpc/com.atproto.repo.listRecords',
    '/xrpc/com.atproto.identity.resolveHandle',
    '/xrpc/com.atproto.server.describeServer',
    '/xrpc/com.atproto.repo.describeRepo',
  ];

  // getBlob's HEAD is its own route: Fastify's automatic HEAD would replace the blob's Content-Length with the
  // (empty) body's. It is answered from the blob's metadata, without reading the bytes or redirecting.
  const GET_BLOB = '/xrpc/com.atproto.sync.getBlob';
  // These reads need no sign-in. One that comes with a password session is told apart as its account's own.
  const viewerOf = async (req: FastifyRequest): Promise<string | undefined> => {
    const authorization = parseAuthorizationHeader(req.headers.authorization ?? '');
    if (!authorization || authorization.dpop || !sessionService) return undefined;
    return (await sessionService.verifyAccessToken(authorization.token).catch(() => null))?.did;
  };
  for (const route of getRoutes) {
    app.get(route, route === GET_BLOB ? { exposeHeadRoute: false } : {}, async (req: FastifyRequest, reply: FastifyReply) => {
      const query = Object.fromEntries(
        Object.entries(req.query as Record<string, unknown>).map(([k, v]) => [
          k,
          typeof v === 'string' ? v : undefined,
        ])
      );

      const result = await xrpcServer.handleRequest(
        'GET',
        req.url.split('?')[0] ?? req.url,
        query,
        req.ip,
        { viewerDid: await viewerOf(req) }
      );

      return reply
        .status(result.status)
        .headers(result.headers)
        .send(result.body);
    });
  }

  app.head(GET_BLOB, async (req: FastifyRequest, reply: FastifyReply) => {
    const query = Object.fromEntries(
      Object.entries(req.query as Record<string, unknown>).map(([k, v]) => [k, typeof v === 'string' ? v : undefined])
    );
    const result = await xrpcServer.handleRequest('GET', GET_BLOB, query, req.ip, { head: true });
    reply.status(result.status).headers(result.headers);
    // Errors keep their JSON body; a found blob's HEAD keeps the blob's own Content-Length.
    return result.status >= 400 ? reply.send(result.body) : reply.send();
  });

  // ---- Session creation (unauthenticated POST) ----------------------------

  app.post(
    '/xrpc/com.atproto.server.createSession',
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (capabilityGate) {
        const gate = capabilityGate('at.xrpc.server');
        if (!gate.allowed) {
          return reply.status(403).send({
            error: gate.reasonCode ?? 'feature_disabled',
            message: gate.message ?? 'AT XRPC server capability is disabled',
            capabilityId: gate.capabilityId,
            retryable: gate.retryable ?? false,
          });
        }
      }

      const body = typeof req.body === 'string'
        ? JSON.parse(req.body)
        : (req.body as Record<string, unknown> | undefined);

      const result = await xrpcServer.handleCreateSession(body);

      return reply
        .status(result.status)
        .headers(result.headers)
        .send(result.body);
    }
  );

  app.post(
    '/xrpc/com.atproto.server.refreshSession',
    async (req: FastifyRequest, reply: FastifyReply) => {
      if (capabilityGate) {
        const gate = capabilityGate('at.xrpc.server');
        if (!gate.allowed) {
          return reply.status(403).send({
            error: gate.reasonCode ?? 'feature_disabled',
            message: gate.message ?? 'AT XRPC server capability is disabled',
            capabilityId: gate.capabilityId,
            retryable: gate.retryable ?? false,
          });
        }
      }

      const result = await xrpcServer.handleRefreshSession(
        (req.headers.authorization as string | undefined) ?? undefined
      );

      return reply
        .status(result.status)
        .headers(result.headers)
        .send(result.body);
    }
  );

  // ---- Authenticated write routes ----------------------------------------

  for (const route of AUTHENTICATED_POST_ROUTES) {
    app.post(route, async (req: FastifyRequest, reply: FastifyReply) => {
      if (capabilityGate) {
        const gate = capabilityGate('at.xrpc.repo');
        if (!gate.allowed) {
          return reply.status(403).send({
            error: gate.reasonCode ?? 'feature_disabled',
            message: gate.message ?? 'AT XRPC repo capability is disabled',
            capabilityId: gate.capabilityId,
            retryable: gate.retryable ?? false,
          });
        }
      }

      const sessionCtx = await authenticate(req, reply, 'POST');
      if (!sessionCtx) return reply;

      const body = typeof req.body === 'string'
        ? JSON.parse(req.body)
        : (req.body as Record<string, unknown> | undefined);

      const result = await xrpcServer.handleAuthenticatedRequest(
        'POST',
        req.url.split('?')[0] ?? req.url,
        body,
        sessionCtx
      );

      return reply
        .status(result.status)
        .headers(result.headers)
        .send(result.body);
    });
  }
}

// ---------------------------------------------------------------------------
// WebSocket: subscribeRepos
// ---------------------------------------------------------------------------

/**
 * Attach a WebSocket server for com.atproto.sync.subscribeRepos to the
 * Node.js HTTP server underlying Fastify.
 *
 * Must be called AFTER `await app.listen(...)` because `app.server` is
 * populated only at that point.
 *
 * The subscribeRepos path is `/xrpc/com.atproto.sync.subscribeRepos`.
 * The optional `cursor` query parameter is extracted and forwarded.
 *
 * Limits: `maxConnections` sockets in all (default 5000) and `maxConnectionsPerIp` per client address (default 20;
 * answered 429). The client address follows `trustProxy`, with Fastify's meaning: `true` trusts every
 * X-Forwarded-For hop (the left-most address is the client), a number trusts that many hops counted from this
 * server, `false` uses the socket's peer. The Pod backend forwards subscribeRepos with X-Forwarded-For.
 */
export function attachSubscribeReposWebSocket(
  app: FastifyInstance,
  xrpcServer: DefaultAtXrpcServer,
  options?: {
    capabilityGate?: (capabilityId: string) => CapabilityGateResult;
    maxConnections?: number;
    maxConnectionsPerIp?: number;
    trustProxy?: boolean | number;
    idleTimeoutMs?: number;
    heartbeatIntervalMs?: number;
  }
): void {
  const SUBSCRIBE_REPOS_PATH = '/xrpc/com.atproto.sync.subscribeRepos';
  const maxConnections = options?.maxConnections ?? 5000;
  const maxConnectionsPerIp = Math.max(1, options?.maxConnectionsPerIp ?? DEFAULT_FIREHOSE_MAX_CONNECTIONS_PER_IP);
  const trustProxy = options?.trustProxy ?? true;
  const connectionsByIp = new Map<string, number>();
  const idleTimeoutMs = options?.idleTimeoutMs ?? 120000;
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 30000;

  const wss = new WebSocketServer({ noServer: true });
  const activeSockets = new Set<WebSocket>();
  const lastActivity = new WeakMap<WebSocket, number>();

  const markActivity = (ws: WebSocket) => {
    lastActivity.set(ws, Date.now());
  };

  const heartbeatTimer = setInterval(() => {
    const now = Date.now();

    for (const ws of activeSockets) {
      const lastSeen = lastActivity.get(ws) ?? now;
      if (now - lastSeen > idleTimeoutMs) {
        ws.terminate();
        continue;
      }

      if (ws.readyState === ws.OPEN) {
        ws.ping();
      }
    }
  }, heartbeatIntervalMs);

  heartbeatTimer.unref();

  app.server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    if (url.pathname !== SUBSCRIBE_REPOS_PATH) return;

    if (activeSockets.size >= maxConnections) {
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' +
        JSON.stringify({ error: 'service_unavailable', message: 'subscribeRepos capacity reached' })
      );
      socket.destroy();
      return;
    }

    const clientIp = firehoseClientIp(req, trustProxy);
    if ((connectionsByIp.get(clientIp) ?? 0) >= maxConnectionsPerIp) {
      socket.write(
        'HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' +
        JSON.stringify({ error: 'RateLimitExceeded', message: 'Too many subscribeRepos connections from this address' })
      );
      socket.destroy();
      return;
    }
    // Counted from here (the handshake may take a moment), released once when the socket ends or the upgrade fails.
    connectionsByIp.set(clientIp, (connectionsByIp.get(clientIp) ?? 0) + 1);
    let counted = true;
    const releaseIp = () => {
      if (!counted) return;
      counted = false;
      const left = (connectionsByIp.get(clientIp) ?? 1) - 1;
      if (left <= 0) connectionsByIp.delete(clientIp);
      else connectionsByIp.set(clientIp, left);
    };
    socket.once('close', releaseIp);

    // Capability gate: deny the upgrade before the WebSocket handshake
    if (options?.capabilityGate) {
      const gate = options.capabilityGate('at.xrpc.server');
      if (!gate.allowed) {
        socket.write(
          'HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' +
          JSON.stringify({ error: gate.reasonCode ?? 'feature_disabled', capabilityId: 'at.xrpc.server', retryable: gate.retryable ?? false })
        );
        releaseIp();
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      activeSockets.add(ws);
      markActivity(ws);

      const connectionId = `ws-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const rawCursor = url.searchParams.get('cursor') ?? undefined;

      ws.on('message', () => markActivity(ws));
      ws.on('pong', () => markActivity(ws));

      xrpcServer
        .handleWebSocketConnection(
          connectionId,
          rawCursor,
          // Resolves once ws has handed the message to the socket: the subscription manager uses that as the
          // backpressure signal while it backfills, and bufferedAmount to spot a live consumer that falls behind.
          (data) =>
            new Promise<void>((resolve, reject) => {
              if (ws.readyState !== ws.OPEN) {
                resolve();
                return;
              }
              ws.send(data, { binary: true }, (error?: Error) => (error ? reject(error) : resolve()));
            }),
          async (code, reason) => {
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
              ws.close(code ?? 1000, reason);
            }
          },
          () => ws.bufferedAmount
        )
        .catch((err: unknown) => {
          console.error('[subscribeRepos] Connection handler error:', err);
          ws.close(1011, 'Internal server error');
        });

      ws.on('close', () => {
        activeSockets.delete(ws);
        releaseIp();
        xrpcServer.handleWebSocketDisconnection(connectionId).catch((err: unknown) => {
          console.error('[subscribeRepos] Disconnection handler error:', err);
        });
      });

      ws.on('error', () => {
        activeSockets.delete(ws);
      });
    });
  });
}

export const DEFAULT_FIREHOSE_MAX_CONNECTIONS_PER_IP = 20;

/** The client address of an upgrade request, with Fastify's `trustProxy` meaning (see attachSubscribeReposWebSocket). */
export function firehoseClientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy: boolean | number): string {
  const peer = normalizeIp(req.socket?.remoteAddress ?? '') || 'unknown';
  if (trustProxy === false || trustProxy === 0) return peer;
  const header = req.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(header) ? header.join(',') : header ?? '')
    .split(',')
    .map(normalizeIp)
    .filter((entry) => entry !== '');
  // Nearest last: [client, proxy 1, ..., proxy n, peer].
  const chain = [...forwarded, peer];
  if (trustProxy === true) return chain[0]!;
  const hops = Math.max(0, Math.trunc(trustProxy));
  return chain[Math.max(0, chain.length - 1 - hops)]!;
}

function normalizeIp(value: string): string {
  let ip = value.trim().toLowerCase().slice(0, 100);
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  if (ip.startsWith('::ffff:') && ip.includes('.')) ip = ip.slice('::ffff:'.length);
  return ip;
}

function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
