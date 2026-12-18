/**
 * AP E2EE MLS: the messages collection (sidecar side).
 *
 *   GET /users/:identifier/messages[?cursor=&limit=]
 *     Owner-only (HTTP Signature from the collection's owner). The `Create`
 *     activities that carried the actor's MLS messages, sent and received,
 *     newest first, each with its message object embedded. The sidecar never
 *     decrypts; it relays ciphertext only.
 *
 * Messages arrive the way the spec says: a remote server delivers a `Create`
 * of a PrivateMessage, PublicMessage or Welcome to the recipient's inbox, and
 * the Pod files it in this collection. A client sends one through its own
 * outbox. So there is no write route here.
 *
 * Spec: https://swicg.github.io/activitypub-e2ee/mls.html
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { injectActorCollectionProperties } from "../ActorCollectionPropertyInjector.js";
import {
  fetchInternalActivityPodsBody,
  IDENTIFIER_PATTERN,
  verifyOwnerHttpSignature,
} from "../OwnerScopedCollectionUtils.js";
import { logger } from "../../utils/logger.js";
import {
  buildPagedCollection,
  internalPageUrl,
  isHttpsUri,
  MLS_CONTEXT_URL,
  MLS_MESSAGE_TYPES,
  normalizeMlsObject,
  parsePageQuery,
  typesOf,
} from "./MlsCollectionPaging.js";

const MLS_MESSAGES_GET_PATH = "/api/internal/mls-messages/messages";

export interface MlsMessagesRouteOptions {
  activityPodsUrl: string;
  activityPodsToken: string;
  domain: string;
  userAgent?: string;
  requestTimeoutMs?: number;
}

function getActorUri(domain: string, identifier: string): string {
  return `https://${domain}/users/${encodeURIComponent(identifier)}`;
}

/** A stored `Create` with its MLS object embedded, or null when it isn't one. */
export function sanitizeMessageActivity(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { "@context": _context, ...activity } = value as Record<string, unknown>;
  if (!typesOf(activity).includes("Create") || !isHttpsUri(activity["id"])) return null;

  const object = normalizeMlsObject(activity["object"], MLS_MESSAGE_TYPES);
  if (!object) return null;

  const actor = activity["actor"];
  const actorId =
    typeof actor === "string"
      ? actor
      : actor && typeof actor === "object" && typeof (actor as Record<string, unknown>)["id"] === "string"
        ? ((actor as Record<string, unknown>)["id"] as string)
        : null;
  if (!isHttpsUri(actorId)) return null;

  return { ...activity, type: "Create", actor: actorId, object };
}

/**
 * Inject the `messages` URL into actor documents fetched from Fedify.
 * Called in the FedifyFastifyBridge actor document response pipeline.
 */
export function injectMessagesProperty(requestPath: string, body: string, domain: string): string {
  return injectActorCollectionProperties(
    requestPath,
    body,
    domain,
    [{ property: "messages", suffix: "/messages" }],
    [MLS_CONTEXT_URL],
  );
}

/**
 * Register GET /users/:identifier/messages on the Fastify instance.
 * Must be registered before the Fedify catch-all.
 */
export function registerMlsMessagesRoutes(app: FastifyInstance, opts: MlsMessagesRouteOptions): void {
  const userAgent = opts.userAgent ?? "Fedify-Sidecar/5.0 (ActivityPods)";
  const timeoutMs = opts.requestTimeoutMs ?? 10_000;
  const baseApUrl = opts.activityPodsUrl.replace(/\/$/, "");

  app.get<{ Params: { identifier: string } }>(
    "/users/:identifier/messages",
    async (req: FastifyRequest<{ Params: { identifier: string } }>, reply: FastifyReply) => {
      const { identifier } = req.params;
      if (!IDENTIFIER_PATTERN.test(identifier)) {
        reply.status(400).send({ error: "Invalid actor identifier" });
        return;
      }

      const parsed = parsePageQuery(req);
      if (!parsed.ok) {
        reply.status(400).send({ error: parsed.error });
        return;
      }

      const authError = await verifyOwnerHttpSignature(req, identifier, opts.domain, userAgent, timeoutMs);
      if (authError) {
        reply.status(authError.status).send({ error: authError.error });
        return;
      }

      const apBody = await fetchInternalActivityPodsBody<{ items?: unknown[]; next?: unknown }>({
        label: "mls-messages",
        url: internalPageUrl(baseApUrl, MLS_MESSAGES_GET_PATH, identifier, parsed.query),
        identifier,
        activityPodsToken: opts.activityPodsToken,
        timeoutMs,
      });

      const rawItems = Array.isArray(apBody?.items) ? apBody.items : [];
      const items: Record<string, unknown>[] = [];
      for (const raw of rawItems) {
        const activity = sanitizeMessageActivity(raw);
        if (activity) items.push(activity);
      }
      const next = typeof apBody?.next === "string" && apBody.next.length > 0 ? apBody.next : null;

      const actorUri = getActorUri(opts.domain, identifier);
      reply
        .status(200)
        .header("content-type", "application/activity+json")
        .header("cache-control", "private, no-store")
        .send(
          buildPagedCollection({
            collectionUri: `${actorUri}/messages`,
            actorUri,
            query: parsed.query,
            items,
            next,
          }),
        );

      logger.debug("[mls-messages] page served", { identifier, itemCount: items.length });
    },
  );
}
