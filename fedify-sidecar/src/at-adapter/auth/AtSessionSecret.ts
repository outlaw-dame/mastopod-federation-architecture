/**
 * Resolves the HS256 secret that signs local ATProto session JWTs
 * (com.atproto.server.createSession / refreshSession).
 *
 * Anyone who knows this secret can mint access tokens for any account, so a
 * public default must never sign tokens on a reachable server. The only
 * accepted fallback is the isolated local fixture outside production.
 */

/** Public development value. Never accepted outside the local fixture. */
export const DEV_AT_SESSION_SECRET = 'dev-session-secret-at-least-32-characters';

/** Minimum secret size: 32 bytes, matching the HS256 key-length guidance. */
export const MIN_AT_SESSION_SECRET_BYTES = 32;

export interface ResolveAtSessionSecretInput {
  /** Raw AT_SESSION_SECRET value (may be undefined or empty). */
  secret: string | undefined;
  /** Effective NODE_ENV. */
  nodeEnv: string;
  /** AT_LOCAL_FIXTURE=true: in-process fixture with no real accounts. */
  localFixture: boolean;
}

export class AtSessionSecretError extends Error {
  public readonly code = 'AT_SESSION_SECRET_INVALID';

  public constructor(message: string) {
    super(message);
    this.name = 'AtSessionSecretError';
  }
}

export function resolveAtSessionSecret(input: ResolveAtSessionSecretInput): string {
  const secret = typeof input.secret === 'string' ? input.secret : '';
  const fallbackAllowed = input.localFixture && input.nodeEnv !== 'production';

  if (secret.length === 0) {
    if (fallbackAllowed) {
      return DEV_AT_SESSION_SECRET;
    }
    throw new AtSessionSecretError(
      'ENABLE_XRPC_SERVER requires AT_SESSION_SECRET (at least 32 random bytes); ' +
        'the development default is only allowed with AT_LOCAL_FIXTURE=true outside production',
    );
  }

  if (secret === DEV_AT_SESSION_SECRET && !fallbackAllowed) {
    throw new AtSessionSecretError(
      'AT_SESSION_SECRET is set to the public development value; generate a private secret',
    );
  }

  if (Buffer.byteLength(secret, 'utf8') < MIN_AT_SESSION_SECRET_BYTES) {
    throw new AtSessionSecretError(
      `AT_SESSION_SECRET must be at least ${MIN_AT_SESSION_SECRET_BYTES} bytes`,
    );
  }

  return secret;
}
