import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { metrics } from "../metrics/index.js";
import { isPrivateStaticTopic, LOCAL_FEED_TOPIC, GLOBAL_FEED_TOPIC } from "./topics.js";
import { parseCookieHeader, serializeCookie } from "./cookies.js";
import type { Fep3ab2ActivityPodsClient } from "./Fep3ab2ActivityPodsClient.js";
import { FepAuthorityClientError } from "./Fep3ab2ActivityPodsClient.js";
import type { Fep3ab2EventHub } from "./Fep3ab2EventHub.js";
import {
  Fep3ab2ReplayStore,
  FepReplayGapError,
  parseReplayEventId,
} from "./Fep3ab2ReplayStore.js";
import {
  Fep3ab2SessionStore,
  FepSessionStoreError,
} from "./Fep3ab2SessionStore.js";
import {
  FepSubscriptionMutationSchema,
  FepSubscriptionTopicSchema,
  type FepControlSessionResponse,
  type FepSseEventName,
} from "./contracts.js";

export interface Fep3ab2RouteOptions {
  authorityClient: Fep3ab2ActivityPodsClient;
  sessionStore: Fep3ab2SessionStore;
  eventHub: Fep3ab2EventHub;
  replayStore: Fep3ab2ReplayStore;
  publicBaseUrl?: string;
  cookieName?: string;
  cookiePath?: string;
  cookieSameSite?: "Lax" | "Strict" | "None";
  cookieSecure?: boolean;
  cookieDomain?: string;
  allowedOrigins?: string[];
  maxStreamBufferBytes?: number;
  /** False when no public events come in, so only private topics can be subscribed to. Default true. */
  publicTopics?: boolean;
}

export function registerFep3ab2Routes(app: FastifyInstance, options: Fep3ab2RouteOptions): void {
  const cookieName = options.cookieName ?? "ap_stream_ticket";
  const cookiePath = options.cookiePath ?? "/streaming";
  const cookieSameSite = options.cookieSameSite ?? "Lax";
  const cookieSecure = options.cookieSecure ?? process.env["NODE_ENV"] === "production";
  const allowedOrigins = new Set((options.allowedOrigins ?? []).filter(Boolean));
  const maxStreamBufferBytes = Math.max(
    65_536,
    Math.min(options.maxStreamBufferBytes ?? 1_048_576, 16_777_216),
  );

  registerOptionsRoute(app, "/streaming/control", allowedOrigins);
  registerOptionsRoute(app, "/streaming/control/subscriptions", allowedOrigins);
  registerOptionsRoute(app, "/streaming/stream", allowedOrigins);

  app.post("/streaming/control", async (request, reply) => {
    const origin = prepareJsonReply(request, reply, allowedOrigins);
    if (origin === false) {
      return;
    }

    const principal = await resolvePrincipal(request, reply, options.authorityClient, options.publicBaseUrl);
    if (!principal) {
      return;
    }

    try {
      const session = await options.sessionStore.createSession({
        principal,
        origin: request.headers.origin,
        userAgent: request.headers["user-agent"],
      });

      const response: FepControlSessionResponse = {
        subscriptions_url: buildAbsoluteUrl(request, options.publicBaseUrl, "/streaming/control/subscriptions"),
        stream_url: buildAbsoluteUrl(request, options.publicBaseUrl, "/streaming/stream"),
        expires_at: session.expiresAt,
        wildcard_support: options.publicTopics !== false,
      };

      reply.header("Set-Cookie", serializeCookie({
        name: cookieName,
        value: session.ticket,
        path: cookiePath,
        httpOnly: true,
        secure: cookieSecure,
        sameSite: cookieSameSite,
        maxAge: options.sessionStore.ttlSeconds,
        domain: options.cookieDomain,
      }));
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "control_create", outcome: "success" });
      metrics.fepStreamingSessionsTotal.inc({ action: "created" });
      reply.code(201).send(response);
    } catch (error) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "control_create", outcome: "error" });
      handleSessionStoreError(reply, error);
    }
  });

  app.delete("/streaming/control", async (request, reply) => {
    const origin = prepareJsonReply(request, reply, allowedOrigins);
    if (origin === false) {
      return;
    }

    const principal = await resolvePrincipal(request, reply, options.authorityClient, options.publicBaseUrl);
    if (!principal) {
      return;
    }

    const ticket = readTicketCookie(request.headers.cookie, cookieName);
    if (ticket) {
      try {
        await options.sessionStore.revokeByTicket(ticket, principal);
        metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "control_delete", outcome: "success" });
        metrics.fepStreamingSessionsTotal.inc({ action: "revoked" });
      } catch (error) {
        metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "control_delete", outcome: "error" });
        handleSessionStoreError(reply, error);
        return;
      }
    }

    reply.header("Set-Cookie", serializeCookie({
      name: cookieName,
      value: "",
      path: cookiePath,
      httpOnly: true,
      secure: cookieSecure,
      sameSite: cookieSameSite,
      maxAge: 0,
      domain: options.cookieDomain,
    }));
    reply.code(204).send();
  });

  app.get("/streaming/control/subscriptions", async (request, reply) => {
    const origin = prepareJsonReply(request, reply, allowedOrigins);
    if (origin === false) {
      return;
    }

    const principal = await resolvePrincipal(request, reply, options.authorityClient, options.publicBaseUrl);
    if (!principal) {
      return;
    }

    const session = await loadControlSession(request, reply, options.sessionStore, principal, cookieName);
    if (!session) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_list", outcome: "unauthorized" });
      return;
    }

    metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_list", outcome: "success" });
    reply.send({ topics: session.topics });
  });

  app.post("/streaming/control/subscriptions", async (request, reply) => {
    const origin = prepareJsonReply(request, reply, allowedOrigins);
    if (origin === false) {
      return;
    }

    const principal = await resolvePrincipal(request, reply, options.authorityClient, options.publicBaseUrl);
    if (!principal) {
      return;
    }

    const session = await loadControlSession(request, reply, options.sessionStore, principal, cookieName);
    if (!session) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_add", outcome: "unauthorized" });
      return;
    }

    const parsed = FepSubscriptionMutationSchema.safeParse(request.body);
    if (!parsed.success) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_add", outcome: "invalid_request" });
      reply.code(400).send({
        error: "invalid_request",
        message: "topics must contain supported exact topics or bounded wildcard patterns",
      });
      return;
    }

    // A subscription that could never hear anything is refused, not accepted in silence.
    if (options.publicTopics === false) {
      const unavailable = parsed.data.topics.filter((topic) => !isPrivateStaticTopic(topic));
      if (unavailable.length > 0) {
        metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_add", outcome: "unavailable" });
        reply.code(422).send({
          error: "topic_unavailable",
          message: "Public feed topics are not streamed by this provider",
          unavailableTopics: unavailable,
        });
        return;
      }
    }

    try {
      const authorization = await options.authorityClient.authorizeTopics(principal, parsed.data.topics);
      if (!isExactTopicGrant(parsed.data.topics, authorization)) {
        metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_add", outcome: "forbidden" });
        reply.code(403).send({
          error: "topic_forbidden",
          deniedTopics: authorization.deniedTopics,
        });
        return;
      }

      const topics = await options.sessionStore.addTopics(session.sessionId, authorization.allowedTopics);
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_add", outcome: "success" });
      reply.send({ topics });
    } catch (error) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_add", outcome: "error" });
      if (error instanceof FepSessionStoreError) {
        handleSessionStoreError(reply, error);
      } else {
        handleAuthorityError(reply, error);
      }
    }
  });

  app.delete("/streaming/control/subscriptions", async (request, reply) => {
    const origin = prepareJsonReply(request, reply, allowedOrigins);
    if (origin === false) {
      return;
    }

    const principal = await resolvePrincipal(request, reply, options.authorityClient, options.publicBaseUrl);
    if (!principal) {
      return;
    }

    const session = await loadControlSession(request, reply, options.sessionStore, principal, cookieName);
    if (!session) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_delete", outcome: "unauthorized" });
      return;
    }

    const query = request.query as { topic?: string } | undefined;
    const parsedTopic = FepSubscriptionTopicSchema.safeParse(query?.topic);
    if (!parsedTopic.success) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_delete", outcome: "invalid_request" });
      reply.code(400).send({ error: "invalid_request", message: "topic query parameter is required" });
      return;
    }

    try {
      await options.sessionStore.removeTopic(session.sessionId, parsedTopic.data);
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_delete", outcome: "success" });
      reply.code(204).send();
    } catch (error) {
      metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "subscriptions_delete", outcome: "error" });
      handleSessionStoreError(reply, error);
    }
  });

  app.get("/streaming/stream", async (request, reply) => {
    const origin = enforceOriginPolicy(request, reply, allowedOrigins);
    if (origin === false) {
      return;
    }

    applyNoStoreHeaders(reply);
    if (typeof origin === "string") {
      applyCorsHeaders(reply, origin);
    } else if (allowedOrigins.size > 0) {
      reply.header("Vary", "Origin");
    }

    if (!acceptsEventStream(request)) {
      metrics.fepStreamingConnectionsTotal.inc({ outcome: "not_acceptable" });
      reply.code(406).send({ error: "not_acceptable", message: "Accept: text/event-stream is required" });
      return;
    }

    const ticket = readTicketCookie(request.headers.cookie, cookieName);
    if (!ticket) {
      metrics.fepStreamingConnectionsTotal.inc({ outcome: "invalid_ticket" });
      reply.code(401).send({ error: "invalid_ticket", message: "Streaming ticket cookie is required" });
      return;
    }

    const principal = await resolvePrincipal(request, reply, options.authorityClient, options.publicBaseUrl);
    if (!principal) {
      metrics.fepStreamingConnectionsTotal.inc({ outcome: "login_required" });
      return;
    }

    let session;
    try {
      session = await options.sessionStore.consumeStreamTicket(ticket, {
        principal,
        origin: request.headers.origin,
        userAgent: request.headers["user-agent"],
      });
    } catch (error) {
      metrics.fepStreamingConnectionsTotal.inc({
        outcome: error instanceof FepSessionStoreError ? error.code : "internal_error",
      });
      handleSessionStoreError(reply, error);
      return;
    }

    // Re-check previously granted topics at connection time; a ticket is
    // not a durable authorization grant. Bound requests to the existing
    // subscription mutation batch size and require exact set equality.
    try {
      for (let offset = 0; offset < session.topics.length; offset += 32) {
        const requested = session.topics.slice(offset, offset + 32);
        const authorization = await options.authorityClient.authorizeTopics(principal, requested);
        if (!isExactTopicGrant(requested, authorization)) {
          reply.code(403).send({ error: "topic_forbidden" });
          return;
        }
      }
      const current = await options.sessionStore.loadControlSession(ticket, principal);
      if (current.sessionId !== session.sessionId ||
          !sameTopics(current.topics, session.topics)) {
        reply.code(409).send({ error: "subscriptions_changed" });
        return;
      }
      session = current;
    } catch (error) {
      if (error instanceof FepSessionStoreError) handleSessionStoreError(reply, error);
      else handleAuthorityError(reply, error);
      return;
    }

    const lastEventId = getLastEventId(request);
    const shouldReplay = parseReplayEventId(lastEventId) !== null;

    reply.raw.writeHead(200, buildStreamHeaders(origin, allowedOrigins));
    writeRawSseLine(reply, "retry: 3000\n");
    writeRawSseLine(reply, ": stream connected\n\n");

    const send = (event: FepSseEventName, data: string, id?: string): boolean => {
      if (
        reply.raw.destroyed ||
        reply.raw.writableEnded ||
        reply.raw.writableAborted ||
        reply.raw.writableLength > maxStreamBufferBytes
      ) {
        return false;
      }

      try {
        if (id !== undefined) {
          reply.raw.write(`id: ${id}\n`);
        }
        reply.raw.write(`event: ${event}\n`);
        reply.raw.write(`data: ${data}\n\n`);
        return !reply.raw.destroyed && !reply.raw.writableEnded && reply.raw.writableLength <= maxStreamBufferBytes;
      } catch {
        return false;
      }
    };

    const close = (): void => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    metrics.fepStreamingConnectionsTotal.inc({ outcome: "accepted" });
    const cleanup = options.eventHub.registerConnection({
      sessionId: session.sessionId,
      principal: session.principal,
      topics: session.topics,
      expiresAt: session.expiresAt,
      paused: shouldReplay,
      send,
      close,
    });

    const closePromise = new Promise<void>((resolve) => {
      const resolveOnce = (): void => resolve();
      request.raw.on("close", resolveOnce);
      request.raw.on("error", resolveOnce);
    });

    const onClose = (): void => {
      cleanup();
    };

    request.raw.on("close", onClose);
    request.raw.on("error", onClose);

    const requireRefresh = (reason: string): void => {
      // The existing feed invalidation event carries no historical content.
      // An empty SSE ID resets the browser's Last-Event-ID on reconnect.
      send("feed", JSON.stringify({ reason: "refresh_required", replayStatus: "resync_required", cause: reason }), "");
      options.eventHub.closeSession(session.sessionId, "replay_resync_required");
    };
    if (shouldReplay) {
      const deliveredIds = new Set<string>();
      try {
        if (session.topics.some(isPrivateStaticTopic)) {
          // Private messages are deliberately not retained in this public log.
          requireRefresh("private_replay_unavailable");
          return;
        }
        const replayedEvents = await options.replayStore.replayAfter(lastEventId, session.topics);
        // Historical visibility and viewer policy cannot be inferred from a
        // previously public event or its topic authorization. Until current
        // object admission is available here, only static feed invalidations
        // can be replayed. Preflight the whole batch before emitting anything.
        if (replayedEvents.some(event => event.event !== "feed" ||
            (event.topic !== LOCAL_FEED_TOPIC && event.topic !== GLOBAL_FEED_TOPIC) ||
            event.data["reason"] !== "refresh_required")) {
          metrics.fepStreamingReplayRequestsTotal.inc({ outcome: "current_authority_required" });
          requireRefresh("current_authority_required");
          return;
        }
        metrics.fepStreamingReplayRequestsTotal.inc({
          outcome: replayedEvents.length > 0 ? "replayed" : "empty",
        });
        for (const event of replayedEvents) {
          const delivered = options.eventHub.sendReplay(session.sessionId, event.topic, event.event, JSON.stringify({ topic: event.topic, reason: "refresh_required" }), event.wireId);
          if (!delivered) {
            options.eventHub.closeSession(session.sessionId, "replay_send_failed");
            break;
          }
          deliveredIds.add(event.wireId);
          metrics.fepStreamingReplayEventsTotal.inc({ action: "replayed" });
        }
      } catch (error) {
        metrics.fepStreamingReplayRequestsTotal.inc({ outcome: "error" });
        requireRefresh(error instanceof FepReplayGapError ? error.reason : "replay_unavailable");
      } finally {
        options.eventHub.resumeSession(session.sessionId, deliveredIds);
      }
    } else if (lastEventId) {
      metrics.fepStreamingReplayRequestsTotal.inc({ outcome: "invalid_replay_id" });
      requireRefresh("cursor_invalid");
    }

    await closePromise;
  });
}

async function resolvePrincipal(
  request: FastifyRequest,
  reply: FastifyReply,
  authorityClient: Fep3ab2ActivityPodsClient,
  publicBaseUrl: string | undefined,
): Promise<string | null> {
  try {
    const dpop = typeof request.headers["dpop"] === "string" ? request.headers["dpop"] : undefined;
    const resolved = await authorityClient.resolvePrincipal({
      authorization: request.headers.authorization,
      cookie: request.headers.cookie,
      origin: request.headers.origin,
      userAgent: request.headers["user-agent"],
      xForwardedFor: typeof request.headers["x-forwarded-for"] === "string"
        ? request.headers["x-forwarded-for"]
        : undefined,
      // A proof is only checkable against the address the app signed it for: this sidecar's public address.
      ...(dpop ? proofTarget(request, publicBaseUrl, dpop) : {}),
    });
    return resolved.principal;
  } catch (error) {
    handleAuthorityError(reply, error);
    return null;
  }
}

async function loadControlSession(
  request: FastifyRequest,
  reply: FastifyReply,
  sessionStore: Fep3ab2SessionStore,
  principal: string,
  cookieName: string,
) {
  const ticket = readTicketCookie(request.headers.cookie, cookieName);
  if (!ticket) {
    reply.code(401).send({ error: "invalid_ticket", message: "Streaming ticket cookie is required" });
    return null;
  }

  try {
    return await sessionStore.loadControlSession(ticket, principal);
  } catch (error) {
    handleSessionStoreError(reply, error);
    return null;
  }
}

function registerOptionsRoute(
  app: FastifyInstance,
  path: string,
  allowedOrigins: ReadonlySet<string>,
): void {
  app.options(path, async (request, reply) => {
    const originAllowed = enforceOriginPolicy(request, reply, allowedOrigins);
    if (originAllowed === false) {
      return;
    }

    if (typeof originAllowed === "string") {
      applyCorsHeaders(reply, originAllowed);
    } else if (allowedOrigins.size > 0) {
      reply.header("Vary", "Origin");
    }

    reply.header("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
    // DPoP: an app whose token is bound to its key sends a proof with every stream request.
    reply.header("Access-Control-Allow-Headers", "Authorization,Content-Type,Last-Event-ID,DPoP");
    reply.code(204).send();
  });
}

function readTicketCookie(cookieHeader: string | undefined, cookieName: string): string | null {
  const cookies = parseCookieHeader(cookieHeader);
  const ticket = cookies[cookieName];
  if (!ticket || ticket.length > 1_024) {
    return null;
  }
  return ticket;
}

function sameTopics(left: readonly string[], right: readonly string[]): boolean {
  const unique = new Set(left);
  return unique.size === left.length && left.length === right.length &&
    new Set(right).size === right.length && right.every(topic => unique.has(topic));
}

function isExactTopicGrant(
  requested: readonly string[],
  authorization: { allowedTopics: readonly string[]; deniedTopics: readonly unknown[] },
): boolean {
  return authorization.deniedTopics.length === 0 && sameTopics(requested, authorization.allowedTopics);
}

function getLastEventId(request: FastifyRequest): string | undefined {
  const headerValue = request.headers["last-event-id"];
  if (typeof headerValue !== "string") {
    return headerValue === undefined ? undefined : "invalid";
  }

  // An invalid supplied cursor must never become a fresh subscription.
  if (!headerValue || headerValue.length > 512) return "invalid";
  return headerValue;
}

function acceptsEventStream(request: FastifyRequest): boolean {
  const accept = request.headers.accept;
  return typeof accept === "string" && accept.toLowerCase().includes("text/event-stream");
}

function prepareJsonReply(
  request: FastifyRequest,
  reply: FastifyReply,
  allowedOrigins: ReadonlySet<string>,
): string | false | null {
  const origin = enforceOriginPolicy(request, reply, allowedOrigins);
  if (origin === false) {
    return false;
  }

  applyNoStoreHeaders(reply);
  if (typeof origin === "string") {
    applyCorsHeaders(reply, origin);
  } else if (allowedOrigins.size > 0) {
    reply.header("Vary", "Origin");
  }

  return origin;
}

function enforceOriginPolicy(
  request: FastifyRequest,
  reply: FastifyReply,
  allowedOrigins: ReadonlySet<string>,
): string | false | null {
  const origin = getAllowedOrigin(request, allowedOrigins);
  if (origin) {
    return origin;
  }

  const requestOrigin = request.headers.origin;
  if (allowedOrigins.size > 0 && typeof requestOrigin === "string" && requestOrigin.trim()) {
    reply.code(403).send({ error: "origin_forbidden", message: "Origin is not allowed for streaming access" });
    return false;
  }

  return null;
}

function getAllowedOrigin(
  request: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
): string | null {
  const origin = request.headers.origin;
  if (typeof origin !== "string" || !origin.trim()) {
    return null;
  }

  if (allowedOrigins.size === 0) {
    return null;
  }

  return allowedOrigins.has(origin) ? origin : null;
}

function buildStreamHeaders(
  origin: string | null,
  allowedOrigins: ReadonlySet<string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "text/event-stream",
    "cache-control": "no-store, private",
    pragma: "no-cache",
    "x-content-type-options": "nosniff",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  };

  if (origin) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-credentials"] = "true";
    headers["vary"] = "Origin";
  } else if (allowedOrigins.size > 0) {
    headers["vary"] = "Origin";
  }

  return headers;
}

function applyCorsHeaders(reply: FastifyReply, origin: string): void {
  reply.header("Access-Control-Allow-Origin", origin);
  reply.header("Access-Control-Allow-Credentials", "true");
  reply.header("Vary", "Origin");
}

function applyNoStoreHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store, private");
  reply.header("Pragma", "no-cache");
  reply.header("X-Content-Type-Options", "nosniff");
}

function writeRawSseLine(reply: FastifyReply, data: string): void {
  if (!reply.raw.destroyed && !reply.raw.writableEnded) {
    reply.raw.write(data);
  }
}

/**
 * The DPoP proof, method and address (htu: origin and path, no query) of a stream request, from the configured public
 * base URL only. Without one the address is unknown, so nothing is forwarded and ActivityPods refuses a bound token.
 */
export function proofTarget(
  request: Pick<FastifyRequest, "method" | "url">,
  publicBaseUrl: string | undefined,
  dpop: string,
): { dpop: string; method: string; url: string } | Record<string, never> {
  if (!publicBaseUrl) {
    return {};
  }
  try {
    const base = new URL(publicBaseUrl);
    // Only the path comes from the request, and it is joined to the configured origin as text, so nothing in it
    // (a scheme-relative "//host", say) can change the origin.
    const path = new URL(request.url, "http://request.invalid").pathname;
    if (base.protocol !== "https:" || !path.startsWith("/")) {
      return {};
    }
    return { dpop, method: request.method.toUpperCase(), url: base.origin + path };
  } catch {
    return {};
  }
}

function buildAbsoluteUrl(
  request: FastifyRequest,
  publicBaseUrl: string | undefined,
  path: string,
): string {
  if (publicBaseUrl) {
    return new URL(path, publicBaseUrl).toString();
  }

  const forwardedProto = typeof request.headers["x-forwarded-proto"] === "string"
    ? request.headers["x-forwarded-proto"].split(",")[0]?.trim()
    : undefined;
  const forwardedHost = typeof request.headers["x-forwarded-host"] === "string"
    ? request.headers["x-forwarded-host"].split(",")[0]?.trim()
    : undefined;
  const proto = forwardedProto || "http";
  const host = forwardedHost || request.headers.host || "localhost";
  return `${proto}://${host}${path}`;
}

function handleAuthorityError(reply: FastifyReply, error: unknown): void {
  if (error instanceof FepAuthorityClientError) {
    metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "authority", outcome: error.code });
    reply.code(error.statusCode >= 500 ? 502 : error.statusCode).send({
      error: error.code,
      message: error.message,
      retryable: error.retryable,
    });
    return;
  }

  metrics.fepStreamingControlRequestsTotal.inc({ endpoint: "authority", outcome: "internal_error" });
  reply.code(500).send({ error: "internal_error" });
}

function handleSessionStoreError(reply: FastifyReply, error: unknown): void {
  if (error instanceof FepSessionStoreError) {
    reply.code(error.statusCode).send({
      error: error.code,
      message: error.message,
      retryable: error.retryable,
    });
    return;
  }
  reply.code(500).send({ error: "internal_error" });
}
