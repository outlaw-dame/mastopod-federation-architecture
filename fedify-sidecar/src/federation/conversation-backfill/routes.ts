import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { MAX_COUNTS_ASKED } from "../../discovery/CountsRefresh.js";
import type { FollowedActorsPage } from "../fep8fcf/FollowersSyncActivityPodsClient.js";

/**
 * POST /internal/ap/conversation/refresh   (Authorization: Bearer <sidecar token>)
 *   {"postId": "https://remote.example/users/bob/statuses/1"}   or a Bluesky post by its at:// address
 *
 *   202 {"status": "started"}       a pass was started in the background (it may still find the
 *                                   thread on cooldown, its server over its share, or the backfill busy)
 *   400 {"error": "invalid-post"}   not an https or at:// post address
 *   401 {"error": "unauthorized"}
 *   503 {"error": "unavailable"}    conversation backfill is off
 *
 * For an app (Memory) when someone opens a thread: the sidecar reads the thread again from the post's
 * origin, replies and counts included, under the backfill's own limits, and sends what it finds on to
 * search and to Memory. Nothing is returned here: the app reads the thread from its own store.
 */
export interface ConversationRefreshRouteOptions {
  token: string;
  refresh(postId: string): "started" | "unavailable" | "invalid";
}

export function registerConversationRefreshRoute(app: FastifyInstance, options: ConversationRefreshRouteOptions): void {
  app.post("/internal/ap/conversation/refresh", async (request, reply) => {
    if (!bearerMatches(request.headers["authorization"], options.token)) {
      return reply.status(401).send({ error: "unauthorized" });
    }
    const body = parseBody(request.body);
    const postId = body?.["postId"];
    if (typeof postId !== "string" || postId.length === 0 || postId.length > 3072) {
      return reply.status(400).send({ error: "invalid-post" });
    }
    const outcome = options.refresh(postId);
    reply.header("cache-control", "no-store");
    if (outcome === "invalid") return reply.status(400).send({ error: "invalid-post" });
    if (outcome === "unavailable") return reply.status(503).send({ error: "unavailable" });
    return reply.status(202).send({ status: "started" });
  });
}

/**
 * POST /internal/ap/counts/refresh   (Authorization: Bearer <sidecar token>)
 *   {"uris": ["https://remote.example/users/bob/statuses/1"]}   at most 50
 *
 *   202 {"taken": 1}                how many were queued (one that was read in the last minute is then left alone)
 *   400 {"error": "invalid-posts"}
 *   401 {"error": "unauthorized"}
 *   503 {"error": "unavailable"}
 *
 * For an app (Memory) that shows posts whose counts it read a while ago: they are read again from the posts' own
 * servers, and go to the app's webhook as counts alone.
 */
export function registerCountsRefreshRoute(app: FastifyInstance, options: { token: string; ask: ((uris: string[]) => number) | null }): void {
  app.post("/internal/ap/counts/refresh", { bodyLimit: 256 * 1024 }, async (request, reply) => {
    if (!bearerMatches(request.headers["authorization"], options.token)) return reply.status(401).send({ error: "unauthorized" });
    const uris = parseBody(request.body)?.["uris"];
    if (!Array.isArray(uris) || !uris.length || uris.length > MAX_COUNTS_ASKED || !uris.every((uri) => typeof uri === "string" && uri.length > 0 && uri.length <= 3072)) {
      return reply.status(400).send({ error: "invalid-posts" });
    }
    reply.header("cache-control", "no-store");
    if (!options.ask) return reply.status(503).send({ error: "unavailable" });
    return reply.status(202).send({ taken: options.ask(uris as string[]) });
  });
}

/**
 * GET /internal/ap/followed-actors?after=<last address of the page before>   (Authorization: Bearer <sidecar token>)
 *
 *   200 {"origin": "https://pods.example", "actors": ["https://remote.example/users/bob"], "next": null}
 *   400 {"error": "invalid-after"}
 *   401 {"error": "unauthorized"}
 *   503 {"error": "unavailable"}    the Pod can't say for now; never an empty list in its place
 *
 * For an app (Memory) that keeps the posts of people someone here follows longer than others'. Who follows them is
 * not said.
 */
export function registerFollowedActorsRoute(
  app: FastifyInstance, options: { token: string; read: ((after?: string) => Promise<FollowedActorsPage>) | null },
): void {
  app.get("/internal/ap/followed-actors", async (request, reply) => {
    if (!bearerMatches(request.headers["authorization"], options.token)) return reply.status(401).send({ error: "unauthorized" });
    const after = (request.query as Record<string, unknown> | undefined)?.["after"];
    if (after !== undefined && (typeof after !== "string" || !/^https?:\/\//.test(after) || after.length > 4096)) {
      return reply.status(400).send({ error: "invalid-after" });
    }
    reply.header("cache-control", "no-store");
    const page = await options.read?.(after).catch(() => null);
    return page ? reply.send(page) : reply.status(503).send({ error: "unavailable" });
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
