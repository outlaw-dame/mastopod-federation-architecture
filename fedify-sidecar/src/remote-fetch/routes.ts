import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { parseManagedAssertionSelector, type RemoteFetchService } from "./RemoteFetchService.js";

/**
 * POST /internal/ap/fetch   (Authorization: Bearer <sidecar token>; ActivityPods only)
 *   {"url": "https://remote.example/users/bob", "signAs"?: "https://pod.example/alice",
 *    "accept"?: "...", "jsonLdContext"?: "<SemApps JsonLdContext header value>"}
 *
 *   200 {"contentType", "body", "finalUrl"}             a JSON object
 *   200 {"contentType", "text", "finalUrl"}             an RDF text document (Turtle and the like)
 *   4xx/5xx {"error": <reason>}                           refused or failed; 401/403/404/410 mirror the remote
 *
 * `signAs` must be an actor on one of this provider's origins: the sidecar
 * signs only for local accounts, and only the pod (holding the token) can ask.
 */
export interface RemoteFetchRouteOptions {
  service: RemoteFetchService;
  token: string;
  /** Origins of this provider's actors, e.g. ["https://pod.example"]. */
  localActorOrigins: readonly string[];
  /** Explicitly enabled only by a qualified internal authority caller; default off. */
  enableManagedAssertionRead?: boolean;
}

export function registerRemoteFetchRoute(app: FastifyInstance, options: RemoteFetchRouteOptions): void {
  const localOrigins = new Set(options.localActorOrigins.map((origin) => safeOrigin(origin)).filter(Boolean) as string[]);

  app.post("/internal/ap/fetch", async (request, reply) => {
    if (!bearerMatches(request.headers["authorization"], options.token)) {
      return reply.status(401).send({ error: "unauthorized" });
    }
    const body = parseBody(request.body);
    if (!body || typeof body["url"] !== "string" || body["url"].length > 4096) {
      return reply.status(400).send({ error: "invalid-request" });
    }
    if (Object.hasOwn(body, "managedAssertionRead")) {
      if (options.enableManagedAssertionRead !== true) return reply.status(403).send({ error: "managed-read-disabled" });
      const selector = body["managedAssertionRead"];
      const selected = parseManagedAssertionSelector(selector);
      if (!selected || !selector || typeof selector !== "object" || Object.keys(selector).length !== 2 ||
          !Object.hasOwn(selector, "verificationMethodUri") ||
          Object.keys(body).length !== 3 || body["accept"] !== "application/activity+json" ||
          body["url"] !== selected.document.href ||
          Object.keys(body).some(key => !["url", "accept", "managedAssertionRead"].includes(key))) {
        return reply.status(400).send({ error: "invalid-request" });
      }
      const managedAssertionRead = { actorUri: selected.actor.href, verificationMethodUri: selected.method?.href ?? null };
      const result = await options.service.fetchManagedAssertionDocument(managedAssertionRead);
      reply.header("cache-control", "no-store");
      if (!result.ok) return reply.status(result.status).send({ error: result.reason,
        ...(result.remoteStatus !== undefined ? { remoteStatus: result.remoteStatus } : {}) });
      return reply.status(200).send({ contentType: result.contentType, body: result.body, finalUrl: result.finalUrl,
        cached: false, managedAssertionRead });
    }
    const signAs = body["signAs"];
    if (signAs !== undefined && signAs !== null) {
      if (typeof signAs !== "string" || !localOrigins.has(safeOrigin(signAs) ?? "")) {
        return reply.status(400).send({ error: "invalid-signer" });
      }
    }
    const accept = typeof body["accept"] === "string" ? body["accept"] : undefined;
    const rawContext = body["jsonLdContext"];
    if (rawContext !== undefined && rawContext !== null && typeof rawContext !== "string") {
      return reply.status(400).send({ error: "invalid-request" });
    }

    const result = await options.service.fetch({
      url: body["url"],
      signAs: (signAs as string | null | undefined) ?? null,
      accept,
      ...(typeof rawContext === "string" ? { jsonLdContext: rawContext } : {}),
    });
    reply.header("cache-control", "no-store");
    if (!result.ok) return reply.status(result.status).send({
      error: result.reason,
      ...(result.remoteStatus !== undefined ? { remoteStatus: result.remoteStatus } : {}),
    });
    return reply.status(200).send(
      result.text !== undefined
        ? { contentType: result.contentType, text: result.text, finalUrl: result.finalUrl, cached: result.cached }
        : { contentType: result.contentType, body: result.body, finalUrl: result.finalUrl, cached: result.cached },
    );
  });
}

function bearerMatches(header: string | string[] | undefined, token: string): boolean {
  if (!token || typeof header !== "string") return false;
  const [scheme, value] = header.split(" ");
  if (scheme !== "Bearer" || !value) return false;
  const expected = Buffer.from(token);
  const provided = Buffer.from(value);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function parseBody(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function safeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}
