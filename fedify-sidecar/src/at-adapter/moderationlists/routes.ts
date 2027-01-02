/**
 * PUT /internal/moderation-lists/atproto (sidecar token): the Pod provider hands over an owner's moderation list (or
 * its removal) to be written in its ATProto form to the owner's own repository. See ModerationListAtSync.
 *
 * Request: { ownerWebId, listUri, deleted: false, name, description?, members: string[], createdAt }
 *       or { ownerWebId, listUri, deleted: true }
 *       either with purpose: "curatelist" for a public list of people to read; left out, a moderation list
 * 200 {state: "published" | "removed" | "skipped", reason?, listUri? (at://), included?, leftOut?}
 * 400 {error: "invalid_request", message}   malformed request; not retried
 * 401 {error: "unauthorized"}
 * 503 {error: "unavailable", retryable: true} a store, the repository or the list's lock is not available; retry
 */
import type { FastifyInstance } from 'fastify';
import { bearerAuthorized } from '../../discovery/routes.js';
import { StarterPackInputError, StarterPackSyncBusyError } from '../starterpacks/StarterPackAtSync.js';
import { parseModerationListSyncRequest, type ModerationListAtSync } from './ModerationListAtSync.js';

export interface ModerationListAtSyncRouteDeps {
  sidecarToken: string;
  /** ENABLE_MODERATION_LIST_ATPROTO_SYNC (default on); off answers `skipped` / "disabled". */
  enabled: boolean;
  /** Whether this sidecar hosts ATProto repositories at all; when not, every list is `skipped`. */
  atprotoEnabled: boolean;
  /** The sync, once the ATProto services are built (null until then, or if they failed: 503). */
  getSync: () => Pick<ModerationListAtSync, 'sync'> | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void; error(message: string, meta?: Record<string, unknown>): void };
}

export function registerModerationListAtSyncRoute(app: FastifyInstance, deps: ModerationListAtSyncRouteDeps): void {
  app.put('/internal/moderation-lists/atproto', async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    reply.header('cache-control', 'no-store');

    let request;
    try {
      request = parseModerationListSyncRequest(req.body);
    } catch (error) {
      if (error instanceof StarterPackInputError) {
        return reply.code(400).send({ error: 'invalid_request', message: error.message });
      }
      throw error;
    }

    if (!deps.enabled) return reply.send({ state: 'skipped', reason: 'disabled' });
    if (!deps.atprotoEnabled) return reply.send({ state: 'skipped', reason: 'ATProto not enabled' });
    const sync = deps.getSync();
    if (!sync) return reply.code(503).send({ error: 'unavailable', retryable: true });

    try {
      return reply.send(await sync.sync(request));
    } catch (error) {
      if (error instanceof StarterPackInputError) {
        return reply.code(400).send({ error: 'invalid_request', message: error.message });
      }
      if (!(error instanceof StarterPackSyncBusyError)) {
        deps.logger?.error('Moderation list ATProto sync failed', {
          listUri: request.listUri,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return reply.code(503).send({ error: 'unavailable', retryable: true });
    }
  });
}
