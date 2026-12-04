/**
 * Internal (ActivityPods -> sidecar) routes for ATProto blocks.
 * Authenticated with the internal bearer token (ACTIVITYPODS_TOKEN); not
 * registered at all without one.
 *
 *   POST /api/internal/atproto/blocks                { canonicalAccountId, subject }
 *        -> 200 { created, subjectDid, uri, rkey }
 *   POST /api/internal/atproto/blocks/remove         { canonicalAccountId, subject }
 *        -> 200 { deleted, subjectDid }
 *   GET  /api/internal/atproto/blocks?canonicalAccountId=
 *        -> 200 { did, blocks: [{ uri, rkey, subjectDid, createdAt }], removed: [{ subjectDid, deletedAt }] }
 *   POST /api/internal/atproto/blocks/relationships  { canonicalAccountId, dids: string[] (1..100) }
 *        -> 200 { did, relationships: { [did]: { blocking, blockedBy } } }
 *   POST /api/internal/atproto/identity/describe     { subject }
 *        -> 200 { did, handle, alsoKnownAs }
 *
 * `subject` is a DID or a handle (an at:// URI or a leading @ is accepted).
 * Errors: { error: <code>, message } with 400 InvalidRequest / InvalidSubject,
 * 404 AccountNotFound / SubjectNotFound, 409 ExternalAccount,
 * 403 AccountInactive, 502/503 IdentityUnavailable, 500 InternalServerError.
 */

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import type { AtBlockRelationship } from './AtBlockRelationService.js';
import { AtBlockWriteError, type AtBlockWriteService } from './AtBlockWriteService.js';
import { XrpcError } from '../xrpc/middleware/XrpcErrorMapper.js';

export interface AtBlockInternalRoutesOptions {
  bearerToken: string;
  writeService: Pick<AtBlockWriteService, 'block' | 'unblock' | 'list' | 'describeSubject'>;
  relations: { relationship(firstDid: string, secondDid: string): Promise<AtBlockRelationship> };
  identityRepo: { getByCanonicalAccountId(id: string): Promise<IdentityBinding | null> };
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

const MAX_RELATIONSHIP_DIDS = 100;

function bodyOf(req: FastifyRequest): Record<string, unknown> {
  if (typeof req.body === 'string') {
    try {
      const parsed = JSON.parse(req.body);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function registerAtBlockInternalRoutes(app: FastifyInstance, options: AtBlockInternalRoutesOptions): void {
  if (!options.bearerToken) return;
  const expected = Buffer.from(`Bearer ${options.bearerToken}`);
  const authorized = (req: FastifyRequest): boolean => {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const provided = Buffer.from(header);
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  };

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AtBlockWriteError) {
      return reply.status(error.status).send({ error: error.code, message: error.message });
    }
    if (error instanceof XrpcError) {
      return reply.status(error.status).send({ error: error.error, message: error.message });
    }
    options.logger?.warn('[at-blocks] internal block request failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return reply.status(500).send({ error: 'InternalServerError', message: 'The block request failed' });
  };

  const guarded = (
    handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
  ) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (!authorized(req)) {
      return reply.status(401).send({ error: 'AuthenticationRequired', message: 'Internal authentication required' });
    }
    reply.header('cache-control', 'no-store');
    try {
      return await handler(req, reply);
    } catch (error) {
      return fail(reply, error);
    }
  };

  app.post('/api/internal/atproto/blocks', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const result = await options.writeService.block(stringField(body['canonicalAccountId']), stringField(body['subject']));
    return reply.status(200).send(result);
  }));

  app.post('/api/internal/atproto/blocks/remove', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const result = await options.writeService.unblock(stringField(body['canonicalAccountId']), stringField(body['subject']));
    return reply.status(200).send(result);
  }));

  app.get('/api/internal/atproto/blocks', guarded(async (req, reply) => {
    const query = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
    const result = await options.writeService.list(stringField(query['canonicalAccountId']));
    return reply.status(200).send(result);
  }));

  app.post('/api/internal/atproto/blocks/relationships', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const canonicalAccountId = stringField(body['canonicalAccountId']);
    const dids = Array.isArray(body['dids']) ? [...new Set(body['dids'].map(stringField))] : [];
    if (!canonicalAccountId || dids.length === 0 || dids.length > MAX_RELATIONSHIP_DIDS) {
      return reply.status(400).send({
        error: 'InvalidRequest',
        message: `canonicalAccountId and 1 to ${MAX_RELATIONSHIP_DIDS} dids are required`,
      });
    }
    const binding = await options.identityRepo.getByCanonicalAccountId(canonicalAccountId);
    if (!binding?.atprotoDid) {
      return reply.status(404).send({ error: 'AccountNotFound', message: 'No ATProto account is bound to this account' });
    }
    const relationships: Record<string, AtBlockRelationship> = {};
    for (const did of dids) {
      relationships[did] = isValidDid(did)
        ? await options.relations.relationship(binding.atprotoDid, did)
        : { blocking: false, blockedBy: false };
    }
    return reply.status(200).send({ did: binding.atprotoDid, relationships });
  }));

  app.post('/api/internal/atproto/identity/describe', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const result = await options.writeService.describeSubject(stringField(body['subject']));
    return reply.status(200).send(result);
  }));
}
