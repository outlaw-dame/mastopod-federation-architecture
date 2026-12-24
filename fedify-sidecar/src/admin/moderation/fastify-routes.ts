import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  handleApplyDecision,
  handleGetCase,
  handleGetDecision,
  handleListAtLabels,
  handleListCases,
  handleListDecisions,
  handleListKnownAtLabels,
  handleRevokeDecision,
  handleXrpcQueryLabels,
} from "./handlers.js";
import type { ActivityPubReportForwardingService } from "./ActivityPubReportForwardingService.js";
import type { AtprotoReportForwardingService } from "./AtprotoReportForwardingService.js";
import { handleIngestReportCreate, handleRetryReportForwarding } from "./report-handlers.js";
import {
  handleCreateMediaTakedown,
  handleListMediaTakedowns,
  handleRevokeMediaTakedown,
  type MediaTakedownDeps,
} from "./media-takedowns.js";
import {
  handleCreatePostTakedown,
  handleListPostTakedowns,
  handleSetSpaceTakedown,
  type PostTakedownDeps,
} from "./post-takedowns.js";
import { errorToResponse } from "../mrf/utils.js";
import { assertRateLimit, InMemoryRateLimiter, type RateLimitRule } from "../mrf/rate-limit.js";
import { internal } from "../mrf/errors.js";
import type { ModerationBridgeDeps } from "./types.js";
import type { CanonicalIntentPublisher } from "../../protocol-bridge/canonical/CanonicalIntentPublisher.js";
import {
  createEffectiveClientIpResolver,
  type EffectiveClientIpResolver,
} from "../../security/EffectiveClientIp.js";

// ---------------------------------------------------------------------------
// Shared toRequest / sendResponse helpers
// (same pattern as admin/mrf/fastify-routes.ts)
// ---------------------------------------------------------------------------

function toRequest(req: FastifyRequest): Request {
  const protocolHeader = req.headers["x-forwarded-proto"];
  const protocol =
    typeof protocolHeader === "string" &&
    (protocolHeader === "http" || protocolHeader === "https")
      ? protocolHeader
      : "http";
  const hostHeader =
    typeof req.headers.host === "string" && req.headers.host.length > 0
      ? req.headers.host
      : "localhost";
  const url = `${protocol}://${hostHeader}${req.raw.url || "/"}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (value !== undefined) {
      headers.set(key, String(value));
    }
  }

  const body =
    req.body === undefined
      ? undefined
      : typeof req.body === "string"
        ? req.body
        : JSON.stringify(req.body);

  return new Request(url, { method: req.method, headers, body });
}

async function sendResponse(reply: any, response: Response): Promise<void> {
  reply.code(response.status);
  response.headers.forEach((value, key) => {
    reply.header(key, value);
  });
  const text = await response.text();
  if (text.length === 0) {
    reply.send(undefined);
    return;
  }
  try {
    reply.send(JSON.parse(text));
  } catch {
    reply.send(text);
  }
}

function applyRateLimit(
  req: FastifyRequest,
  key: string,
  rule: RateLimitRule,
  limiter: InMemoryRateLimiter,
  resolveClientIp: EffectiveClientIpResolver,
): void {
  assertRateLimit(limiter, `${key}:${resolveClientIp(req)}`, rule);
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

export function registerModerationBridgeFastifyRoutes(
  app: FastifyInstance,
  deps: ModerationBridgeDeps,
  options: {
    internalBridgeToken?: string;
    canonicalPublisher?: CanonicalIntentPublisher;
    activityPubReportForwardingService?: Pick<ActivityPubReportForwardingService, "handleCanonicalEvent">;
    atprotoReportForwardingService?: Pick<AtprotoReportForwardingService, "handleCanonicalEvent">;
    now?: () => string;
    clientIpResolver?: EffectiveClientIpResolver;
    /** Media takedowns for remote media and ATProto blobs; routes are off without it. */
    mediaTakedowns?: Omit<MediaTakedownDeps, "adminToken" | "authorize" | "actorFromRequest" | "now">;
    /** Single-post takedowns and space hides; routes are off without it. */
    postTakedowns?: Omit<PostTakedownDeps, "adminToken" | "authorize" | "actorFromRequest" | "now">;
  } = {},
): void {
  const limiter = new InMemoryRateLimiter();
  // Parse proxy trust once during route registration. Invalid trust configuration
  // fails startup instead of silently weakening rate-limit identity semantics.
  const resolveClientIp = options.clientIpResolver ?? createEffectiveClientIpResolver();

  // 30 applies per minute per IP
  const applyRule: RateLimitRule = { limit: 30, windowMs: 60_000 };
  // 120 reads per minute per IP
  const readRule: RateLimitRule = { limit: 120, windowMs: 60_000 };
  // 20 XRPC queries per minute per IP (public endpoint)
  const xrpcRule: RateLimitRule = { limit: 20, windowMs: 60_000 };

  // --------------------------------------------------------------------------
  // Internal admin endpoints (require bearer auth + X-Provider-Permissions)
  // --------------------------------------------------------------------------

  if (options.mediaTakedowns) {
    const takedownDeps: MediaTakedownDeps = {
      ...options.mediaTakedowns,
      adminToken: deps.adminToken,
      authorize: deps.authorize,
      actorFromRequest: deps.actorFromRequest,
      now: deps.now,
    };
    const route = (key: string, rule: RateLimitRule, run: (request: Request, req: FastifyRequest) => Promise<Response>) =>
      async (req: FastifyRequest, reply: unknown) => {
        const request = toRequest(req);
        try {
          applyRateLimit(req, key, rule, limiter, resolveClientIp);
          await sendResponse(reply, await run(request, req));
        } catch (err) {
          await sendResponse(reply, errorToResponse(err, request.headers.get("x-request-id") || undefined));
        }
      };
    app.post("/internal/admin/moderation/media-takedowns",
      route("moderation-media-takedown", applyRule, (request) => handleCreateMediaTakedown(request, takedownDeps)));
    app.get("/internal/admin/moderation/media-takedowns",
      route("moderation-media-takedown-list", readRule, (request) => handleListMediaTakedowns(request, takedownDeps)));
    app.post("/internal/admin/moderation/media-takedowns/:id/revoke",
      route("moderation-media-takedown-revoke", applyRule, (request, req) =>
        handleRevokeMediaTakedown(request, takedownDeps, (req.params as { id: string }).id)));
  }

  if (options.postTakedowns) {
    const postDeps: PostTakedownDeps = {
      ...options.postTakedowns,
      adminToken: deps.adminToken,
      authorize: deps.authorize,
      actorFromRequest: deps.actorFromRequest,
      now: deps.now,
    };
    const route = (key: string, rule: RateLimitRule, run: (request: Request) => Promise<Response>) =>
      async (req: FastifyRequest, reply: unknown) => {
        const request = toRequest(req);
        try {
          applyRateLimit(req, key, rule, limiter, resolveClientIp);
          await sendResponse(reply, await run(request));
        } catch (err) {
          await sendResponse(reply, errorToResponse(err, request.headers.get("x-request-id") || undefined));
        }
      };
    app.post("/internal/admin/moderation/post-takedowns",
      route("moderation-post-takedown", applyRule, (request) => handleCreatePostTakedown(request, postDeps)));
    app.get("/internal/admin/moderation/post-takedowns",
      route("moderation-post-takedown-list", readRule, (request) => handleListPostTakedowns(request, postDeps)));
    app.post("/internal/admin/moderation/space-takedowns",
      route("moderation-space-takedown", applyRule, (request) => handleSetSpaceTakedown(request, postDeps)));
  }

  app.post("/internal/admin/moderation/decisions", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "moderation-apply", applyRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleApplyDecision(request, deps));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.get("/internal/admin/moderation/decisions", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "moderation-list", readRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleListDecisions(request, deps));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.get("/internal/admin/moderation/decisions/:id", async (req, reply) => {
    const request = toRequest(req);
    const params = req.params as { id: string };
    try {
      applyRateLimit(req, "moderation-get", readRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleGetDecision(request, deps, params.id));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.get("/internal/admin/moderation/cases", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "moderation-cases", readRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleListCases(request, deps));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.get("/internal/admin/moderation/cases/:id", async (req, reply) => {
    const request = toRequest(req);
    const params = req.params as { id: string };
    try {
      applyRateLimit(req, "moderation-case-get", readRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleGetCase(request, deps, params.id));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.post("/internal/admin/moderation/cases/:id/forwarding/retry", async (req, reply) => {
    const request = toRequest(req);
    const params = req.params as { id: string };
    try {
      applyRateLimit(req, "moderation-case-forwarding-retry", applyRule, limiter, resolveClientIp);
      await sendResponse(
        reply,
        await handleRetryReportForwarding(request, deps, {
          caseId: params.id,
          activityPubReportForwardingService: options.activityPubReportForwardingService,
          atprotoReportForwardingService: options.atprotoReportForwardingService,
          now: options.now,
        }),
      );
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.delete("/internal/admin/moderation/decisions/:id", async (req, reply) => {
    const request = toRequest(req);
    const params = req.params as { id: string };
    try {
      applyRateLimit(req, "moderation-revoke", applyRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleRevokeDecision(request, deps, params.id));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.get("/internal/admin/moderation/labels", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "moderation-labels", readRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleListAtLabels(request, deps));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.get("/internal/admin/moderation/at-labels/known", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "moderation-known-labels", readRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleListKnownAtLabels(request, deps));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  app.post("/internal/bridge/moderation/reports", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "moderation-report-bridge", applyRule, limiter, resolveClientIp);
      if (!options.internalBridgeToken) {
        throw internal("Internal moderation bridge token is not configured");
      }
      await sendResponse(
        reply,
        await handleIngestReportCreate(request, {
          internalBridgeToken: options.internalBridgeToken,
          canonicalPublisher: options.canonicalPublisher,
          now: options.now,
        }),
      );
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });

  // --------------------------------------------------------------------------
  // Public AT Protocol XRPC endpoint
  // Bluesky clients call this to query labels from our labeler service.
  // https://atproto.com/lexicons/com-atproto-label#com-atproto-label-query-labels
  // --------------------------------------------------------------------------

  app.get("/xrpc/com.atproto.label.queryLabels", async (req, reply) => {
    const request = toRequest(req);
    try {
      applyRateLimit(req, "xrpc-query-labels", xrpcRule, limiter, resolveClientIp);
      await sendResponse(reply, await handleXrpcQueryLabels(request, deps));
    } catch (err) {
      await sendResponse(
        reply,
        errorToResponse(err, request.headers.get("x-request-id") || undefined),
      );
    }
  });
}
