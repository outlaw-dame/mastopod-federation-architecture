/**
 * The secret the sidecar signs AT session tokens (accessJwt / refreshJwt) with.
 *
 * In production it must come from AT_SESSION_SECRET and be at least 32 characters: the development fallback is a
 * public string, and tokens signed with it could be forged by anyone. Outside production the fallback is still
 * allowed, so local runs and tests start without configuration.
 */

export const AT_SESSION_SECRET_MIN_LENGTH = 32;
export const DEV_AT_SESSION_SECRET = 'dev-session-secret-at-least-32-characters';

export interface AtSessionSecretResolution {
  secret: string;
  /** True when the public development fallback is in use. */
  usingDevFallback: boolean;
}

export function resolveAtSessionSecret(input: {
  secret: string | undefined;
  nodeEnv: string | undefined;
}): AtSessionSecretResolution {
  const secret = (input.secret ?? '').trim();
  const production = (input.nodeEnv ?? 'development').trim().toLowerCase() === 'production';
  if (secret.length >= AT_SESSION_SECRET_MIN_LENGTH) {
    if (production && secret === DEV_AT_SESSION_SECRET) {
      throw new Error('AT_SESSION_SECRET is the public development value; set a real secret to start in production.');
    }
    return { secret, usingDevFallback: false };
  }
  if (production) {
    throw new Error(
      secret
        ? `AT_SESSION_SECRET must be at least ${AT_SESSION_SECRET_MIN_LENGTH} characters in production.`
        : 'AT_SESSION_SECRET is not set; refusing to start the XRPC server in production with the development secret.',
    );
  }
  if (secret) {
    throw new Error(`AT_SESSION_SECRET must be at least ${AT_SESSION_SECRET_MIN_LENGTH} characters.`);
  }
  return { secret: DEV_AT_SESSION_SECRET, usingDevFallback: true };
}
