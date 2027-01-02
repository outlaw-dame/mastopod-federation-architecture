/**
 * V6.5 Phase 7: ATProto Session Types
 *
 * Defines the session/auth contract for the XRPC write surface.
 *
 * Design rule: AT session tokens are a compatibility layer over canonical
 * account identity.  They are NOT a separate account store — all identities
 * are resolved through IdentityBinding.  The session layer only mints
 * short-lived tokens compatible with the ATProto legacy-auth spec.
 *
 * Ref: https://atproto.com/specs/xrpc (legacy bearer/JWT auth)
 */

// ---------------------------------------------------------------------------
// Session context (decoded from a valid access token)
// ---------------------------------------------------------------------------

/**
 * Decoded context attached to every authenticated XRPC request.
 * Populated by AtSessionTokenService.verifyAccessToken and stored on the
 * request object for downstream route handlers.
 */
export interface AtSessionContext {
  /** Canonical Tier 1 account identifier */
  canonicalAccountId: string;

  /** ATProto DID of the account (did:plc or did:web) */
  did: string;

  /** AT handle, e.g. alice.pods.example */
  handle: string;

  /**
   * Stable refresh-session family identifier.
   * Used for durable refresh rotation and replay detection.
   */
  sessionFamilyId?: string;

  /**
   * Local sidecar token identifier (JWT jti).
   */
  tokenId?: string;

  /**
   * Scope of access:
   * - 'full'                   : primary credentials (full write access)
   * - 'app_password_restricted': app-password credential (limited write access)
   */
  scope: 'full' | 'app_password_restricted';

  /**
   * What the session was signed in with, as ActivityPods' password check
   * reported it: "password", or "app:<id>" for an app password. Lets removing
   * one app password sign out only the sessions made with it.
   */
  credential?: string;

  /**
   * When the password check for this sign-in began (ISO time). Kept as the
   * session's sign-in time, so a reset or removal that lands while the check is
   * still in flight signs this session out too.
   */
  authenticatedAt?: string;

  /**
   * The granted OAuth scopes, for a session from an ATProto OAuth (DPoP)
   * access token; absent for a legacy password session. Methods that need an
   * OAuth permission (com.atproto.identity PLC methods need `identity:*`)
   * read it, since `scope` maps any OAuth token without transition:generic
   * to 'full'.
   */
  oauthScopes?: string[];
}

// ---------------------------------------------------------------------------
// Token pair (returned by createSession)
// ---------------------------------------------------------------------------

export interface AtSessionTokenPair {
  /** Short-lived JWT, signed by the account's AT signing key */
  accessJwt: string;
  /** Longer-lived refresh JWT */
  refreshJwt: string;
}

// ---------------------------------------------------------------------------
// com.atproto.server.createSession response shape (Lexicon-matching)
// ---------------------------------------------------------------------------

export interface AtSessionCreateResult extends AtSessionTokenPair {
  /** DID of the authenticated account */
  did: string;
  /** Handle at time of login */
  handle: string;
  /** Email address if available */
  email?: string;
  /** Whether email has been confirmed */
  emailConfirmed?: boolean;
  /** false when the account is deactivated/suspended */
  active?: boolean;
  /** Human-readable status detail when active=false */
  status?: string;
  /** DID document returned inline per some client expectations */
  didDoc?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Resolved hosted account
// ---------------------------------------------------------------------------

export interface ResolvedAtAccount {
  canonicalAccountId: string;
  did: string;
  handle: string;
  webId: string;
  status: 'pending' | 'active' | 'disabled' | 'suspended' | 'deactivated';
  atprotoManaged: boolean;
  atprotoSource: 'local' | 'external';
  atprotoPdsUrl: string | null;
}

// ---------------------------------------------------------------------------
// Session service interface
// ---------------------------------------------------------------------------

export interface AtSessionService {
  /**
   * Authenticate with identifier (handle or DID) + password / app-password.
   * Resolves through canonical account store, NOT a separate AT user table.
   * Throws on invalid credentials.
   */
  createSession(
    identifier: string,
    password: string
  ): Promise<AtSessionCreateResult>;

  /**
   * Rotate an existing refresh JWT into a new access/refresh pair.
   * Implementations must revoke the presented refresh token so it cannot be
   * replayed after a successful rotation.
   */
  refreshSession(refreshJwt: string): Promise<AtSessionCreateResult>;

  /**
   * Validate and decode an access JWT.
   * Returns null if the token is invalid, expired, or revoked.
   */
  verifyAccessToken(jwt: string): Promise<AtSessionContext | null>;

  /**
   * Mint a new access JWT for an authenticated session context.
   * Token is signed using the account's AT signing key via the Signing API.
   */
  mintAccessToken(ctx: AtSessionContext): Promise<string>;

  /**
   * Mint a new refresh JWT for an authenticated session context.
   */
  mintRefreshToken(ctx: AtSessionContext): Promise<string>;
}

// ---------------------------------------------------------------------------
// Account resolver interface (identifier → canonical account)
// ---------------------------------------------------------------------------

export interface AtAccountResolver {
  /**
   * Resolve an AT identifier (handle or DID string) to the canonical account.
   * Returns null when the account does not exist or is not hosted here.
   *
   * `includeDeactivated`: also an account its owner turned off (it may have moved away). It signs in to see its state,
   * to fetch what it left behind or to come back; every write checks the account's status itself.
   */
  resolveByIdentifier(
    identifier: string,
    options?: { includeDeactivated?: boolean }
  ): Promise<ResolvedAtAccount | null>;
}

// ---------------------------------------------------------------------------
// Password verifier interface (canonical account auth)
// ---------------------------------------------------------------------------

export interface AtPasswordVerification {
  scope: AtSessionContext['scope'];
  /** "password" or "app:<id>"; absent when the verifier does not say. */
  credential?: string;
}

export interface AtPasswordVerifier {
  /**
   * Verify a password or app-password against the canonical account store.
   * Returns the scope granted by this credential (and, where known, which
   * credential it was). Throws on wrong password.
   */
  verify(
    canonicalAccountId: string,
    password: string
  ): Promise<AtSessionContext['scope'] | AtPasswordVerification>;
}

// ---------------------------------------------------------------------------
// Token service interface (JWT lifecycle management)
// ---------------------------------------------------------------------------

export interface AtSessionTokenService {
  mintSessionPair(
    ctx: AtSessionContext
  ): Promise<AtSessionTokenPair & {
    accessTokenId: string;
    refreshTokenId: string;
    sessionFamilyId: string;
  }>;
  rotateRefreshSession(
    refreshJwt: string
  ): Promise<(AtSessionTokenPair & {
    accessTokenId: string;
    refreshTokenId: string;
    sessionFamilyId: string;
    previousRefreshTokenId: string;
  }) | null>;
  mintAccessToken(ctx: AtSessionContext): Promise<string>;
  mintRefreshToken(ctx: AtSessionContext): Promise<string>;
  verifyAccessToken(jwt: string): Promise<AtSessionContext | null>;
  verifyRefreshToken(jwt: string): Promise<AtSessionContext | null>;
  revokeRefreshToken(jti: string): Promise<void>;
}
