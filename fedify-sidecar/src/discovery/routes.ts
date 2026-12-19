/**
 * POST /internal/discovery/suggestions — follow suggestions for interest hashtags.
 *
 * Internal: the caller sends the sidecar token. The body is the interests'
 * hashtags and a limit, nothing about who is asking.
 *
 *   { "tags": ["ai", "artificialintelligence"], "limit": 30 }
 *   → { "accounts": [{ protocol, actorUri, did, handle, displayName, avatarUrl, summary, reason, tags }] }
 */
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { MAX_LIMIT, MAX_TAGS, type SuggestionService } from "./SuggestionService.js";

function authorized(req: FastifyRequest, token: string): boolean {
  if (!token) return false;
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const [scheme, supplied, ...extra] = header.split(" ");
  if (scheme !== "Bearer" || typeof supplied !== "string" || extra.length) return false;
  const a = Buffer.from(supplied);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerDiscoveryRoutes(app: FastifyInstance, deps: {
  sidecarToken: string;
  suggestions: SuggestionService;
  logger?: { error(message: string, meta?: Record<string, unknown>): void };
}): void {
  app.post("/internal/discovery/suggestions", { bodyLimit: 32 * 1024 }, async (req, reply) => {
    reply.header("cache-control", "no-store");
    if (!authorized(req, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const tags = body["tags"];
    if (!Array.isArray(tags) || tags.length > MAX_TAGS) {
      return reply.code(400).send({ error: "invalid_request", message: `tags must be a list of at most ${MAX_TAGS} hashtags` });
    }
    const limit = typeof body["limit"] === "number" ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(body["limit"]))) : 20;
    try {
      return { accounts: await deps.suggestions.suggest(tags as string[], limit) };
    } catch (error) {
      deps.logger?.error("discovery: suggestions failed", { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: "unavailable" });
    }
  });
}
