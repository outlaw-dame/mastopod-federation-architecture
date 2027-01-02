/**
 * GET /internal/starter-packs/remote?uri=<at:// starter pack | https collection> (sidecar token): someone else's
 * starter pack or collection, read from its origin (see RemoteStarterPackReader).
 *
 * 200 {state: "found", pack} | {state: "absent"} | {state: "refused", reason}
 * 400 {error: "invalid_request"}                  no uri
 * 401 {error: "unauthorized"}
 * 503 {error: "unavailable", retryable: true}     the origin could not be read just now
 *
 * POST /internal/starter-packs/originals {accounts: [actor URL or DID, …]} (sidecar token, at most 50): which of these
 * are bridged copies, each with the person's own account (see OriginalAccounts), asked before someone is added.
 *
 * 200 {originals: {"<copy>": "<own account>"}, copies: {"<actor>": "<did>"}, members: {"<given>": "<address a pack should name>"}, unknown: ["<did>"]}
 *     copies: the bridge's ATProto account for an actor. unknown: accounts that could not be looked up just now
 * 400 {error: "invalid_request"} | 401 {error: "unauthorized"} | 503 {error: "unavailable", retryable: true}
 */
import type { FastifyInstance } from 'fastify';
import { bearerAuthorized } from '../discovery/routes.js';
import type { OriginalAccounts } from './OriginalAccounts.js';
import { RemotePackUnavailableError, type RemoteStarterPackReader } from './RemoteStarterPackReader.js';

export interface RemoteStarterPackRouteDeps {
  sidecarToken: string;
  /** The reader, once its services are built (null until then: 503). */
  getReader: () => Pick<RemoteStarterPackReader, 'read'> | null;
  /** Null until the ATProto side is up: 503. */
  getOriginals?: () => Pick<OriginalAccounts, 'lookup'> | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void; error(message: string, meta?: Record<string, unknown>): void };
}

const MAX_ACCOUNTS = 50;

export function registerRemoteStarterPackRoute(app: FastifyInstance, deps: RemoteStarterPackRouteDeps): void {
  app.post('/internal/starter-packs/originals', async (req, reply) => {
    if (!bearerAuthorized(req, deps.sidecarToken)) return reply.code(401).send({ error: 'unauthorized' });
    const accounts = (req.body as { accounts?: unknown } | null | undefined)?.accounts;
    if (!Array.isArray(accounts) || accounts.length === 0 || accounts.length > MAX_ACCOUNTS
      || !accounts.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 2_048)) {
      return reply.code(400).send({ error: 'invalid_request', message: `accounts must hold 1 to ${MAX_ACCOUNTS} actor URLs or DIDs` });
    }
    const originals = deps.getOriginals?.();
    if (!originals) return reply.code(503).send({ error: 'unavailable', retryable: true });
    try {
      const found = await originals.lookup(accounts);
      return reply.code(200).send({ originals: Object.fromEntries(found.originals), copies: Object.fromEntries(found.copies), members: Object.fromEntries(found.members), unknown: found.unknown });
    } catch (error) {
      deps.logger?.error('Bridged accounts could not be looked up', { error: error instanceof Error ? error.message : String(error) });
      return reply.code(503).send({ error: 'unavailable', retryable: true });
    }
  });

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
