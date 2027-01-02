/**
 * What a session may do in spaces (spaces step 5), as the reference PDS decides it
 * (pds/src/api/com/atproto/space, @atproto/oauth-scopes SpacePermission).
 *
 * - A password session reaches spaces only with full access to the account: an app password is refused, as the
 *   reference PDS's `scopes: ACCESS_FULL` refuses it.
 * - An OAuth session reaches a space only through `space:` grants. `transition:generic` grants nothing in spaces, so
 *   a token written before spaces existed never reaches one.
 *
 * A grant's `authority=self` (the default) means the account that granted it. The reference PDS writes the DID into
 * the token when it issues it; our tokens carry the scope as the client asked for it, so `self` is resolved here, to
 * the session's own DID, which the token is bound to. A bare `space:<type>` grant takes its collections from the space
 * type's lexicon when the account grants it (oauth/OAuthScopeExpander), as the reference authorization server does;
 * one still bare in a token (its grant made before that) reads but writes nothing.
 */

import { ScopeMissingError, ScopePermissions, SpacePermission } from '@atproto/oauth-scopes';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';

export type SpaceOperation =
  | { action: 'read' | 'read_self' }
  | { action: 'create' | 'update' | 'delete'; collection: string }
  | { manage: 'create' | 'update' | 'delete' };

/** A space, or a filter over spaces (`*` for any). */
export interface SpaceTargetRef {
  spaceType: string;
  authority: string;
  skey: string;
}

export class SpaceGrantError extends Error {
  public constructor(
    public readonly status: number,
    public readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

const SPACE_REF_RE = /^at:space\/(did:[a-z]+:[^/]+)\/([^/]+)\/([^/]+)$/;
const MAX_SCOPES = 256;

/** The parts of a space reference, or null when it is not one. */
export function parseSpaceTarget(space: unknown): SpaceTargetRef | null {
  if (typeof space !== 'string') return null;
  const match = SPACE_REF_RE.exec(space);
  if (!match) return null;
  return { authority: match[1] as string, spaceType: match[2] as string, skey: match[3] as string };
}

/** Whether these OAuth scopes hold at least one well-formed space grant. */
export function hasSpaceGrant(scopes: readonly string[]): boolean {
  return scopes.some((scope) => scope.startsWith('space:') && SpacePermission.fromString(scope) !== null);
}

export class SpaceGrants {
  private readonly permissions: ScopePermissions | null;

  private constructor(private readonly session: AtSessionContext) {
    const scopes = session.oauthScopes;
    if (!scopes) {
      this.permissions = null;
      return;
    }
    const resolved: string[] = [];
    for (const scope of scopes.slice(0, MAX_SCOPES)) {
      if (!scope.startsWith('space:')) {
        resolved.push(scope);
        continue;
      }
      const permission = SpacePermission.fromString(scope);
      if (!permission) continue;
      resolved.push(
        permission.isSelfAuthority
          ? permission.withResolvedAuthority(session.did as `did:${string}:${string}`).toString()
          : permission.toString(),
      );
    }
    this.permissions = new ScopePermissions(resolved);
  }

  public static of(session: AtSessionContext): SpaceGrants {
    return new SpaceGrants(session);
  }

  /** Whether the session is an OAuth one, whose space grants decide. */
  public get isOAuth(): boolean {
    return this.permissions !== null;
  }

  /**
   * Refuses the operation unless the session may make it in `target`. A password session needs full access;
   * an OAuth session needs a grant that covers it.
   */
  public assert(target: SpaceTargetRef, operation: SpaceOperation): void {
    if (!this.permissions) {
      if (this.session.scope !== 'full') {
        throw new SpaceGrantError(403, 'InvalidToken', 'Spaces take full access to the account; app passwords are refused');
      }
      return;
    }
    try {
      this.permissions.assertSpace(target as never, operation as never);
    } catch (error) {
      if (error instanceof ScopeMissingError) throw new SpaceGrantError(403, 'ScopeMissingError', error.message);
      throw new SpaceGrantError(403, 'ScopeMissingError', 'Access token scope does not cover this space operation');
    }
  }

  /** As {@link assert}, for a space given by reference. */
  public assertSpace(space: unknown, operation: SpaceOperation): void {
    const target = parseSpaceTarget(space);
    if (!target) throw new SpaceGrantError(400, 'InvalidSpaceUri', 'space must be a space reference');
    this.assert(target, operation);
  }
}
