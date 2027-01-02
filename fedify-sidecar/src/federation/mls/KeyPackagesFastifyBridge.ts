/**
 * AP E2EE MLS: the keyPackages collection (sidecar side).
 *
 *   GET /users/:identifier/keyPackages[?cursor=&limit=]
 *     Public. The actor's KeyPackages, newest first, so anyone can start an
 *     end-to-end encrypted conversation with them.
 *
 * The Pod keeps the KeyPackages. A client publishes one the way the spec says,
 * by posting `Create` (and `Add` to this collection) to the actor's outbox, so
 * there is no write route here. The sidecar only pages what the Pod lists.
 *
 * Spec: https://swicg.github.io/activitypub-e2ee/mls.html
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { injectActorCollectionProperties } from "../ActorCollectionPropertyInjector.js";
import { fetchInternalActivityPodsBody, IDENTIFIER_PATTERN } from "../OwnerScopedCollectionUtils.js";
import { logger } from "../../utils/logger.js";
import {
  buildPagedCollection,
  internalPageUrl,
  MLS_CONTEXT_URL,
  normalizeMlsObject,
  parsePageQuery,
} from "./MlsCollectionPaging.js";

const MLS_INTERNAL_GET_PATH = "/api/internal/mls-keys/key-packages";
const KEY_PACKAGE_TYPES: ReadonlySet<string> = new Set(["KeyPackage"]);

export interface KeyPackagesRouteOptions {
  activityPodsUrl: string;
  activityPodsToken: string;
  domain: string;
  userAgent?: string;
  requestTimeoutMs?: number;
}

function getActorUri(domain: string, identifier: string): string {
  return `https://${domain}/users/${encodeURIComponent(identifier)}`;
}

/**
 * Inject the `keyPackages` URL into actor documents fetched from Fedify.
 * Called in the FedifyFastifyBridge actor document response pipeline.
 */
export function injectKeyPackagesProperty(requestPath: string, body: string, domain: string): string {
  return injectActorCollectionProperties(
    requestPath,
    body,
    domain,
    [{ property: "keyPackages", suffix: "/keyPackages" }],
    [MLS_CONTEXT_URL],
  );
}

/**
 * Register GET /users/:identifier/keyPackages on the Fastify instance.
 * Must be registered before the Fedify catch-all.
 */
export function registerKeyPackagesRoutes(app: FastifyInstance, opts: KeyPackagesRouteOptions): void {
  const timeoutMs = opts.requestTimeoutMs ?? 10_000;
  const baseApUrl = opts.activityPodsUrl.replace(/\/$/, "");

  app.get<{ Params: { identifier: string } }>(
    "/users/:identifier/keyPackages",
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

      const apBody = await fetchInternalActivityPodsBody<{ items?: unknown[]; next?: unknown }>({
        label: "mls-key-packages",
        url: internalPageUrl(baseApUrl, MLS_INTERNAL_GET_PATH, identifier, parsed.query),
        identifier,
        activityPodsToken: opts.activityPodsToken,
        timeoutMs,
      });

      const rawItems = Array.isArray(apBody?.items) ? apBody.items : [];
      const items: Record<string, unknown>[] = [];
      for (const raw of rawItems) {
        const keyPackage = normalizeMlsObject(raw, KEY_PACKAGE_TYPES);
        if (keyPackage) items.push(keyPackage);
      }
      const next = typeof apBody?.next === "string" && apBody.next.length > 0 ? apBody.next : null;

      const actorUri = getActorUri(opts.domain, identifier);
      reply
        .status(200)
        .header("content-type", "application/activity+json")
        .send(
          buildPagedCollection({
            collectionUri: `${actorUri}/keyPackages`,
            actorUri,
            query: parsed.query,
            items,
            next,
          }),
        );

      logger.debug("[mls-key-packages] page served", { identifier, itemCount: items.length });
    },
  );
}
