/**
 * V6.5 Phase 4: XRPC Error Mapper
 *
 * Maps internal errors to stable, spec-compliant XRPC HTTP responses.
 *
 * ATProto XRPC errors follow the shape:
 *   { "error": "<ErrorName>", "message": "<human-readable>" }
 *
 * Error names are taken from the Lexicon error vocabulary where possible.
 * Internal stack traces and implementation details are NEVER forwarded to
 * the caller — all 5xx responses return a generic message.
 *
 * Ref: https://atproto.com/specs/xrpc
 */

import { BlobLifecycleError } from '../../blob/AtBlobLifecycle.js';
import { BlobRejectedError } from '../../blob/AtBlobStore.js';
import { AtprotoRepositoryNotReadyError } from '../../repo/AtprotoRepositoryReadiness.js';

// ---------------------------------------------------------------------------
// Typed XRPC error
// ---------------------------------------------------------------------------

export type XrpcErrorName =
  | 'InvalidRequest'
  | 'NotFound'
  | 'RepoNotFound'
  | 'RecordNotFound'
  | 'BlobNotFound'
  | 'HandleNotFound'
  | 'InvalidDid'
  | 'InvalidHandle'
  | 'InvalidCursor'
  | 'InvalidCollection'
  | 'InvalidRkey'
  | 'RepoDeactivated'
  | 'RepoTakendown'
  | 'RepoSuspended'
  | 'InvalidMimeType'
  | 'InvalidSize'
  | 'BlobTooLarge'
  | 'PayloadTooLarge'
  | 'RateLimitExceeded'
  | 'UnsupportedAlgorithm'
  | 'InternalServerError'
  | 'ServiceUnavailable'
  // Phase 7: auth + write errors
  | 'AuthRequired'
  | 'ExpiredToken'
  | 'Forbidden'
  | 'UnsupportedCollection'
  | 'WriteNotAllowed'
  | 'WriteTimeout'
  | 'InvalidSwap'
  // Block enforcement (names as in app.bsky.feed.getAuthorFeed's errors)
  | 'BlockedActor'
  | 'BlockedByActor';

export class XrpcError extends Error {
  constructor(
    public readonly status: number,
    public readonly error: XrpcErrorName,
    message: string
  ) {
    super(message);
    this.name = 'XrpcError';
    // Preserve prototype chain in compiled JS
    Object.setPrototypeOf(this, XrpcError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Convenience factories
// ---------------------------------------------------------------------------

export const XrpcErrors = {
  invalidRequest: (msg: string) => new XrpcError(400, 'InvalidRequest', msg),
  invalidDid: (did: string) => new XrpcError(400, 'InvalidDid', `Invalid DID format: ${did}`),
  invalidHandle: (handle: string) => new XrpcError(400, 'InvalidHandle', `Invalid handle format: ${handle}`),
  invalidCursor: (cursor: string) => new XrpcError(400, 'InvalidCursor', `Invalid cursor: ${cursor}`),
  invalidCollection: (col: string) => new XrpcError(400, 'InvalidCollection', `Invalid collection NSID: ${col}`),
  invalidRkey: (rkey: string) => new XrpcError(400, 'InvalidRkey', `Invalid rkey: ${rkey}`),
  repoNotFound: (did: string) => new XrpcError(404, 'RepoNotFound', `Repo not found: ${did}`),
  recordNotFound: (uri: string) => new XrpcError(404, 'RecordNotFound', `Record not found: ${uri}`),
  blobNotFound: (cid: string) => new XrpcError(404, 'BlobNotFound', `Blob not found: ${cid}`),
  handleNotFound: (handle: string) => new XrpcError(404, 'HandleNotFound', `Handle not found: ${handle}`),
  repoDeactivated: (did: string) => new XrpcError(400, 'RepoDeactivated', `Repo is deactivated: ${did}`),
  repoTakendown: (did: string) => new XrpcError(400, 'RepoTakendown', `Repo is taken down: ${did}`),
  repoSuspended: (did: string) => new XrpcError(400, 'RepoSuspended', `Repo is suspended: ${did}`),
  invalidMimeType: (msg: string) => new XrpcError(400, 'InvalidMimeType', msg),
  invalidSize: (msg: string) => new XrpcError(400, 'InvalidSize', msg),
  payloadTooLarge: (msg: string) => new XrpcError(413, 'PayloadTooLarge', msg),
  internal: () => new XrpcError(500, 'InternalServerError', 'An unexpected error occurred'),
  // Phase 7: auth + write errors
  authRequired: (msg = 'Authentication required') => new XrpcError(401, 'AuthRequired', msg),
  forbidden: (msg: string) => new XrpcError(403, 'Forbidden', msg),
  unsupportedCollection: (col: string) => new XrpcError(400, 'UnsupportedCollection', `Collection not supported: ${col}`),
  writeNotAllowed: (msg: string) => new XrpcError(403, 'WriteNotAllowed', msg),
  writeTimeout: () => new XrpcError(503, 'WriteTimeout', 'Write result not available; retry the request'),
  invalidSwap: (msg: string) => new XrpcError(400, 'InvalidSwap', msg),
  /** The author blocked the account being interacted with. */
  blockedActor: (msg: string) => new XrpcError(400, 'BlockedActor', msg),
  /** The account being interacted with blocked the author. */
  blockedByActor: (msg: string) => new XrpcError(400, 'BlockedByActor', msg),
  /**
   * Linking outside ATProto accounts (repo kept on another PDS, writes proxied
   * through this server) is retired. A binding that is still external at
   * runtime is refused until the operator detaches or migrates it.
   */
  linkedAccountUnsupported: () =>
    new XrpcError(
      400,
      'InvalidRequest',
      'Linked accounts are no longer supported; migrate the account into this server'
    ),
  /** Refresh of a session left over from retired linking: ExpiredToken makes clients drop it. */
  linkedAccountSessionEnded: () =>
    new XrpcError(
      400,
      'ExpiredToken',
      'Linked accounts are no longer supported; migrate the account into this server'
    ),
} as const;

// ---------------------------------------------------------------------------
// Mapper
// ---------------------------------------------------------------------------

export interface XrpcErrorResponse {
  status: number;
  body: { error: string; message: string };
}

export function mapToXrpcError(err: unknown): XrpcErrorResponse {
  if (err instanceof XrpcError) {
    return {
      status: err.status,
      body: { error: err.error, message: err.message }
    };
  }

  // Blob lifecycle and byte-store refusals carry stable, client-safe codes.
  if (err instanceof BlobLifecycleError) {
    const error = err.code === 'BlobTakendown' ? 'InvalidRequest' : err.code;
    return { status: 400, body: { error, message: err.message } };
  }
  if (err instanceof BlobRejectedError) {
    if (err.code === 'TooLarge') return { status: 413, body: { error: 'PayloadTooLarge', message: err.message } };
    if (err.code === 'UnsupportedMediaType') return { status: 400, body: { error: 'InvalidMimeType', message: err.message } };
    return { status: 400, body: { error: 'InvalidRequest', message: err.message } };
  }

  // Only the specific production mock-repository fence maps to this
  // stable 503. Do NOT trust an arbitrary object's statusCode/code fields:
  // other internal errors must still fail closed as generic 500s.
  // The wire response never exposes the legacy mock's storage details.
  if (err instanceof AtprotoRepositoryNotReadyError) {
    return {
      status: 503,
      body: {
        error: 'ServiceUnavailable',
        message: 'Signed repository storage is not available'
      }
    };
  }

  // Log the real error internally (in production this would go to a structured
  // logger, never to the response body).
  if (process.env['NODE_ENV'] !== 'test') {
    console.error('[XrpcErrorMapper] Unhandled internal error:', err);
  }

  return {
    status: 500,
    body: { error: 'InternalServerError', message: 'An unexpected error occurred' }
  };
}
