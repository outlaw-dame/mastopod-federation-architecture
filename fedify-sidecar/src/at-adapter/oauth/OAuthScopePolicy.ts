import { BlobPermission, RepoPermission, RpcPermission, ScopePermissions } from '@atproto/oauth-scopes';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import { AT_PRIVATE_STATE_GET_ROUTES, AT_PRIVATE_STATE_POST_ROUTES } from '../blocks/AtPrivateStateXrpc.js';
import { AT_NOTIFICATION_GET_ROUTES, AT_NOTIFICATION_POST_ROUTES } from '../notifications/AtNotificationXrpc.js';
import { XrpcError } from '../xrpc/middleware/XrpcErrorMapper.js';
import { oauthScopesAllowServiceCall, serviceCallOfRoute } from '../xrpc/AtChatProxy.js';

/**
 * Maps ATProto OAuth scopes to the PDS access level of a session.
 *
 * Per https://atproto.com/specs/oauth:
 *   - `atproto` is required for every atproto OAuth session, but on its own
 *     grants no access to atproto-specific PDS resources.
 *   - `transition:generic` grants broad PDS permissions "equivalent to the
 *     previous App Password authorization level" (records, blobs,
 *     preferences, service proxying), and excludes account management.
 *   - `identity:*` / `identity?attr=*` grant the PLC identity methods and
 *     nothing else; oauthScopesAllowRoute keeps such a token on those routes.
 *
 *   - `space:` grants reach the com.atproto.space and memberspace methods,
 *     which check each grant against the space and the operation
 *     (spaces/SpaceGrants); `transition:generic` grants nothing in spaces.
 *
 *   - `repo:` grants reach the four repo write methods, which check every
 *     record's collection and action (assertOAuthRepoWrite) before writing.
 *   - `blob:` grants reach uploadBlob for the media types they name.
 *   - `rpc:` grants reach the app.bsky and chat.bsky methods and the report method they name, for the
 *     service they name (the atproto-proxy header, or this server's default; for
 *     a method answered here, always the default).
 *
 * Ref: https://atproto.com/specs/permission
 *
 * `include:` permission sets are replaced by the permissions they list when the
 * account grants them (OAuthScopeExpander), so a token holds only concrete
 * scopes; one left in a token opens nothing.
 *
 *   - `identity:handle` / `identity?attr=handle` grant a change of handle.
 *
 * OAuth never yields `full` (account-management) access here. `account:` opens
 * nothing here: a token carrying only that is refused rather than
 * over-granted. A scope that is not well formed grants nothing.
 */

export const OAUTH_IDENTITY_SCOPES: ReadonlySet<string> = new Set(['identity:*', 'identity?attr=*']);

/** These grant a change of handle and nothing else. */
const OAUTH_HANDLE_SCOPES: ReadonlySet<string> = new Set(['identity:handle', 'identity?attr=handle']);
const UPDATE_HANDLE_ROUTE = '/xrpc/com.atproto.identity.updateHandle';

/** The PLC identity methods an identity-scoped token may call. */
export const OAUTH_IDENTITY_ROUTES: ReadonlySet<string> = new Set([
  '/xrpc/com.atproto.identity.requestPlcOperationSignature',
  '/xrpc/com.atproto.identity.signPlcOperation',
  '/xrpc/com.atproto.identity.submitPlcOperation',
  '/xrpc/com.atproto.identity.getRecommendedDidCredentials',
  UPDATE_HANDLE_ROUTE,
]);

export function splitOAuthScope(scope: unknown): string[] {
  if (typeof scope !== 'string') return [];
  return scope.split(/\s+/g).map((item) => item.trim()).filter(Boolean);
}

/** The repo write methods; each checks the records it writes against the token's `repo:` grants. */
const REPO_WRITE_ROUTES: ReadonlySet<string> = new Set([
  '/xrpc/com.atproto.repo.createRecord',
  '/xrpc/com.atproto.repo.putRecord',
  '/xrpc/com.atproto.repo.deleteRecord',
  '/xrpc/com.atproto.repo.applyWrites',
]);

/**
 * The app.bsky methods this server answers from the account's own data. The atproto-proxy header sends them nowhere,
 * so it can't choose the service an `rpc:` grant is checked against: that is always the default one.
 */
const ANSWERED_HERE: ReadonlySet<string> = new Set([
  ...AT_PRIVATE_STATE_GET_ROUTES,
  ...AT_PRIVATE_STATE_POST_ROUTES,
  ...AT_NOTIFICATION_GET_ROUTES,
  ...AT_NOTIFICATION_POST_ROUTES,
]);

/** An account has one profile, so creating it replaces the one it has: a create needs the update grant too. */
const PROFILE_COLLECTION = 'app.bsky.actor.profile';

function hasRepoGrant(scopeList: readonly string[]): boolean {
  return scopeList.some((scope) => RepoPermission.fromString(scope) !== null);
}

function hasBlobGrant(scopeList: readonly string[]): boolean {
  return scopeList.some((scope) => BlobPermission.fromString(scope) !== null);
}

function hasRpcGrant(scopeList: readonly string[]): boolean {
  return scopeList.some((scope) => RpcPermission.fromString(scope) !== null);
}

/** The XRPC methods a `space:` grant reaches (each checks the grant itself). */
export function isOAuthSpaceRoute(path: string): boolean {
  return path.startsWith('/xrpc/com.atproto.space.') || path.startsWith('/xrpc/com.atproto.memberspace.');
}

function hasSpaceScope(scopeList: readonly string[]): boolean {
  return scopeList.some((scope) => scope.startsWith('space:'));
}

function hasIdentityScope(scopeList: readonly string[]): boolean {
  return scopeList.some((scope) => OAUTH_IDENTITY_SCOPES.has(scope));
}

function hasHandleScope(scopeList: readonly string[]): boolean {
  return scopeList.some((scope) => OAUTH_HANDLE_SCOPES.has(scope));
}

export function resolveOAuthPdsAccess(
  scopeList: readonly string[],
): AtSessionContext['scope'] | null {
  if (!scopeList.includes('atproto')) return null;
  if (scopeList.includes('transition:generic')) return 'app_password_restricted';
  // Identity-only: a session that oauthScopesAllowRoute confines to the PLC identity methods.
  if (hasIdentityScope(scopeList) || hasHandleScope(scopeList)) return 'app_password_restricted';
  // Space-only: a session that oauthScopesAllowRoute confines to the space methods.
  if (hasSpaceScope(scopeList)) return 'app_password_restricted';
  // Granular: a session that oauthScopesAllowRoute confines to the methods these grants name.
  if (hasRepoGrant(scopeList) || hasBlobGrant(scopeList) || hasRpcGrant(scopeList)) return 'app_password_restricted';
  return null;
}

/**
 * Whether an OAuth session with these scopes may call the XRPC route at `path`
 * (no query string). `transition:generic` reaches every PDS route it governs;
 * any other token reaches only the methods its own grants name. `contentType`
 * is the upload's type, for `blob:`; `atprotoProxy` is the atproto-proxy
 * header, which names the service for `rpc:`.
 */
export function oauthScopesAllowRoute(
  scopeList: readonly string[],
  path: string,
  contentType?: string,
  atprotoProxy?: string,
): boolean {
  if (resolveOAuthPdsAccess(scopeList) === null) return false;
  if (scopeList.includes('transition:generic')) return true;
  if (isOAuthSpaceRoute(path) && hasSpaceScope(scopeList)) return true;
  if (REPO_WRITE_ROUTES.has(path)) return hasRepoGrant(scopeList);
  // Every app uploads under a blob: grant for that type (the reference PDS's uploadBlob check), for repo and space
  // records alike. Unreferenced uploads stay private and are swept; space records keep theirs private.
  if (path === '/xrpc/com.atproto.repo.uploadBlob') {
    const mime = (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase();
    return mime !== '' && new ScopePermissions(scopeList).allowsBlob({ mime });
  }
  if (path === UPDATE_HANDLE_ROUTE && hasHandleScope(scopeList)) return true;
  const call = serviceCallOfRoute(path, ANSWERED_HERE.has(path) ? undefined : atprotoProxy);
  if (call) return oauthScopesAllowServiceCall(scopeList, call);
  return OAUTH_IDENTITY_ROUTES.has(path) && hasIdentityScope(scopeList);
}

/**
 * Refuses a repo write unless the session may make it. A password session may; an OAuth one needs
 * `transition:generic` or a `repo:` grant for the collection and every action. Called by each write method with the
 * collection it is about to write, so the check and the write can't read the request differently.
 */
export function assertOAuthRepoWrite(
  session: Pick<AtSessionContext, 'oauthScopes'>,
  collection: string,
  actions: readonly ('create' | 'update' | 'delete')[],
): void {
  const scopes = session.oauthScopes;
  if (!scopes) return;
  if (scopes.includes('atproto') && scopes.includes('transition:generic')) return;
  const permissions = new ScopePermissions(scopes);
  const needed = collection === PROFILE_COLLECTION && actions.includes('create') ? new Set([...actions, 'update' as const]) : actions;
  for (const action of needed) {
    // The check compares names only: a collection that is not a valid NSID matches no grant but `repo:*`.
    if (scopes.includes('atproto') && permissions.allowsRepo({ collection: collection as `${string}.${string}.${string}`, action })) continue;
    throw new XrpcError(
      403,
      'ScopeMissingError',
      `Missing required scope "${RepoPermission.scopeNeededFor({ collection: collection as `${string}.${string}.${string}`, action })}"`,
    );
  }
}
