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
 *
 * OAuth never yields `full` (account-management) access here. Granular
 * permission scopes (repo:, blob:, rpc:, ...) are not implemented yet, so a
 * token carrying only those is refused rather than over-granted.
 */
export function splitOAuthScope(scope: unknown): string[] {
  if (typeof scope !== 'string') return [];
  return scope.split(/\s+/g).map((item) => item.trim()).filter(Boolean);
}

export function resolveOAuthPdsAccess(
  scopeList: readonly string[],
): AtSessionContext['scope'] | null {
  if (!scopeList.includes('atproto')) return null;
  if (scopeList.includes('transition:generic')) return 'app_password_restricted';
  return null;
}
