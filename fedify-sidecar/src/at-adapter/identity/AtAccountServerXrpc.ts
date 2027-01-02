/**
 * The com.atproto.server methods with which an account leaves for another server, as Bluesky's reference PDS serves
 * them, so that standard tools work (`goat account migrate`, and the steps of https://atproto.com/guides/account-migration):
 *
 *   GET  /xrpc/com.atproto.server.getServiceAuth       ?aud&lxm&exp  -> { token }
 *   GET  /xrpc/com.atproto.server.getSession           -> { did, handle, email?, emailConfirmed?, active, status? }
 *   GET  /xrpc/com.atproto.server.checkAccountStatus   -> what is kept here, and whether the DID names this server
 *   POST /xrpc/com.atproto.server.deactivateAccount    { deleteAfter? }  -> (no body)
 *   POST /xrpc/com.atproto.server.activateAccount      -> (no body)
 *
 * The rest of a move is elsewhere: sync.getRepo, sync.listBlobs and sync.getBlob, actor.getPreferences, and the
 * identity's change (AtPlcIdentityXrpc).
 *
 *  - getServiceAuth gives a token for one method only: createAccount at the new server, which proves there that the
 *    account's owner asks for it. By itself it changes nothing about the identity. Tokens for other services are made
 *    where a call is passed on (AtChatProxy).
 *  - Turning the account off or on, and that token, need the account password (an app password is refused) or an OAuth
 *    token with the permission.
 *  - An account that is off publishes nothing on ATProto and its repository is not public; its Pod, its fediverse
 *    profile and everything in them stay as they are. It can be turned on again as long as the DID names this server.
 *    Nothing is deleted here: `deleteAfter` is a wish the lexicon lets a server ignore.
 */
import { ScopePermissions } from '@atproto/oauth-scopes';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import { callPodIdentity, xrpcError, type AtPlcIdentityResult, type AtPodPlcIdentityClient } from './AtPlcIdentityXrpc.js';

const PREFIX = '/xrpc/com.atproto.server.';
export const AT_ACCOUNT_SERVER_GET_ROUTES = [
  `${PREFIX}getServiceAuth`,
  `${PREFIX}getSession`,
  `${PREFIX}checkAccountStatus`,
] as const;
export const AT_ACCOUNT_SERVER_POST_ROUTES = [`${PREFIX}activateAccount`, `${PREFIX}deactivateAccount`] as const;
/** These check an OAuth token's permissions themselves. */
export const AT_ACCOUNT_SERVER_ROUTES: ReadonlySet<string> = new Set([
  ...AT_ACCOUNT_SERVER_GET_ROUTES,
  ...AT_ACCOUNT_SERVER_POST_ROUTES,
]);

const CREATE_ACCOUNT = 'com.atproto.server.createAccount';
/** A server's own DID: a bare did:web (host only) or did:plc. */
const SERVER_DID = /^(did:web:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|did:plc:[a-z2-7]{24})$/;
const MAX_TOKEN_SECONDS = 60 * 60;
const MISSING_PAGES = 50;

export interface AtAccountServerXrpcDeps {
  pod: AtPodPlcIdentityClient;
  identityRepo: Pick<IdentityBindingRepository, 'getByAtprotoDid'>;
  signServiceAuth: (req: {
    canonicalAccountId: string;
    did: string;
    aud: string;
    lxm: string;
    exp?: number;
  }) => Promise<{ token: string }>;
  /** Takes over what ActivityPods now says about the account, before the answer goes out. */
  syncAccount: (canonicalAccountId: string) => Promise<unknown>;
  blobs?: Pick<AtBlobLifecycle, 'listMissingBlobs'>;
  preferenceCount?: (did: string) => Promise<number>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0);

export class AtAccountServerXrpc {
  public readonly headers = { 'cache-control': 'no-store' };

  public constructor(private readonly deps: AtAccountServerXrpcDeps) {}

  async handle(path: string, input: Record<string, unknown>, session: AtSessionContext): Promise<AtPlcIdentityResult> {
    const binding = await this.deps.identityRepo.getByAtprotoDid(session.did);
    if (!binding || binding.canonicalAccountId !== session.canonicalAccountId) {
      return xrpcError(400, 'AccountNotFound', 'This account is not hosted here');
    }
    if (binding.status === 'suspended') {
      return xrpcError(400, 'AccountTakedown', 'This account was taken down by its server');
    }
    const caller = { canonicalAccountId: session.canonicalAccountId, did: session.did };
    switch (path) {
      case `${PREFIX}getServiceAuth`:
        if (binding.status !== 'active') {
          return xrpcError(400, 'AccountDeactivated', 'This account is turned off here; activate it first');
        }
        return this.serviceAuth(input, session);
      case `${PREFIX}getSession`:
        return {
          status: 200,
          body: {
            did: session.did,
            handle: binding.atprotoHandle ?? session.handle,
            ...(await this.emailOf(session, caller)),
            active: binding.status === 'active',
            ...(binding.status === 'active' ? {} : { status: binding.status }),
          },
        };
      case `${PREFIX}checkAccountStatus`:
        return callPodIdentity(this.deps, 'account-status', caller, async (answer) => {
          const expectedBlobs = count(answer['expectedBlobs']);
          const missing = expectedBlobs > 0 ? await this.missingBlobs(session.did) : 0;
          return {
            status: 200,
            body: {
              activated: binding.status === 'active',
              validDid: answer['validDid'] === true,
              repoCommit: typeof answer['repoCommit'] === 'string' ? answer['repoCommit'] : '',
              repoRev: typeof answer['repoRev'] === 'string' ? answer['repoRev'] : '',
              repoBlocks: count(answer['repoBlocks']),
              indexedRecords: count(answer['indexedRecords']),
              privateStateValues: (await this.deps.preferenceCount?.(session.did)) ?? 0,
              expectedBlobs,
              importedBlobs: Math.max(0, expectedBlobs - missing),
            },
          };
        });
      case `${PREFIX}activateAccount`:
      case `${PREFIX}deactivateAccount`: {
        const refused = this.requireManage(session);
        if (refused) return refused;
        const deleteAfter = input['deleteAfter'];
        if (deleteAfter !== undefined && (typeof deleteAfter !== 'string' || Number.isNaN(Date.parse(deleteAfter)))) {
          return xrpcError(400, 'InvalidRequest', 'Input/deleteAfter must be a datetime');
        }
        const method = path === `${PREFIX}activateAccount` ? 'activate' : 'deactivate';
        return callPodIdentity(this.deps, method, caller, async () => {
          try {
            await this.deps.syncAccount(session.canonicalAccountId);
          } catch (error) {
            this.deps.logger?.warn('[at-account] the account changed, but its new state was not read yet', {
              method,
              error: error instanceof Error ? error.name : 'Error',
            });
            // Every step may be repeated: better asked again than answered as done while writes still go through.
            return xrpcError(502, 'UpstreamFailure', 'The account is being changed; try again');
          }
          return { status: 200 };
        });
      }
      default:
        return xrpcError(501, 'MethodNotImplemented', 'Method not implemented');
    }
  }

  private async serviceAuth(input: Record<string, unknown>, session: AtSessionContext): Promise<AtPlcIdentityResult> {
    const { aud, lxm, exp: asked } = input;
    if (typeof aud !== 'string' || !SERVER_DID.test(aud)) {
      return xrpcError(400, 'InvalidRequest', 'aud must be the DID of a server');
    }
    if (lxm !== CREATE_ACCOUNT) {
      return xrpcError(400, 'InvalidRequest', `This server gives tokens only for lxm=${CREATE_ACCOUNT}`);
    }
    if (session.oauthScopes) {
      if (!session.oauthScopes.includes('atproto') || !new ScopePermissions(session.oauthScopes).allowsRpc({ aud, lxm })) {
        return xrpcError(403, 'ScopeMissingError', `Missing required scope "rpc:${CREATE_ACCOUNT}?aud=*"`);
      }
    } else if (session.scope !== 'full') {
      return xrpcError(400, 'InvalidRequest', `Insufficient access to request a service auth token for ${CREATE_ACCOUNT}`);
    }
    let exp: number | undefined;
    if (asked !== undefined) {
      exp = typeof asked === 'string' && /^\d{1,12}$/.test(asked) ? Number(asked) : Number.NaN;
      const left = exp - Math.floor((this.deps.now ?? Date.now)() / 1000);
      if (!Number.isSafeInteger(exp) || left <= 0) return xrpcError(400, 'BadExpiration', 'expiration is in past');
      if (left > MAX_TOKEN_SECONDS) {
        return xrpcError(400, 'BadExpiration', 'cannot request a token with an expiration more than an hour in the future');
      }
    }
    try {
      const { token } = await this.deps.signServiceAuth({
        canonicalAccountId: session.canonicalAccountId,
        did: session.did,
        aud,
        lxm,
        ...(exp === undefined ? {} : { exp }),
      });
      return { status: 200, body: { token } };
    } catch (error) {
      this.deps.logger?.warn('[at-account] a service token could not be signed', {
        error: error instanceof Error ? error.name : 'Error',
      });
      return xrpcError(502, 'UpstreamFailure', 'The token could not be signed; try again later');
    }
  }

  /** The reference PDS: the account password, or OAuth with account:status?action=manage. */
  private requireManage(session: AtSessionContext): AtPlcIdentityResult | null {
    if (!session.oauthScopes) return session.scope === 'full' ? null : xrpcError(400, 'InvalidToken', 'Bad token scope');
    const allowed =
      session.oauthScopes.includes('atproto') &&
      new ScopePermissions(session.oauthScopes).allowsAccount({ attr: 'status', action: 'manage' });
    return allowed ? null : xrpcError(403, 'ScopeMissingError', 'Missing required scope "account:status?action=manage"');
  }

  /**
   * The address is the account's own business: an app password or a narrower token does not read it. Apps ask for the
   * session often, and work without the address, so this is all they ask ActivityPods for.
   */
  private async emailOf(session: AtSessionContext, caller: { canonicalAccountId: string; did: string }) {
    if (!this.mayReadEmail(session)) return {};
    try {
      const { status, body } = await this.deps.pod.call('account-status', { ...caller, emailOnly: true });
      return status === 200 && typeof body['email'] === 'string'
        ? { email: body['email'], emailConfirmed: body['emailConfirmed'] === true }
        : {};
    } catch {
      return {};
    }
  }

  private mayReadEmail(session: AtSessionContext): boolean {
    if (!session.oauthScopes) return session.scope === 'full';
    return new ScopePermissions(session.oauthScopes).allowsAccount({ attr: 'email', action: 'read' });
  }

  private async missingBlobs(did: string): Promise<number> {
    if (!this.deps.blobs) return 0;
    const cids = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MISSING_PAGES; page += 1) {
      const found = await this.deps.blobs.listMissingBlobs(did, { limit: 1000, ...(cursor ? { cursor } : {}) });
      for (const { cid } of found.blobs) cids.add(cid);
      cursor = found.cursor;
      if (!cursor) break;
    }
    return cids.size;
  }
}
