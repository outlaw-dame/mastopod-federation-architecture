/**
 * PUT /internal/starter-packs/atproto (sidecar token): the Pod provider hands over a starter pack (or its removal) to
 * be written in its ATProto form to the curator's own repository. See StarterPackAtSync for what is written.
 *
 * 200 {state: "published" | "removed" | "skipped", reason?, listUri?, starterPackUri?, included?, leftOut?}
 * 400 {error: "invalid_request", message}   malformed request; not retried
 * 401 {error: "unauthorized"}
 * 503 {error: "unavailable", retryable: true} a store, the repository or the pack's lock is not available; retry
 */
import type { FastifyInstance } from 'fastify';
import { bearerAuthorized } from '../../discovery/routes.js';
import {
  parseStarterPackSyncRequest,
  StarterPackInputError,
  StarterPackSyncBusyError,
  type StarterPackAtSync,
} from './StarterPackAtSync.js';

export interface StarterPackAtSyncRouteDeps {
  sidecarToken: string;
  /** ENABLE_STARTER_PACK_ATPROTO_SYNC (default on); off answers `skipped` / "disabled". */
  enabled: boolean;
  /** Whether this sidecar hosts ATProto repositories at all; when not, every pack is `skipped`. */
  atprotoEnabled: boolean;
  /** The sync, once the ATProto services are built (null until then, or if they failed: 503). */
  getSync: () => Pick<StarterPackAtSync, 'sync'> | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void; error(message: string, meta?: Record<string, unknown>): void };
}

export function registerStarterPackAtSyncRoute(app: FastifyInstance, deps: StarterPackAtSyncRouteDeps): void {
  app.put('/internal/starter-packs/atproto', async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    reply.header('cache-control', 'no-store');

    let request;
    try {
      request = parseStarterPackSyncRequest(req.body);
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
        deps.logger?.error('Starter pack ATProto sync failed', {
          packUri: request.packUri,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return reply.code(503).send({ error: 'unavailable', retryable: true });
    }
  });
}
