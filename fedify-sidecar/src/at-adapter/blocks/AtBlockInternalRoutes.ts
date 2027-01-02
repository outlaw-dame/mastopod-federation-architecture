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
 * Block lists (app.bsky.graph.listblock; `list` is an at:// list URI or a
 * bsky.app list link; only moderation lists are accepted):
 *   POST /api/internal/atproto/blocks/lists          { canonicalAccountId, list }
 *        -> 200 { created, listUri, uri, rkey, name }
 *   POST /api/internal/atproto/blocks/lists/remove   { canonicalAccountId, list }
 *        -> 200 { deleted, listUri }
 *   GET  /api/internal/atproto/blocks/lists?canonicalAccountId=
 *        -> 200 { did, lists: [{ uri, rkey, listUri, createdAt, name, memberCount, complete }],
 *                 removed: [{ listUri, deletedAt }] }
 *
 * Preferences of an account hosted here (app.bsky.actor.getPreferences state):
 *   GET  /api/internal/atproto/preferences?canonicalAccountId=
 *        -> 200 { did, preferences, labelers }
 *   POST /api/internal/atproto/preferences/labelers  { canonicalAccountId, labelers: DID[] }
 *        -> 200 { did, labelers, changed }   (other preferences are kept)
 *   POST /api/internal/atproto/preferences/moderation
 *        { canonicalAccountId, contentLabelPrefs: contentLabelPref[], adultContentEnabled: boolean }
 *        -> 200 { did, contentLabelPrefs, adultContentEnabled, changed }
 *        (replaces the contentLabelPref items and the adultContentPref, other preferences are kept; not announced)
 *   POST /api/internal/atproto/preferences/muted-words  { canonicalAccountId, items: mutedWord[] }
 *        -> 200 { did, mutedWords, changed }
 *        (the owner's keyword filters while they share them with other apps; [] removes the mutedWordsPref)
 *   GET  /api/internal/atproto/preferences/saved-feeds?canonicalAccountId=
 *        -> 200 { did, items: [{ id, type, value, pinned }] }   (savedFeedsPrefV2, or Bluesky's defaults)
 *   POST /api/internal/atproto/preferences/saved-feeds
 *        { canonicalAccountId, type: feed|list|timeline, value, pinned: boolean } or { ..., remove: true }
 *        -> 200 { did, items, changed }   (other preferences are kept)
 *
 * The Pod says whose blocks changed (in Settings, on either network), for Memory to apply at once:
 *   POST /api/internal/atproto/blocks/changed        { canonicalAccountIds: string[] (1..100) }
 *        -> 200 { told }   (false: no Memory is set up); 502 AppUnavailable when Memory could not be told
 *
 * Members of any Bluesky list (`list` is an at:// list URI or a bsky.app list link), for the Pod to apply a mute or
 * block list an owner subscribes to; read from the list owner's own repo (AtListMembershipResolver, cached):
 *   POST /api/internal/atproto/lists/members         { list, limit? (1..20000, default 20000) }
 *        -> 200 { listUri, name, purpose, members: DID[], memberCount, complete }
 *   members are read only for moderation lists (purpose app.bsky.graph.defs#modlist; any other list answers
 *   members: []), the list's own owner is never one, and complete is false when the read stopped at its bound or
 *   more members are known than `limit`. 404 ListNotFound, 400 InvalidList, 502 ListUnavailable.
 *
 * relationships also carry blockingByList / blockedByList (the list URI) when
 * a block list is what blocks.
 *
 * `subject` is a DID or a handle (an at:// URI or a leading @ is accepted).
 * Errors: { error: <code>, message } with 400 InvalidRequest / InvalidSubject,
 * 404 AccountNotFound / SubjectNotFound, 409 ExternalAccount,
 * 403 AccountInactive, 502/503 IdentityUnavailable, 400 InvalidList / NotAModerationList,
 * 404 ListNotFound, 502 ListUnavailable, 500 InternalServerError.
 */

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import type { AtBlockRelationship } from './AtBlockRelationService.js';
import { AtBlockWriteError, type AtBlockWriteService } from './AtBlockWriteService.js';
import { XrpcError } from '../xrpc/middleware/XrpcErrorMapper.js';
import { AtPreferencesError, type AtActorPreferencesService } from './AtActorPreferencesService.js';
import type { AtListMembership } from './AtListMembershipResolver.js';

export interface AtBlockInternalRoutesOptions {
  bearerToken: string;
  writeService: Pick<
    AtBlockWriteService,
    'block' | 'unblock' | 'list' | 'describeSubject' | 'subscribeList' | 'unsubscribeList' | 'listSubscriptions'
  >;
  relations: { relationship(firstDid: string, secondDid: string): Promise<AtBlockRelationship> };
  identityRepo: { getByCanonicalAccountId(id: string): Promise<IdentityBinding | null> };
  /** Preferences of accounts hosted here; the preferences routes are registered only with it. */
  preferences?: Pick<
    AtActorPreferencesService,
    'getForAccount' | 'setLabelers' | 'setModerationPreferences' | 'setMutedWords' | 'getSavedFeeds' | 'updateSavedFeed'
  >;
  /** Members of any list (POST /api/internal/atproto/lists/members); registered only with it. */
  listMembers?: {
    /** AtBlockWriteService.resolveListUri: an at:// URI (DID authority) for an at:// URI or a bsky.app link. */
    resolveListUri(input: unknown): Promise<string>;
    /** AtListMembershipResolver.resolve: cached, or read from the owner's repo; null when it could not be read. */
    resolve(listUri: string): Promise<AtListMembership | null>;
  };
  /** Passes on whose blocks changed; null when there is no one to tell. */
  tellBlocksChanged?: ((canonicalAccountIds: string[]) => Promise<void>) | null;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

const MAX_CHANGED_ACCOUNTS = 100;
const MAX_RELATIONSHIP_DIDS = 100;
/** Members answered for one list (the resolver reads at most 200 pages of 100 items by default). */
export const MAX_LIST_MEMBERS_ANSWERED = 20_000;
const RELATIONSHIP_CONCURRENCY = 10;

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

/** The `limit` of a members request (default and cap MAX_LIST_MEMBERS_ANSWERED), or null when malformed. */
function listMembersLimit(value: unknown): number | null {
  if (value === undefined || value === null) return MAX_LIST_MEMBERS_ANSWERED;
  const parsed = typeof value === 'string' && /^\d{1,6}$/u.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 1) return null;
  return Math.min(parsed, MAX_LIST_MEMBERS_ANSWERED);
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
    if (error instanceof AtBlockWriteError || error instanceof AtPreferencesError) {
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
    // A few at a time: an answer may need a (bounded, cached) read of a remote repo.
    for (let start = 0; start < dids.length; start += RELATIONSHIP_CONCURRENCY) {
      const chunk = dids.slice(start, start + RELATIONSHIP_CONCURRENCY);
      const answers = await Promise.all(
        chunk.map((did) =>
          isValidDid(did)
            ? options.relations.relationship(binding.atprotoDid!, did)
            : Promise.resolve({ blocking: false, blockedBy: false }),
        ),
      );
      chunk.forEach((did, index) => {
        relationships[did] = answers[index]!;
      });
    }
    return reply.status(200).send({ did: binding.atprotoDid, relationships });
  }));

  app.post('/api/internal/atproto/blocks/changed', guarded(async (req, reply) => {
    const ids = bodyOf(req)['canonicalAccountIds'];
    const accounts = Array.isArray(ids) ? [...new Set(ids.map(stringField))].filter(Boolean) : [];
    if (accounts.length === 0 || accounts.length > MAX_CHANGED_ACCOUNTS) {
      return reply.status(400).send({
        error: 'InvalidRequest',
        message: `1 to ${MAX_CHANGED_ACCOUNTS} canonicalAccountIds are required`,
      });
    }
    if (!options.tellBlocksChanged) return reply.status(200).send({ told: false });
    try {
      await options.tellBlocksChanged(accounts);
    } catch (error) {
      options.logger?.warn('[at-blocks] Memory was not told about changed blocks', {
        error: error instanceof Error ? error.message : String(error),
      });
      return reply.status(502).send({ error: 'AppUnavailable', message: 'Memory could not be told' });
    }
    return reply.status(200).send({ told: true });
  }));

  app.post('/api/internal/atproto/blocks/lists', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const result = await options.writeService.subscribeList(stringField(body['canonicalAccountId']), stringField(body['list']));
    return reply.status(200).send(result);
  }));

  app.post('/api/internal/atproto/blocks/lists/remove', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const result = await options.writeService.unsubscribeList(stringField(body['canonicalAccountId']), stringField(body['list']));
    return reply.status(200).send(result);
  }));

  app.get('/api/internal/atproto/blocks/lists', guarded(async (req, reply) => {
    const query = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
    const result = await options.writeService.listSubscriptions(stringField(query['canonicalAccountId']));
    return reply.status(200).send(result);
  }));

  if (options.listMembers) {
    const lists = options.listMembers;
    app.post('/api/internal/atproto/lists/members', guarded(async (req, reply) => {
      const body = bodyOf(req);
      const limit = listMembersLimit(body['limit']);
      if (limit === null) {
        return reply.status(400).send({
          error: 'InvalidRequest',
          message: `limit must be a whole number from 1 to ${MAX_LIST_MEMBERS_ANSWERED}`,
        });
      }
      let listUri: string;
      try {
        listUri = await lists.resolveListUri(body['list']);
      } catch (error) {
        // A handle authority that resolves to no account names no list.
        if (error instanceof AtBlockWriteError && error.code === 'SubjectNotFound') {
          return reply.status(404).send({ error: 'ListNotFound', message: error.message });
        }
        throw error;
      }
      const membership = await lists.resolve(listUri);
      if (!membership) {
        return reply.status(502).send({ error: 'ListUnavailable', message: `Could not read the list ${listUri} from its owner's repo` });
      }
      if (!membership.exists) return reply.status(404).send({ error: 'ListNotFound', message: `There is no list at ${listUri}` });
      // As for list blocks: only a moderation list has members that count, and never its own owner.
      const all = membership.isModlist ? [...membership.memberCounts.keys()].filter((did) => did !== membership.ownerDid) : [];
      const members = all.slice(0, limit);
      return reply.status(200).send({
        listUri,
        name: membership.name,
        purpose: membership.purpose,
        members,
        memberCount: all.length,
        complete: membership.complete && members.length === all.length,
      });
    }));
  }

  if (options.preferences) {
    const preferences = options.preferences;
    app.get('/api/internal/atproto/preferences', guarded(async (req, reply) => {
      const query = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
      return reply.status(200).send(await preferences.getForAccount(stringField(query['canonicalAccountId'])));
    }));

    app.post('/api/internal/atproto/preferences/labelers', guarded(async (req, reply) => {
      const body = bodyOf(req);
      const result = await preferences.setLabelers(stringField(body['canonicalAccountId']), body['labelers']);
      return reply.status(200).send(result);
    }));

    app.post('/api/internal/atproto/preferences/moderation', guarded(async (req, reply) => {
      const body = bodyOf(req);
      const { canonicalAccountId, ...settings } = body;
      const result = await preferences.setModerationPreferences(stringField(canonicalAccountId), settings);
      return reply.status(200).send(result);
    }));

    app.post('/api/internal/atproto/preferences/muted-words', guarded(async (req, reply) => {
      const body = bodyOf(req);
      const { canonicalAccountId, ...words } = body;
      const result = await preferences.setMutedWords(stringField(canonicalAccountId), words);
      return reply.status(200).send(result);
    }));

    app.get('/api/internal/atproto/preferences/saved-feeds', guarded(async (req, reply) => {
      const query = (req.query && typeof req.query === 'object' ? req.query : {}) as Record<string, unknown>;
      return reply.status(200).send(await preferences.getSavedFeeds(stringField(query['canonicalAccountId'])));
    }));

    app.post('/api/internal/atproto/preferences/saved-feeds', guarded(async (req, reply) => {
      const body = bodyOf(req);
      const { canonicalAccountId, ...change } = body;
      const result = await preferences.updateSavedFeed(stringField(canonicalAccountId), change);
      return reply.status(200).send(result);
    }));
  }

  app.post('/api/internal/atproto/identity/describe', guarded(async (req, reply) => {
    const body = bodyOf(req);
    const result = await options.writeService.describeSubject(stringField(body['subject']));
    return reply.status(200).send(result);
  }));
}
