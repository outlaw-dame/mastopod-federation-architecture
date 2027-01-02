/**
 * V6.5 Phase 7: Default AT Session Service
 *
 * Thin orchestrator for the com.atproto.server.createSession flow:
 *
 *   1. Resolve AT identifier (handle or DID) → canonical account via AtAccountResolver
 *   2. Verify password / app-password via AtPasswordVerifier
 *   3. Mint access + refresh JWTs via AtSessionTokenService
 *   4. Return Lexicon-compliant AtSessionCreateResult
 *
 * Design rule: account identity lives entirely in the canonical store.
 * This service never writes to a separate AT user table.  All auth state
 * is derived from IdentityBinding via AtAccountResolver.
 *
 * Error policy: both "account not found" and "wrong password" return the
 * same 401 AuthRequired response to prevent user enumeration.
 */

import { XrpcError, XrpcErrors } from '../xrpc/middleware/XrpcErrorMapper.js';
import type {
  AtSessionService,
  AtAccountResolver,
  AtPasswordVerifier,
  AtSessionTokenService,
  AtSessionContext,
  AtSessionCreateResult,
} from './AtSessionTypes.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';

type MintedLocalSession = {
  accessJwt: string;
  refreshJwt: string;
  accessTokenId: string;
  refreshTokenId: string;
  sessionFamilyId: string;
};

/** As the lexicon says it: `active: false` with the reason for an account that is turned off. */
function activityOf(account: { status: string }): { active: boolean; status?: string } {
  return account.status === 'deactivated' ? { active: false, status: 'deactivated' } : { active: true };
}

export class DefaultAtSessionService implements AtSessionService {
  constructor(
    private readonly accountResolver: AtAccountResolver,
    private readonly passwordVerifier: AtPasswordVerifier,
    private readonly tokenService: AtSessionTokenService
  ) {}

  // --------------------------------------------------------------------------
  // AtSessionService interface
  // --------------------------------------------------------------------------

  async createSession(
    identifier: string,
    password: string
  ): Promise<AtSessionCreateResult> {
    const account = await this.accountResolver.resolveByIdentifier(identifier, { includeDeactivated: true });
    if (!account) {
      // Same message for unknown identifier and wrong password — no enumeration
      throw XrpcErrors.authRequired('Invalid identifier or password');
    }

    let scope: AtSessionContext['scope'];
    let credential: string | undefined;
    // Taken before the check: a sign-out that lands while it is in flight must still cover this session.
    const authenticatedAt = new Date().toISOString();
    try {
      const verified = await this.passwordVerifier.verify(account.canonicalAccountId, password);
      scope = typeof verified === 'string' ? verified : verified.scope;
      credential = typeof verified === 'string' ? undefined : verified.credential;
    } catch {
      throw XrpcErrors.authRequired('Invalid identifier or password');
    }

    // Linked outside accounts are retired. The refusal comes only after the
    // pod password checked out, so it reveals nothing to someone guessing
    // identifiers; no session is ever minted for a binding whose repo lives
    // on another PDS.
    if (isExternalAtprotoBinding(account)) {
      throw XrpcErrors.linkedAccountUnsupported();
    }

    const local = await this.mintLocalSession({
      canonicalAccountId: account.canonicalAccountId,
      did:    account.did,
      handle: account.handle,
      scope,
      ...(credential ? { credential } : {}),
      authenticatedAt,
    });

    return {
      did: local.did,
      handle: local.handle,
      accessJwt: local.accessJwt,
      refreshJwt: local.refreshJwt,
      ...activityOf(account),
    };
  }

  async refreshSession(refreshJwt: string): Promise<AtSessionCreateResult> {
    const existing = await this.tokenService.verifyRefreshToken(refreshJwt);
    if (!existing?.tokenId) {
      throw XrpcErrors.authRequired('Invalid or expired refresh token');
    }

    const account = await this.accountResolver.resolveByIdentifier(existing.did, { includeDeactivated: true });
    if (!account) {
      await this.safeRevokeRefreshToken(existing.tokenId);
      throw XrpcErrors.authRequired('Invalid or expired refresh token');
    }

    if (isExternalAtprotoBinding(account)) {
      // A session left over from the retired linking flow: end it.
      await this.safeRevokeRefreshToken(existing.tokenId);
      throw XrpcErrors.linkedAccountSessionEnded();
    }

    const local = await this.rotateLocalSession(refreshJwt);

    return {
      did: account.did,
      handle: account.handle,
      accessJwt: local.accessJwt,
      refreshJwt: local.refreshJwt,
      ...activityOf(account),
    };
  }

  async verifyAccessToken(jwt: string): Promise<AtSessionContext | null> {
    return this.tokenService.verifyAccessToken(jwt);
  }

  async mintAccessToken(ctx: AtSessionContext): Promise<string> {
    return this.tokenService.mintAccessToken(ctx);
  }

  async mintRefreshToken(ctx: AtSessionContext): Promise<string> {
    return this.tokenService.mintRefreshToken(ctx);
  }

  private async mintLocalSession(
    ctx: AtSessionContext
  ): Promise<AtSessionCreateResult & MintedLocalSession> {
    const minted = await this.tokenService.mintSessionPair(ctx);

    return {
      did: ctx.did,
      handle: ctx.handle,
      accessJwt: minted.accessJwt,
      refreshJwt: minted.refreshJwt,
      active: true,
      accessTokenId: minted.accessTokenId,
      refreshTokenId: minted.refreshTokenId,
      sessionFamilyId: minted.sessionFamilyId,
    };
  }

  private async rotateLocalSession(
    refreshJwt: string
  ): Promise<MintedLocalSession> {
    try {
      const rotated = await this.tokenService.rotateRefreshSession(refreshJwt);
      if (!rotated) {
        throw XrpcErrors.authRequired('Invalid or expired refresh token');
      }

      return {
        accessJwt: rotated.accessJwt,
        refreshJwt: rotated.refreshJwt,
        accessTokenId: rotated.accessTokenId,
        refreshTokenId: rotated.refreshTokenId,
        sessionFamilyId: rotated.sessionFamilyId,
      };
    } catch (error) {
      if (error instanceof Error && error.message === 'SESSION_FAMILY_LOCKED') {
        throw new XrpcError(
          503,
          'InternalServerError',
          'Session refresh is already in progress; retry the request'
        );
      }

      throw error;
    }
  }

  private async safeRevokeRefreshToken(refreshTokenId: string): Promise<void> {
    try {
      await this.tokenService.revokeRefreshToken(refreshTokenId);
    } catch {
      // Fail closed on the caller path while avoiding a best-effort revoke
      // failure masking the primary auth outcome.
    }
  }
}
