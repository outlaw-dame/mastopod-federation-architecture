/**
 * com.atproto.identity PLC methods for accounts hosted here, as Bluesky's
 * reference PDS serves them (packages/pds/src/api/com/atproto/identity/), so
 * that standard tools work: `goat account plc request-token`,
 * `goat account plc add-rotation-key [--first] --token <code> <did:key>`,
 * `goat account plc sign|submit|recommended` and `goat account migrate`.
 *
 *   POST /xrpc/com.atproto.identity.requestPlcOperationSignature        -> (no body)
 *   POST /xrpc/com.atproto.identity.signPlcOperation
 *        { token?, rotationKeys?, alsoKnownAs?, verificationMethods?, services? } -> { operation }
 *   POST /xrpc/com.atproto.identity.submitPlcOperation  { operation }   -> (no body)
 *   POST /xrpc/com.atproto.identity.updateHandle  { handle }                -> (no body)
 *   GET  /xrpc/com.atproto.identity.getRecommendedDidCredentials
 *        -> { rotationKeys?, alsoKnownAs?, verificationMethods?, services? }
 *
 * Who may call them, as the reference PDS decides it:
 *  - requestPlcOperationSignature and signPlcOperation need a full-access
 *    session: a legacy session made with the account password (an app
 *    password is refused: 400 InvalidToken "Bad token scope"), or an OAuth
 *    token with the identity permission (`identity:*`; otherwise 403
 *    ScopeMissingError);
 *  - submitPlcOperation takes any legacy session, app passwords included, and
 *    an OAuth token with `identity:*`;
 *  - updateHandle ("I have my own domain" in Bluesky's app) takes any legacy
 *    session, and an OAuth token with `identity:handle` or `identity:*`;
 *  - getRecommendedDidCredentials takes any authenticated session.
 *
 * The work is ActivityPods' (services/atproto-plc-identity.service.mts): it
 * holds the provider's rotation key, mails the code, checks it, signs only an
 * allowlisted change and submits through its PLC submitter. This module calls
 * its internal routes with ACTIVITYPODS_TOKEN, for the session's own account
 * and DID, and maps its answers to XRPC errors. The code and the operation are
 * never logged.
 */

import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import { isSecureOrTrustedInternalUrl } from '../../utils/internalAuthority.js';

export const AT_PLC_IDENTITY_POST_ROUTES = [
  '/xrpc/com.atproto.identity.requestPlcOperationSignature',
  '/xrpc/com.atproto.identity.signPlcOperation',
  '/xrpc/com.atproto.identity.submitPlcOperation',
  '/xrpc/com.atproto.identity.updateHandle',
] as const;

export const AT_PLC_IDENTITY_GET_ROUTES = [
  '/xrpc/com.atproto.identity.getRecommendedDidCredentials',
] as const;

export const AT_POD_PLC_IDENTITY_PATH = '/api/internal/atproto-identity/plc';

/** The OAuth permissions that grant the identity methods (atproto permission spec: identity:* ). */
const IDENTITY_SCOPES = new Set(['identity:*', 'identity?attr=*']);
/** Those that grant a change of handle alone. */
const HANDLE_SCOPES = new Set([...IDENTITY_SCOPES, 'identity:handle', 'identity?attr=handle']);

export interface AtPlcIdentityResult {
  status: number;
  /** undefined: an empty 200 (a procedure with no output). */
  body?: unknown;
}

/** An answer of the ActivityPods internal route. */
export interface AtPodPlcAnswer {
  status: number;
  body: Record<string, unknown>;
}

/** The last part of the internal route's path. */
export type AtPodPlcMethod =
  | 'request-signature'
  | 'sign'
  | 'submit'
  | 'recommended'
  | 'update-handle'
  // The account's own state (AtAccountServerXrpc).
  | 'account-status'
  | 'activate'
  | 'deactivate';

export interface AtPodPlcIdentityClient {
  call(
    method: AtPodPlcMethod,
    payload: Record<string, unknown>,
  ): Promise<AtPodPlcAnswer>;
}

export interface HttpAtPodPlcIdentityClientConfig {
  activityPodsBaseUrl: string;
  bearerToken: string;
  /** Signing reads the PLC directory and mailing waits for SMTP: allow for both. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpAtPodPlcIdentityClient implements AtPodPlcIdentityClient {
  private readonly base: URL;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(private readonly config: HttpAtPodPlcIdentityClientConfig) {
    if (!config.bearerToken.trim()) throw new Error('HttpAtPodPlcIdentityClient requires a non-empty bearer token');
    this.base = new URL(config.activityPodsBaseUrl);
    if (!isSecureOrTrustedInternalUrl(this.base)) {
      throw new Error('HttpAtPodPlcIdentityClient requires https unless ActivityPods is a trusted internal host');
    }
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async call(
    method: AtPodPlcMethod,
    payload: Record<string, unknown>,
  ): Promise<AtPodPlcAnswer> {
    const response = await this.fetchImpl(new URL(`${AT_POD_PLC_IDENTITY_PATH}/${method}`, this.base).toString(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${this.config.bearerToken}`,
      },
      body: JSON.stringify(payload),
      // The body may carry the mailed code: neither it nor the internal token goes on to a redirect target.
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text().catch(() => '');
    let body: Record<string, unknown> = {};
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
    return { status: response.status, body };
  }
}

const HEADERS = { 'cache-control': 'no-store' };

/** Error names this PDS passes through as they are (the reference PDS's own). */
const PASSED_THROUGH_ERRORS = new Set(['InvalidToken', 'ExpiredToken']);

/**
 * ActivityPods' own server-side refusals whose message tells the user what to do. Any other 5xx message (an
 * unexpected exception's, which may name hosts, services or connection strings) is replaced with a generic one.
 */
const USER_FACING_SERVER_ERRORS = new Set([
  'MAIL_UNAVAILABLE',
  'ATPROTO_PLC_SUBMISSION_DISABLED',
  'PLC_DIRECTORY_UNAVAILABLE',
  'PLC_AUDIT_LOG_INVALID',
  'ATPROTO_HANDLE_NOT_PROVEN',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function xrpcError(status: number, error: string, message: string): AtPlcIdentityResult {
  return { status, body: { error, message } };
}

export class AtPlcIdentityXrpc {
  public readonly headers = HEADERS;

  public constructor(
    private readonly deps: {
      pod: AtPodPlcIdentityClient;
      /** The account's status here. A takedown is known here alone, so it is checked before ActivityPods is asked. */
      accountStatus?: (did: string) => Promise<string | null>;
      logger?: { warn(message: string, meta?: Record<string, unknown>): void };
    },
  ) {}

  async handle(path: string, input: unknown, session: AtSessionContext): Promise<AtPlcIdentityResult> {
    if ((await this.deps.accountStatus?.(session.did)) === 'suspended') {
      return xrpcError(400, 'AccountTakedown', 'This account was taken down by its server');
    }
    const caller = { canonicalAccountId: session.canonicalAccountId, did: session.did };
    switch (path) {
      case '/xrpc/com.atproto.identity.requestPlcOperationSignature': {
        const refused = this.requireFullAccess(session);
        if (refused) return refused;
        return this.forward('request-signature', caller, () => ({ status: 200 }));
      }
      case '/xrpc/com.atproto.identity.signPlcOperation': {
        const refused = this.requireFullAccess(session);
        if (refused) return refused;
        const body = this.signInput(input);
        if ('error' in body) return xrpcError(400, 'InvalidRequest', body.error);
        return this.forward('sign', { ...caller, ...body.value }, (answer) =>
          isPlainObject(answer['operation'])
            ? { status: 200, body: { operation: answer['operation'] } }
            : xrpcError(502, 'UpstreamFailure', 'The PLC operation could not be signed'),
        );
      }
      case '/xrpc/com.atproto.identity.submitPlcOperation': {
        const refused = this.requireIdentityPermission(session);
        if (refused) return refused;
        if (!isPlainObject(input) || !isPlainObject(input['operation'])) {
          return xrpcError(400, 'InvalidRequest', 'Input must have the property "operation"');
        }
        return this.forward('submit', { ...caller, operation: input['operation'] }, () => ({ status: 200 }));
      }
      case '/xrpc/com.atproto.identity.updateHandle': {
        if (session.oauthScopes && !session.oauthScopes.some((scope) => HANDLE_SCOPES.has(scope))) {
          return xrpcError(403, 'ScopeMissingError', 'Missing required scope "identity:handle"');
        }
        const handle = isPlainObject(input) ? input['handle'] : undefined;
        if (typeof handle !== 'string' || !handle || handle.length > 253) {
          return xrpcError(400, 'InvalidRequest', 'Input must have the property "handle"');
        }
        return this.forward('update-handle', { ...caller, handle }, () => ({ status: 200 }));
      }
      case '/xrpc/com.atproto.identity.getRecommendedDidCredentials':
        return this.forward('recommended', caller, (answer) => ({
          status: 200,
          body: Object.fromEntries(
            ['rotationKeys', 'alsoKnownAs', 'verificationMethods', 'services']
              .filter((key) => answer[key] !== undefined)
              .map((key) => [key, answer[key]]),
          ),
        }));
      default:
        return xrpcError(501, 'MethodNotImplemented', 'Method not implemented');
    }
  }

  /** requestPlcOperationSignature and signPlcOperation: the account password, or OAuth with identity:*. */
  private requireFullAccess(session: AtSessionContext): AtPlcIdentityResult | null {
    if (session.oauthScopes) return this.requireIdentityPermission(session);
    if (session.scope !== 'full') return xrpcError(400, 'InvalidToken', 'Bad token scope');
    return null;
  }

  /** submitPlcOperation: any legacy session; an OAuth token needs identity:*. */
  private requireIdentityPermission(session: AtSessionContext): AtPlcIdentityResult | null {
    if (!session.oauthScopes) return null;
    if (session.oauthScopes.some((scope) => IDENTITY_SCOPES.has(scope))) return null;
    return xrpcError(403, 'ScopeMissingError', 'Missing required scope "identity:*"');
  }

  /** The lexicon's input: each field optional; token a string, rotationKeys and alsoKnownAs string arrays. */
  private signInput(input: unknown): { value: Record<string, unknown> } | { error: string } {
    const body = input === undefined || input === null ? {} : input;
    if (!isPlainObject(body)) return { error: 'Input must be an object' };
    const value: Record<string, unknown> = {};
    const token = body['token'];
    if (token !== undefined && token !== null) {
      if (typeof token !== 'string') return { error: 'Input/token must be a string' };
      value['token'] = token;
    }
    for (const field of ['rotationKeys', 'alsoKnownAs']) {
      const list = body[field];
      if (list === undefined || list === null) continue;
      if (!Array.isArray(list) || !list.every((item) => typeof item === 'string')) {
        return { error: `Input/${field} must be an array of strings` };
      }
      value[field] = list;
    }
    for (const field of ['verificationMethods', 'services']) {
      if (body[field] !== undefined && body[field] !== null) value[field] = body[field];
    }
    return { value };
  }

  private forward(
    method: AtPodPlcMethod,
    payload: Record<string, unknown>,
    onSuccess: (answer: Record<string, unknown>) => AtPlcIdentityResult,
  ): Promise<AtPlcIdentityResult> {
    return callPodIdentity(this.deps, method, payload, onSuccess);
  }
}

/** One call to ActivityPods' identity routes, its refusal answered as an XRPC error. */
export async function callPodIdentity(
  deps: { pod: AtPodPlcIdentityClient; logger?: { warn(message: string, meta?: Record<string, unknown>): void } },
  method: AtPodPlcMethod,
  payload: Record<string, unknown>,
  onSuccess: (answer: Record<string, unknown>) => AtPlcIdentityResult | Promise<AtPlcIdentityResult>,
): Promise<AtPlcIdentityResult> {
  let answer: AtPodPlcAnswer;
  try {
    answer = await deps.pod.call(method, payload);
  } catch (error) {
    deps.logger?.warn('[at-plc-identity] ActivityPods could not be reached', {
      method,
      error: error instanceof Error ? error.name : 'Error',
    });
    return xrpcError(502, 'UpstreamFailure', 'The identity service could not be reached');
  }
  if (answer.status >= 200 && answer.status < 300) return onSuccess(answer.body);
  return mapPodError(deps.logger, method, answer);
}

/** ActivityPods answers Moleculer errors: { name, message, code, type }. */
function mapPodError(
  logger: { warn(message: string, meta?: Record<string, unknown>): void } | undefined,
  method: string,
  answer: AtPodPlcAnswer,
): AtPlcIdentityResult {
  const type = typeof answer.body['type'] === 'string' ? answer.body['type'] : '';
  const message =
    typeof answer.body['message'] === 'string' && answer.body['message'].length <= 500
      ? answer.body['message']
      : 'The request was refused';
  if (PASSED_THROUGH_ERRORS.has(type)) return xrpcError(400, type, message);
  if (answer.status === 429) return xrpcError(429, 'RateLimitExceeded', message);
  if (answer.status === 401) {
    // Our internal token was refused: an operator problem, not the user's.
    logger?.warn('[at-plc-identity] ActivityPods refused the internal token', { method });
    return xrpcError(502, 'UpstreamFailure', 'The identity service refused this host');
  }
  if (answer.status >= 400 && answer.status < 500) return xrpcError(400, 'InvalidRequest', message);
  logger?.warn('[at-plc-identity] ActivityPods failed', { method, status: answer.status, type });
  return xrpcError(
    502,
    'UpstreamFailure',
    USER_FACING_SERVER_ERRORS.has(type) ? message : 'The identity service failed; try again later',
  );
}
