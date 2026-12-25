import { ScopePermissions } from '@atproto/oauth-scopes';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';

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
 * OAuth never yields `full` (account-management) access here. Other granular
 * permission scopes (repo:, blob:, rpc:, ...) are not implemented yet, so a
 * token carrying only those is refused rather than over-granted.
 */

export const OAUTH_IDENTITY_SCOPES: ReadonlySet<string> = new Set(['identity:*', 'identity?attr=*']);

/** The PLC identity methods an identity-scoped token may call. */
export const OAUTH_IDENTITY_ROUTES: ReadonlySet<string> = new Set([
  '/xrpc/com.atproto.identity.requestPlcOperationSignature',
  '/xrpc/com.atproto.identity.signPlcOperation',
  '/xrpc/com.atproto.identity.submitPlcOperation',
  '/xrpc/com.atproto.identity.getRecommendedDidCredentials',
]);

export function splitOAuthScope(scope: unknown): string[] {
  if (typeof scope !== 'string') return [];
  return scope.split(/\s+/g).map((item) => item.trim()).filter(Boolean);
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

export function resolveOAuthPdsAccess(
  scopeList: readonly string[],
): AtSessionContext['scope'] | null {
  if (!scopeList.includes('atproto')) return null;
  if (scopeList.includes('transition:generic')) return 'app_password_restricted';
  // Identity-only: a session that oauthScopesAllowRoute confines to the PLC identity methods.
  if (hasIdentityScope(scopeList)) return 'app_password_restricted';
  // Space-only: a session that oauthScopesAllowRoute confines to the space methods.
  if (hasSpaceScope(scopeList)) return 'app_password_restricted';
  return null;
}

/**
 * Whether an OAuth session with these scopes may call the XRPC route at `path`
 * (no query string). `transition:generic` reaches every PDS route it governs;
 * an identity-only token reaches the PLC identity methods only.
 */
export function oauthScopesAllowRoute(scopeList: readonly string[], path: string, contentType?: string): boolean {
  if (resolveOAuthPdsAccess(scopeList) === null) return false;
  if (scopeList.includes('transition:generic')) return true;
  if (isOAuthSpaceRoute(path) && hasSpaceScope(scopeList)) return true;
  // A space app uploads its records' blobs as any app does, under a blob: grant for that type (the reference PDS's
  // uploadBlob check). Unreferenced uploads stay private and are swept; space records keep theirs private.
  if (path === '/xrpc/com.atproto.repo.uploadBlob' && hasSpaceScope(scopeList)) {
    const mime = (contentType ?? '').split(';', 1)[0]!.trim().toLowerCase();
    return mime !== '' && new ScopePermissions(scopeList).allowsBlob({ mime });
  }
  return OAUTH_IDENTITY_ROUTES.has(path);
}
