/**
 * POST /internal/mrf/screen   (Authorization: Bearer <sidecar token>; the Pod provider only)
 *   {"activity": {…}, "actorUri": "https://remote.example/users/bob"}
 *
 *   200 {"accepted": true}
 *   200 {"accepted": false, "by": "server-block" | "moderator-removed" | "subject-policy" | "spam"}
 *   503 {"error": "unavailable"}   the check can't run now: the Pod answers its sender 503, so it is sent again
 *
 * For an activity another server delivered straight to a Pod's inbox, or to the provider's shared inbox, once the
 * Pod provider has verified who signed it. What comes in through the sidecar's own inboxes is checked by the inbound
 * worker, with the same rules.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { bearerAuthorized } from "../discovery/routes.js";
import { metrics } from "../metrics/index.js";
import { describeRefusal, type InboundRefusal } from "./inbound-screen.js";

type Json = Record<string, unknown>;

/** The Pod provider takes activities of up to 1 MiB. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function readBody(raw: unknown): { activity: Json; actorUri: string } | null {
  let body = raw;
  if (typeof raw === "string") {
    try { body = JSON.parse(raw); } catch { return null; }
  }
  const { activity, actorUri } = (body ?? {}) as Json;
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) return null;
  if (typeof actorUri !== "string" || actorUri.length > 4096 || !/^https?:\/\//i.test(actorUri)) return null;
  return { activity: activity as Json, actorUri };
}

export function registerInboundScreenRoute(app: FastifyInstance, deps: {
  sidecarToken: string;
  screen(activity: Json, actorUri: string, requestId: string): Promise<InboundRefusal | null>;
  logger: { info(message: string, meta?: Json): void; error(message: string, meta?: Json): void };
}): void {
  app.post("/internal/mrf/screen", { bodyLimit: MAX_BODY_BYTES }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!bearerAuthorized(request, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const body = readBody(request.body);
    if (!body) return reply.code(400).send({ error: "invalid-request" });
    const requestId = `pod:${randomUUID()}`;
    try {
      const refusal = await deps.screen(body.activity, body.actorUri, requestId);
      const activityType = typeof body.activity["type"] === "string" ? body.activity["type"].slice(0, 40) : "unknown";
      if (!refusal) return reply.send({ accepted: true });
      const { stage, message, details } = describeRefusal(refusal);
      metrics.inboundActivityPubActivities.inc({ stage, activity_type: KNOWN_TYPES.has(activityType) ? activityType : "other" });
      deps.logger.info(message, { deliveredTo: "pod", requestId, actorUri: body.actorUri, activityType, ...details });
      return reply.send({ accepted: false, by: refusal.by });
    } catch (error) {
      deps.logger.error("An activity delivered to a Pod could not be checked", {
        requestId, error: error instanceof Error ? error.message : String(error),
      });
      return reply.code(503).send({ error: "unavailable" });
    }
  });
}

const KNOWN_TYPES = new Set([
  "Accept", "Add", "Announce", "Block", "Create", "Delete", "Dislike", "EmojiReact", "Flag", "Follow", "Like", "Move", "Reject",
  "Remove", "Undo", "Update",
]);
