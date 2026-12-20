/**
 * GET /internal/starter-packs/remote?uri=<at:// starter pack | https collection> (sidecar token): someone else's
 * starter pack or collection, read from its origin (see RemoteStarterPackReader).
 *
 * 200 {state: "found", pack} | {state: "absent"} | {state: "refused", reason}
 * 400 {error: "invalid_request"}                  no uri
 * 401 {error: "unauthorized"}
 * 503 {error: "unavailable", retryable: true}     the origin could not be read just now
 */
import type { FastifyInstance } from 'fastify';
import { bearerAuthorized } from '../discovery/routes.js';
import { RemotePackUnavailableError, type RemoteStarterPackReader } from './RemoteStarterPackReader.js';

export interface RemoteStarterPackRouteDeps {
  sidecarToken: string;
  /** The reader, once its services are built (null until then: 503). */
  getReader: () => Pick<RemoteStarterPackReader, 'read'> | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void; error(message: string, meta?: Record<string, unknown>): void };
}

export function registerRemoteStarterPackRoute(app: FastifyInstance, deps: RemoteStarterPackRouteDeps): void {
  app.get('/internal/starter-packs/remote', async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) return reply.code(401).send({ error: 'unauthorized' });
    reply.header('cache-control', 'no-store');
    const uri = (req.query as Record<string, unknown> | undefined)?.['uri'];
    if (typeof uri !== 'string' || uri.length === 0 || uri.length > 2_048) {
      return reply.code(400).send({ error: 'invalid_request', message: 'uri is required' });
    }
    const reader = deps.getReader();
    if (!reader) return reply.code(503).send({ error: 'unavailable', retryable: true });
    try {
      return reply.code(200).send(await reader.read(uri));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof RemotePackUnavailableError) deps.logger?.warn('Remote starter pack could not be read', { uri, error: message });
      else deps.logger?.error('Remote starter pack read failed', { uri, error: message });
      return reply.code(503).send({ error: 'unavailable', retryable: true });
    }
  });
}
