/**
 * V6.5 Phase 4: AT XRPC Server
 *
 * Owns HTTP server setup, route registration under /xrpc/*, content
 * negotiation, common security headers, and error mapping.
 *
 * Public endpoints (unauthenticated, per ATProto spec):
 *   GET  /xrpc/com.atproto.sync.getRepo
 *   GET  /xrpc/com.atproto.sync.getLatestCommit
 *   GET  /xrpc/com.atproto.sync.getBlob
 *   GET  /xrpc/com.atproto.sync.listRepos
 *   GET  /xrpc/com.atproto.sync.getRepoStatus
 *   GET  /xrpc/com.atproto.sync.getRecord
 *   GET  /xrpc/com.atproto.repo.getRecord
 *   GET  /xrpc/com.atproto.repo.listRecords
 *   GET  /xrpc/com.atproto.identity.resolveHandle
 *   WS   /xrpc/com.atproto.sync.subscribeRepos
 *
 * Security hardening:
 *   - All responses include standard security headers (X-Content-Type-Options,
 *     X-Frame-Options, Referrer-Policy, Permissions-Policy).
 *   - CORS is restricted to the configured origin list; wildcard is only
 *     used for the public read endpoints as required by the ATProto spec.
 *   - Write/mutation endpoints are NOT registered here (Phase 4 scope).
 *   - Rate limiting is noted as a TODO; implement at the reverse-proxy layer
 *     (nginx/Caddy) or via a middleware library before production deployment.
 *
 * This module does not contain any repo logic.  All business logic is
 * delegated to the injected route handlers.
 *
 * Ref: https://atproto.com/specs/xrpc
 */

import type { Readable } from 'node:stream';
import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import { SyncListBlobsRoute } from './routes/SyncListBlobsRoute.js';
import { RepoUploadBlobRoute } from './routes/RepoUploadBlobRoute.js';
import { RepoListMissingBlobsRoute } from './routes/RepoListMissingBlobsRoute.js';
import type { AtAccountStatus } from './routes/SyncGetBlobRoute.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';
import { PodRepoRecordReader, type AtRecordReader } from '../repo/AtRecordReader.js';
import type { PodRepoClient } from '../repo/PodRepoClient.js';
import type { AtprotoRepositoryReadiness } from '../repo/AtprotoRepositoryReadiness.js';
import { AT_BLOB_MAX_BYTES, type AtBlobStore } from '../blob/AtBlobStore.js';
import { HandleResolutionReader } from '../identity/HandleResolutionReader.js';
import { AtFirehoseSubscriptionManager } from '../firehose/AtFirehoseSubscriptionManager.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import { SyncGetRepoRoute } from './routes/SyncGetRepoRoute.js';
import { SyncGetLatestCommitRoute } from './routes/SyncGetLatestCommitRoute.js';
import { SyncGetBlobRoute } from './routes/SyncGetBlobRoute.js';
import { SyncListReposRoute } from './routes/SyncListReposRoute.js';
import { SyncGetRepoStatusRoute } from './routes/SyncGetRepoStatusRoute.js';
import { SyncGetRecordRoute } from './routes/SyncGetRecordRoute.js';
import { RepoGetRecordRoute } from './routes/RepoGetRecordRoute.js';
import { RepoListRecordsRoute } from './routes/RepoListRecordsRoute.js';
import { IdentityResolveHandleRoute, type OutsideHandleLookup } from './routes/IdentityResolveHandleRoute.js';
import { SubscribeReposRoute } from './routes/SubscribeReposRoute.js';
import { PodRepoRevLookup } from './middleware/AtRepoRevHeader.js';
import { mapToXrpcError, XrpcErrors } from './middleware/XrpcErrorMapper.js';
// Phase 7: authenticated write + session routes
import {
  ServerDescribeServerRoute,
  type ServerDescribeServerConfig,
} from './routes/ServerDescribeServerRoute.js';
import { ServerCreateSessionRoute } from './routes/ServerCreateSessionRoute.js';
import { ServerRefreshSessionRoute } from './routes/ServerRefreshSessionRoute.js';
import { RepoCreateRecordRoute } from './routes/RepoCreateRecordRoute.js';
import { RepoApplyWritesRoute } from './routes/RepoApplyWritesRoute.js';
import { RepoPutRecordRoute } from './routes/RepoPutRecordRoute.js';
import { RepoDeleteRecordRoute } from './routes/RepoDeleteRecordRoute.js';
import { RepoDescribeRepoRoute, type DidDocumentLookup } from './routes/RepoDescribeRepoRoute.js';
import type { AtSessionService, AtAccountResolver, AtPasswordVerifier } from '../auth/AtSessionTypes.js';
import type { AtWriteGateway } from '../writes/AtWriteTypes.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';

// ---------------------------------------------------------------------------
// Dependency injection interface
// ---------------------------------------------------------------------------

export interface AtXrpcServerDeps {
  /** The Pod repository service: every hosted repository's records, head and CAR come from it. */
  podRepo: PodRepoClient;
  /** Fails repository reads closed (503) while the repository service is not ready. */
  repoReadiness?: Pick<AtprotoRepositoryReadiness, 'assertReady'>;
  /** Override of the record reader (default: read from podRepo). */
  recordReader?: AtRecordReader;
  blobStore?: AtBlobStore;
  /** Blob lifecycle (temporary vs referenced, takedowns); enables uploadBlob and the blob listing routes. */
  blobLifecycle?: AtBlobLifecycle;
  /** Account status for blob serving; suspended, taken-down and deactivated repos serve no blobs. */
  accountStatus?: (did: string) => Promise<AtAccountStatus | null>;
  /** getBlob: the public copy of a referenced image or video, answered with a 307 (AT_BLOB_GETBLOB_REDIRECT). */
  blobPublicUrl?: (cid: string, mimeType: string) => Promise<string | null>;
  blobRedirectToPublicCopy?: boolean;
  /** uploadBlob size cap (bytes). */
  uploadBlobMaxBytes?: number;
  /** Refuse uploads that carry location metadata (default true). */
  rejectLocationMetadata?: boolean;
  handleResolutionReader: HandleResolutionReader;
  /** Looks up handles of accounts that aren't here. */
  lookUpOutsideHandle?: OutsideHandleLookup;
  firehoseSubscriptions: AtFirehoseSubscriptionManager;
  /** Optional: enables handleIsCorrect round-trip in describeRepo */
  identityRepo?: IdentityBindingRepository;
  /** Optional: the account's resolved DID document, for describeRepo's didDoc (verificationMethod, service). */
  didDocumentLookup?: DidDocumentLookup;
  // Phase 7: write + session deps (optional — omit to disable write endpoints)
  serverConfig?: ServerDescribeServerConfig;
  sessionService?: AtSessionService;
  accountResolver?: AtAccountResolver;
  passwordVerifier?: AtPasswordVerifier;
  writeGateway?: AtWriteGateway;
}

// ---------------------------------------------------------------------------
// Server interface
// ---------------------------------------------------------------------------

export interface AtXrpcServer {
  start(): Promise<void>;
  stop(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Security headers applied to every HTTP response
// ---------------------------------------------------------------------------

/** Reads of an account's own content, which stop being public when it is turned off (getBlob and listBlobs: in their routes). */
export const ACCOUNT_CONTENT_ROUTES: ReadonlySet<string> = new Set([
  '/xrpc/com.atproto.sync.getRepo',
  '/xrpc/com.atproto.sync.getLatestCommit',
  '/xrpc/com.atproto.sync.getRecord',
  '/xrpc/com.atproto.repo.getRecord',
  '/xrpc/com.atproto.repo.listRecords',
  '/xrpc/com.atproto.repo.describeRepo',
]);

/** Routes answered from the Pod repository service. */
const REPO_READ_ROUTES = new Set([
  '/xrpc/com.atproto.sync.getRepo',
  '/xrpc/com.atproto.sync.getLatestCommit',
  '/xrpc/com.atproto.repo.getRecord',
  '/xrpc/com.atproto.repo.listRecords',
  '/xrpc/com.atproto.repo.describeRepo',
  '/xrpc/com.atproto.sync.listRepos',
  '/xrpc/com.atproto.sync.getRepoStatus',
  '/xrpc/com.atproto.sync.getRecord',
]);

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()'
};

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class DefaultAtXrpcServer implements AtXrpcServer {
  private readonly getRepoRoute: SyncGetRepoRoute;
  private readonly getLatestCommitRoute: SyncGetLatestCommitRoute;
  private readonly getBlobRoute: SyncGetBlobRoute | null;
  private readonly listReposRoute: SyncListReposRoute;
  private readonly getRepoStatusRoute: SyncGetRepoStatusRoute;
  private readonly syncGetRecordRoute: SyncGetRecordRoute;
  private readonly listBlobsRoute: SyncListBlobsRoute | null;
  private readonly uploadBlobRoute: RepoUploadBlobRoute | null;
  private readonly listMissingBlobsRoute: RepoListMissingBlobsRoute | null;
  private readonly getRecordRoute: RepoGetRecordRoute;
  private readonly listRecordsRoute: RepoListRecordsRoute;
  private readonly resolveHandleRoute: IdentityResolveHandleRoute;
  private readonly subscribeReposRoute: SubscribeReposRoute;
  // Phase 7 routes (null when Phase 7 deps not provided)
  private readonly describeServerRoute: ServerDescribeServerRoute | null;
  private readonly createSessionRoute: ServerCreateSessionRoute | null;
  private readonly refreshSessionRoute: ServerRefreshSessionRoute | null;
  private readonly createRecordRoute: RepoCreateRecordRoute | null;
  private readonly applyWritesRoute: RepoApplyWritesRoute | null;
  private readonly putRecordRoute: RepoPutRecordRoute | null;
  private readonly deleteRecordRoute: RepoDeleteRecordRoute | null;
  private readonly describeRepoRoute: RepoDescribeRepoRoute | null;

  constructor(private readonly deps: AtXrpcServerDeps) {
    const revLookup = new PodRepoRevLookup(deps.podRepo);
    const recordReader = deps.recordReader ?? new PodRepoRecordReader(deps.handleResolutionReader, deps.podRepo);

    this.getRepoRoute = new SyncGetRepoRoute({
      podRepo: deps.podRepo,
      handleResolutionReader: deps.handleResolutionReader,
      identityRepo: deps.identityRepo,
    });

    this.getLatestCommitRoute = new SyncGetLatestCommitRoute(
      deps.podRepo,
      deps.handleResolutionReader,
      deps.identityRepo
    );

    this.listReposRoute = new SyncListReposRoute(deps.podRepo);
    this.getRepoStatusRoute = new SyncGetRepoStatusRoute(deps.podRepo, deps.identityRepo);
    this.syncGetRecordRoute = new SyncGetRecordRoute(deps.podRepo, deps.identityRepo);

    this.getBlobRoute = deps.blobStore
      ? new SyncGetBlobRoute({
          blobStore: deps.blobStore,
          handleResolutionReader: deps.handleResolutionReader,
          ...(deps.blobLifecycle ? { blobLifecycle: deps.blobLifecycle } : {}),
          ...(deps.accountStatus ? { accountStatus: deps.accountStatus } : {}),
          ...(deps.blobPublicUrl ? { publicUrl: deps.blobPublicUrl } : {}),
          ...(deps.blobRedirectToPublicCopy !== undefined ? { redirectToPublicCopy: deps.blobRedirectToPublicCopy } : {}),
        })
      : null;

    this.listBlobsRoute = deps.blobLifecycle
      ? new SyncListBlobsRoute({
          blobLifecycle: deps.blobLifecycle,
          handleResolutionReader: deps.handleResolutionReader,
          ...(deps.accountStatus ? { accountStatus: deps.accountStatus } : {}),
        })
      : null;

    this.uploadBlobRoute = deps.blobLifecycle
      ? new RepoUploadBlobRoute({
          blobLifecycle: deps.blobLifecycle,
          maxBytes: deps.uploadBlobMaxBytes ?? AT_BLOB_MAX_BYTES,
          rejectLocationMetadata: deps.rejectLocationMetadata ?? true,
          isExternalAccount: async (auth) => {
            const binding = deps.identityRepo ? await deps.identityRepo.getByCanonicalAccountId(auth.canonicalAccountId) : null;
            return Boolean(binding && isExternalAtprotoBinding(binding));
          },
        })
      : null;

    this.listMissingBlobsRoute = deps.blobLifecycle
      ? new RepoListMissingBlobsRoute({ blobLifecycle: deps.blobLifecycle })
      : null;

    this.getRecordRoute = new RepoGetRecordRoute(
      recordReader,
      deps.handleResolutionReader,
      revLookup,
      deps.identityRepo
    );

    this.listRecordsRoute = new RepoListRecordsRoute(
      recordReader,
      deps.handleResolutionReader,
      revLookup,
      deps.identityRepo
    );

    this.resolveHandleRoute = new IdentityResolveHandleRoute(
      deps.handleResolutionReader,
      deps.lookUpOutsideHandle,
    );

    this.subscribeReposRoute = new SubscribeReposRoute(
      deps.firehoseSubscriptions
    );

    // Phase 7: wire write/session routes when all deps are present
    this.describeServerRoute = deps.serverConfig
      ? new ServerDescribeServerRoute(deps.serverConfig)
      : null;

    this.createSessionRoute =
      deps.sessionService
        ? new ServerCreateSessionRoute(deps.sessionService)
        : null;

    this.refreshSessionRoute =
      deps.sessionService
        ? new ServerRefreshSessionRoute(deps.sessionService)
        : null;

    this.createRecordRoute = deps.writeGateway
      ? new RepoCreateRecordRoute(
          deps.writeGateway,
          deps.identityRepo
        )
      : null;

    this.applyWritesRoute = deps.writeGateway
      ? new RepoApplyWritesRoute(
          deps.writeGateway,
          deps.identityRepo
        )
      : null;

    this.putRecordRoute = deps.writeGateway
      ? new RepoPutRecordRoute(
          deps.writeGateway,
          deps.identityRepo
        )
      : null;

    this.deleteRecordRoute = deps.writeGateway
      ? new RepoDeleteRecordRoute(
          deps.writeGateway,
          deps.identityRepo
        )
      : null;

    this.describeRepoRoute = new RepoDescribeRepoRoute(
      deps.podRepo,
      deps.handleResolutionReader,
      deps.identityRepo,
      deps.didDocumentLookup
    );
  }

  async start(): Promise<void> {
    // Transport is owned by AtXrpcFastifyBridge, which mounts routes directly
    // onto the Fastify instance.  This lifecycle method intentionally does nothing.
  }

  async stop(): Promise<void> {
    // No transport-level teardown needed; Fastify handles graceful shutdown.
  }

  // ---------------------------------------------------------------------------
  // Request dispatch (transport-agnostic, usable in tests)
  // ---------------------------------------------------------------------------

  async handleRequest(
    method: string,
    path: string,
    query: Record<string, string | undefined>,
    clientIp?: string,
    options: { head?: boolean; viewerDid?: string } = {}
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    try {
      // TODO (Phase 5): Implement rate limiting middleware here.
      // E.g., check rateLimitStore.increment(clientIp, path)
      // If exceeded, throw XrpcErrors.rateLimitExceeded()
      
      let result: { status?: number; headers: Record<string, string>; body: any };
      const did = query["did"] as string | undefined;
      const since = query["since"] as string | undefined;
      const cid = query["cid"] as string | undefined;
      const repo = query["repo"] as string | undefined;
      const collection = query["collection"] as string | undefined;
      const rkey = query["rkey"] as string | undefined;
      const cursor = query["cursor"] as string | undefined;
      const reverse = query["reverse"] as string | undefined;
      const handle = query["handle"] as string | undefined;
      const limitValue = query["limit"] as string | undefined;

      if (method === 'GET' && REPO_READ_ROUTES.has(path)) {
        // Fail closed while the repository service is not ready.
        await this.deps.repoReadiness?.assertReady();
      }

      // What an account that is turned off keeps here is its owner's alone: they may still fetch it, for example
      // pictures their new server did not get. getRepoStatus stays open: it says that the account is off.
      // Only the parameter the route reads counts, whatever else the request names.
      const named = (path.startsWith('/xrpc/com.atproto.repo.') ? repo : did)?.trim();
      const owner = named !== undefined && named === options.viewerDid;
      // An account this server took down shows its content to no one, its owner included.
      if (method === 'GET' && named?.startsWith('did:') && ACCOUNT_CONTENT_ROUTES.has(path)) {
        const status = await this.deps.accountStatus?.(named);
        if (status === 'suspended') throw XrpcErrors.repoSuspended(named);
        if (status === 'deactivated' && !owner) throw XrpcErrors.repoDeactivated(named);
      }

      if (method === 'GET' && path === '/xrpc/com.atproto.sync.getRepo') {
        result = await this.getRepoRoute.handle(did as string, since);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.sync.getLatestCommit') {
        result = await this.getLatestCommitRoute.handle(did as string);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.sync.listRepos') {
        result = await this.listReposRoute.handle(limitValue, cursor);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.sync.getRepoStatus') {
        result = await this.getRepoStatusRoute.handle(did);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.sync.getRecord') {
        result = await this.syncGetRecordRoute.handle(did, collection, rkey);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.sync.getBlob') {
        if (!this.getBlobRoute) {
          return {
            status: 501,
            headers: { ...SECURITY_HEADERS },
            body: { error: 'MethodNotImplemented', message: 'Blob reads are not configured' }
          };
        }
        result = await this.getBlobRoute.handle(did as string, cid as string, { head: options.head === true, owner });

      } else if (method === 'GET' && path === '/xrpc/com.atproto.sync.listBlobs') {
        if (!this.listBlobsRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Blob listing not configured' } };
        }
        result = await this.listBlobsRoute.handle(did, cursor, limitValue, { owner });

      } else if (method === 'GET' && path === '/xrpc/com.atproto.repo.getRecord') {
        result = await this.getRecordRoute.handle(
          repo as string,
          collection as string,
          rkey as string,
          cid
        );

      } else if (method === 'GET' && path === '/xrpc/com.atproto.repo.listRecords') {
        const limit = limitValue ? parseInt(limitValue, 10) : undefined;
        result = await this.listRecordsRoute.handle(
          repo as string,
          collection as string,
          limit,
          cursor,
          reverse === 'true'
        );

      } else if (method === 'GET' && path === '/xrpc/com.atproto.identity.resolveHandle') {
        result = await this.resolveHandleRoute.handle(handle as string);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.server.describeServer') {
        if (!this.describeServerRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'describeServer not configured' } };
        }
        result = await this.describeServerRoute.handle();

      } else if (method === 'GET' && path === '/xrpc/com.atproto.repo.describeRepo') {
        result = await this.describeRepoRoute!.handle(repo as string);

      } else {
        return {
          status: 501,
          headers: { ...SECURITY_HEADERS },
          body: { error: 'MethodNotImplemented', message: 'Route not found' }
        };
      }

      return {
        status: result.status ?? 200,
        headers: { ...SECURITY_HEADERS, ...result.headers },
        body: result.body
      };

    } catch (err) {
      const mapped = mapToXrpcError(err);
      return {
        status: mapped.status,
        headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json' },
        body: mapped.body
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 7: Authenticated request dispatch
  // Caller is responsible for extracting the bearer token and resolving the
  // AtSessionContext before calling this method.
  // ---------------------------------------------------------------------------

  async handleAuthenticatedRequest(
    method: string,
    path: string,
    body: Record<string, unknown> | undefined,
    auth: AtSessionContext
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    try {
      let result: { headers: Record<string, string>; body: any };

      if (method === 'POST' && path === '/xrpc/com.atproto.repo.createRecord') {
        if (!this.createRecordRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Write endpoints not configured' } };
        }
        result = await this.createRecordRoute.handle(body, auth);

      } else if (method === 'POST' && path === '/xrpc/com.atproto.repo.applyWrites') {
        if (!this.applyWritesRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Write endpoints not configured' } };
        }
        result = await this.applyWritesRoute.handle(body, auth);

      } else if (method === 'POST' && path === '/xrpc/com.atproto.repo.putRecord') {
        if (!this.putRecordRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Write endpoints not configured' } };
        }
        result = await this.putRecordRoute.handle(body, auth);

      } else if (method === 'GET' && path === '/xrpc/com.atproto.repo.listMissingBlobs') {
        if (!this.listMissingBlobsRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Blob listing not configured' } };
        }
        const query = (body ?? {}) as Record<string, unknown>;
        result = await this.listMissingBlobsRoute.handle(
          {
            ...(typeof query['cursor'] === 'string' ? { cursor: query['cursor'] } : {}),
            ...(typeof query['limit'] === 'string' ? { limit: query['limit'] } : {}),
          },
          auth
        );

      } else if (method === 'POST' && path === '/xrpc/com.atproto.repo.deleteRecord') {
        if (!this.deleteRecordRoute) {
          return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Write endpoints not configured' } };
        }
        result = await this.deleteRecordRoute.handle(body, auth);

      } else {
        return {
          status: 501,
          headers: { ...SECURITY_HEADERS },
          body: { error: 'MethodNotImplemented', message: 'Route not found' }
        };
      }

      return {
        status: 200,
        headers: { ...SECURITY_HEADERS, ...result.headers },
        body: result.body
      };

    } catch (err) {
      const mapped = mapToXrpcError(err);
      return {
        status: mapped.status,
        headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json' },
        body: mapped.body
      };
    }
  }

  /** com.atproto.repo.uploadBlob: the raw body is the blob. */
  async handleUploadBlob(
    body: Readable | undefined,
    contentType: string | undefined,
    auth: AtSessionContext,
    contentLength?: number
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    if (!this.uploadBlobRoute) {
      return { status: 501, headers: { ...SECURITY_HEADERS }, body: { error: 'MethodNotImplemented', message: 'Blob uploads not configured' } };
    }
    try {
      const result = await this.uploadBlobRoute.handle(body, contentType, auth, contentLength);
      return { status: 200, headers: { ...SECURITY_HEADERS, ...result.headers }, body: result.body };
    } catch (err) {
      const mapped = mapToXrpcError(err);
      return { status: mapped.status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json' }, body: mapped.body };
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 7: Unauthenticated session creation (special case: no auth token yet)
  // ---------------------------------------------------------------------------

  async handleCreateSession(
    body: Record<string, unknown> | undefined
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    try {
      if (!this.createSessionRoute) {
        return {
          status: 501,
          headers: { ...SECURITY_HEADERS },
          body: { error: 'MethodNotImplemented', message: 'Session endpoints not configured' }
        };
      }
      const result = await this.createSessionRoute.handle(body);
      return {
        status: 200,
        headers: { ...SECURITY_HEADERS, ...result.headers },
        body: result.body
      };
    } catch (err) {
      const mapped = mapToXrpcError(err);
      return {
        status: mapped.status,
        headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json' },
        body: mapped.body
      };
    }
  }

  async handleRefreshSession(
    authorizationHeader: string | undefined
  ): Promise<{ status: number; headers: Record<string, string>; body: any }> {
    try {
      if (!this.refreshSessionRoute) {
        return {
          status: 501,
          headers: { ...SECURITY_HEADERS },
          body: { error: 'MethodNotImplemented', message: 'Session endpoints not configured' }
        };
      }
      const result = await this.refreshSessionRoute.handle(authorizationHeader);
      return {
        status: 200,
        headers: { ...SECURITY_HEADERS, ...result.headers },
        body: result.body
      };
    } catch (err) {
      const mapped = mapToXrpcError(err);
      return {
        status: mapped.status,
        headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json' },
        body: mapped.body
      };
    }
  }

  /**
   * Handle an incoming WebSocket connection for subscribeRepos.
   * The caller is responsible for providing the send/close callbacks that
   * wrap the actual WebSocket object.
   */
  async handleWebSocketConnection(
    connectionId: string,
    rawCursor: string | undefined,
    sendFn: (data: Uint8Array) => Promise<void>,
    closeFn: (code?: number, reason?: string) => Promise<void>,
    bufferedAmountFn?: () => number
  ): Promise<void> {
    await this.subscribeReposRoute.handleConnection(
      connectionId,
      rawCursor,
      sendFn,
      closeFn,
      bufferedAmountFn
    );
  }

  async handleWebSocketDisconnection(connectionId: string): Promise<void> {
    await this.subscribeReposRoute.handleDisconnection(connectionId);
  }
}
