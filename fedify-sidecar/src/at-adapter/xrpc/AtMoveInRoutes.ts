/**
 * What an account that moves here from another ATProto server brings besides its repository. Its Pod runs the move
 * (activity-pods, atproto-move-in): it fetches from the old server and sends here what this service keeps.
 *
 *   POST /api/internal/atproto/move-in/blobs        {did, blobs: [{cid, recordUris}]} -> {missing: [cid]}
 *        The blobs the imported records name; the answer is the ones still to be sent. Once the account is active, it
 *        only answers: the account's own writes say from then on which record names which blob.
 *   PUT  /api/internal/atproto/move-in/blob         ?did&cid   the blob's exact bytes, with its media type
 *   POST /api/internal/atproto/move-in/preferences  {did, preferences}
 *   POST /api/internal/atproto/move-in/finished     {canonicalAccountId, mediaArrived?}   the account is active now:
 *        its preferences are announced, and its old posts go to its fediverse profile (OldPostsPublisher).
 *        mediaArrived: said again, since pictures that were missing are here now
 *   POST /api/internal/atproto/move-in/forget       {did}   the move was called off: drop its blobs and preferences
 *
 * All take the Pod's bearer token. Every step may be repeated. `preferences` and `forget` are refused once the account
 * is active here: from then on its apps own its preferences, and its blobs belong to live records. Missing blobs may
 * still be sent then, since some may only become available later.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { bearerAuthorized } from '../../discovery/routes.js';
import { BlobRejectedError } from '../blob/AtBlobStore.js';
import { BlobLifecycleError, type AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import { sha256HexFromRawBlobCid } from '../blob/BlobCid.js';
import { BlobBodyTooLargeError, withSpooledBlob } from '../blob/SpooledBlob.js';
import { AtPreferencesError, type AtActorPreferencesService } from '../blocks/AtActorPreferencesService.js';
import { isRepoDid, PodRepoError, type PodRepoStatus } from '../repo/PodRepoClient.js';

const PREFIX = '/api/internal/atproto/move-in';
const MAX_BLOBS = 1_000;
const MAX_URI_LENGTH = 2_048;
const JSON_LIMIT = 8 * 1024 * 1024;

export interface AtMoveInRouteDeps {
  token: string;
  blobs: Pick<AtBlobLifecycle, 'linkImported' | 'putImported' | 'dropAccount'>;
  preferences: Pick<AtActorPreferencesService, 'importPreferences' | 'announceImported'>;
  repoStatus: (did: string) => Promise<PodRepoStatus>;
  maxBlobBytes: number;
  /** Puts the account's old posts on its fediverse profile, in the background. */
  addOldPosts?: (canonicalAccountId: string, options?: { mediaArrived?: boolean }) => Promise<void>;
  logger?: { error: (meta: object, message: string) => void };
}

class MoveInRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const invalid = (message: string) => new MoveInRequestError(400, 'InvalidRequest', message);

/** The JSON object of a request; this server hands some JSON bodies on as text. */
function bodyOf(body: unknown): Record<string, unknown> {
  try {
    const value: unknown = typeof body === 'string' ? JSON.parse(body) : body;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function blobsOf(value: unknown, did: string): Array<{ cid: string; recordUris: string[] }> {
  if (!Array.isArray(value) || value.length > MAX_BLOBS) throw invalid(`blobs must be a list of at most ${MAX_BLOBS}`);
  const prefix = `at://${did}/`;
  return value.map((item) => {
    const { cid, recordUris } = bodyOf(item);
    if (typeof cid !== 'string' || !cid || cid.length > 256) throw invalid('each blob needs its CID');
    if (
      !Array.isArray(recordUris) ||
      recordUris.length === 0 ||
      !recordUris.every((uri) => typeof uri === 'string' && uri.length <= MAX_URI_LENGTH && uri.startsWith(prefix))
    ) {
      throw invalid("each blob needs the account's records that name it");
    }
    return { cid, recordUris: recordUris as string[] };
  });
}

export function registerAtMoveInRoutes(app: FastifyInstance, deps: AtMoveInRouteDeps): void {
  /** The DID of a request, if its repository is here. */
  const hosted = async (did: unknown, { inactiveOnly = false } = {}): Promise<{ did: string; active: boolean }> => {
    if (!isRepoDid(did)) throw invalid('did is required');
    const status = await deps.repoStatus(did);
    if (inactiveOnly && status.active) throw new MoveInRequestError(409, 'AlreadyActive', 'The account is active here');
    return { did, active: status.active };
  };

  const answer =
    (work: (request: FastifyRequest) => Promise<object>) => async (request: FastifyRequest, reply: FastifyReply) => {
      void reply.header('cache-control', 'no-store');
      if (!bearerAuthorized(request, deps.token)) return reply.status(401).send({ error: 'Unauthorized' });
      try {
        return await reply.status(200).send(await work(request));
      } catch (error) {
        if (error instanceof MoveInRequestError || error instanceof AtPreferencesError) {
          return reply.status(error.status).send({ error: error.code, message: error.message });
        }
        if (error instanceof PodRepoError) {
          return reply.status(error.status).send({ error: error.error, message: error.message });
        }
        if (error instanceof BlobBodyTooLargeError) {
          return reply.status(413).send({ error: 'TooLarge', message: error.message });
        }
        // The blob can't be taken in, whenever it is sent: the Pod lists it and goes on.
        if (error instanceof BlobRejectedError || error instanceof BlobLifecycleError) {
          return reply.status(422).send({ error: error.code, message: error.message });
        }
        deps.logger?.error({ error: error instanceof Error ? error.message : String(error) }, 'A step of an account move failed');
        return reply.status(502).send({ error: 'UpstreamFailure', message: 'The step could not be finished' });
      }
    };

  app.post(`${PREFIX}/blobs`, { bodyLimit: JSON_LIMIT }, answer(async (request) => {
    const body = bodyOf(request.body);
    const { did, active } = await hosted(body['did']);
    const blobs = blobsOf(body['blobs'], did);
    // A CID that is no blob's (raw, SHA-256) can never be held: it stays missing, and does not stop the others.
    const odd = blobs.filter(({ cid }) => !sha256HexFromRawBlobCid(cid)).map(({ cid }) => cid);
    const missing = await deps.blobs.linkImported(did, blobs.filter(({ cid }) => !odd.includes(cid)), { live: active });
    return { missing: [...missing, ...odd] };
  }));

  app.post(`${PREFIX}/preferences`, { bodyLimit: 1024 * 1024 }, answer(async (request) => {
    const body = bodyOf(request.body);
    const { did } = await hosted(body['did'], { inactiveOnly: true });
    return deps.preferences.importPreferences(did, body['preferences']);
  }));

  app.post(`${PREFIX}/finished`, answer(async (request) => {
    const { canonicalAccountId, mediaArrived } = bodyOf(request.body);
    if (typeof canonicalAccountId !== 'string') throw invalid('canonicalAccountId is required');
    await deps.addOldPosts?.(canonicalAccountId, { mediaArrived: mediaArrived === true });
    await deps.preferences.announceImported(canonicalAccountId);
    return { ok: true };
  }));

  app.post(`${PREFIX}/forget`, answer(async (request) => {
    const { did } = await hosted(bodyOf(request.body)['did'], { inactiveOnly: true });
    await deps.blobs.dropAccount(did);
    await deps.preferences.importPreferences(did, []);
    return { ok: true };
  }));

  void app.register(async (scope) => {
    // The body is the blob, whatever its media type: it is streamed to disk, never held whole in memory.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    scope.put(`${PREFIX}/blob`, answer(async (request) => {
      const query = request.query as Record<string, unknown>;
      const { did } = await hosted(query['did']);
      const { cid } = query;
      if (typeof cid !== 'string' || !sha256HexFromRawBlobCid(cid)) throw invalid('cid is required');
      if (!(request.body instanceof Readable)) throw invalid('Request body is required');
      const mimeType = String(request.headers['content-type'] || 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
      await withSpooledBlob(request.body, deps.maxBlobBytes, (blob) => deps.blobs.putImported(did, cid, blob, mimeType));
      return { cid };
    }));
  });
}
