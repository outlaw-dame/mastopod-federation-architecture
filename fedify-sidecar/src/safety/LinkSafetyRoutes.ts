import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ADVISORY, LOCAL_PHISHING_ADVISORY, type LinkSafetyCache, type LinkSafetyChecker, type LinkVerdict } from "./linkSafety.js";

/** The subset of an ioredis client the shared cache uses. */
export interface LinkSafetyRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
}

/** One cache for every replica, so a link Google answered for is answered once. */
export function redisLinkSafetyCache(redis: LinkSafetyRedis): LinkSafetyCache {
  return {
    get: (key) => redis.get(key),
    async set(key, value, ttlMs) {
      if (ttlMs > 0) await redis.set(key, value, "PX", Math.ceil(ttlMs));
    },
  };
}

const MAX_URLS = 20;
const MAX_URL_LENGTH = 8192;

/**
 * POST /internal/link-safety/check  {"urls": [...]} (up to 20)
 *   -> {"provider", "results": [{url, verdict, threats, reason?}], "advisory"}
 *
 * For pods and apps that show links: "unsafe" means Google lists the page;
 * a warning shown for it must be hedged ("may be", "suspected") and carry
 * the advisory line and link. "unknown" (no key, not a web link, Google
 * couldn't answer) is never shown as a warning.
 */
export function registerLinkSafetyRoutes(
  app: FastifyInstance,
  options: { bearerToken: string; checker: LinkSafetyChecker | null },
): void {
  if (!options.bearerToken) return;
  const expected = Buffer.from(`Bearer ${options.bearerToken}`);
  const authorized = (req: FastifyRequest): boolean => {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const provided = Buffer.from(header);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  };

  app.post("/internal/link-safety/check", async (req, reply) => {
    if (!authorized(req)) return reply.status(401).send({ error: "Unauthorized" });
    // The sidecar reads JSON bodies as text (for signature checks); parse here.
    let body: { urls?: unknown } = {};
    try {
      body = (typeof req.body === "string" ? JSON.parse(req.body) : (req.body ?? {})) as { urls?: unknown };
    } catch {
      return reply.status(400).send({ error: "InvalidRequest", message: "body must be JSON" });
    }
    if (!body || typeof body !== "object") body = {};
    const urls = Array.isArray(body.urls) ? body.urls : null;
    if (
      !urls ||
      urls.length === 0 ||
      urls.length > MAX_URLS ||
      urls.some((url) => typeof url !== "string" || url.length === 0 || url.length > MAX_URL_LENGTH)
    ) {
      return reply.status(400).send({ error: "InvalidRequest", message: `urls must be 1-${MAX_URLS} strings` });
    }
    const checker = options.checker;
    const results = await Promise.all(
      (urls as string[]).map(async (url): Promise<LinkVerdict & { url: string }> => ({
        url,
        ...(checker ? await checker.check(url) : { verdict: "unknown", threats: [], reason: "no-key" }),
      })),
    );
    return reply.send({ provider: checker?.provider ?? null, results, advisory: checker?.provider === "local-phishing" ? LOCAL_PHISHING_ADVISORY : ADVISORY });
  });
}
