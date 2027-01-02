/**
 * Permissioned spaces: reads of our accounts' space repos by other members, with a space credential (spaces step 2).
 *
 * As the reference PDS (pds/src/auth-verifier.ts spaceCredentialAuth, api/com/atproto/space/notifyCredentialsRevoked):
 *  - `Authorization: Atproto-Space-Credential <jwt>`: a short-lived credential signed by the space authority's
 *    #atproto key, whose subject is the space, bound to the reader's P-256 key (cnf.kid). Checked with @atproto/space
 *    verifySpaceToken; its issuer must be the space's authority.
 *  - `Atproto-Space-Audience: <did>` names the repo being read, and an HTTP message signature by the bound key covers
 *    the credential and that audience (verifyCredentialSig). The audience must be one of our accounts, and the
 *    request must read that account's repo in that same space.
 *  - The authority can revoke credentials it issued (com.atproto.space.notifyCredentialsRevoked, under a service
 *    token from the authority for one of our accounts): revoked ids are kept in Redis for a credential's longest life.
 */

import { verifySignature } from '@atproto/crypto';
import {
  CLOCK_SKEW_SEC,
  SPACE_CREDENTIAL_MAX_AGE_SEC,
  verifyCredentialSig,
  verifySpaceToken,
} from '@atproto/space';
import type { Redis } from 'ioredis';

export const NOTIFY_CREDENTIALS_REVOKED_LXM = 'com.atproto.space.notifyCredentialsRevoked';
const REVOKED_PREFIX = 'at:space:revoked:';
const JTI_PREFIX = 'at:space:svcjti:';
const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?:%3A[0-9]{1,5})?)$/;
const SPACE_RE = /^at:space\/(did:[a-z]+:[a-zA-Z0-9._:%-]{1,2000})\/[^/\s]+\/[^/\s]+$/;
/** Service tokens live 60 seconds at the reference PDS; refuse any that claims a longer life. */
const MAX_SERVICE_TOKEN_LIFE_SEC = 5 * 60;

export interface VerifiedSpaceCredential {
  /** The space the credential grants reading. */
  space: string;
  /** The authority that issued it. */
  iss: string;
  /** The repo the request reads (Atproto-Space-Audience). */
  audience: string;
  jti: string;
}

export class SpaceAuthError extends Error {
  public constructor(
    public readonly status: number,
    public readonly error: string,
    message: string,
  ) {
    super(message);
    this.name = 'SpaceAuthError';
  }
}

export interface SpaceCredentialsOptions {
  redis: Pick<Redis, 'set' | 'exists'>;
  /** The DID document of a DID, or null; `fresh` asks past any cache (after a key rotation). */
  resolveDidDocument(did: string, fresh: boolean): Promise<Record<string, unknown> | null>;
  /** Whether the DID is an account of this PDS. */
  isLocalAccount(did: string): Promise<boolean>;
  now?: () => number;
}

/** The did:key of a DID document's #atproto key (a Multikey), or null. */
export function atprotoDidKey(doc: Record<string, unknown> | null): string | null {
  const methods = Array.isArray(doc?.['verificationMethod']) ? (doc['verificationMethod'] as unknown[]) : [];
  const id = typeof doc?.['id'] === 'string' ? (doc['id'] as string) : '';
  for (const method of methods) {
    if (!method || typeof method !== 'object') continue;
    const entry = method as Record<string, unknown>;
    const methodId = typeof entry['id'] === 'string' ? entry['id'] : '';
    if (methodId !== '#atproto' && methodId !== `${id}#atproto`) continue;
    const multibase = entry['publicKeyMultibase'];
    if (entry['type'] !== 'Multikey' || typeof multibase !== 'string' || !/^z[1-9A-HJ-NP-Za-km-z]{20,200}$/.test(multibase)) {
      return null;
    }
    return `did:key:${multibase}`;
  }
  return null;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  const single = Array.isArray(value) ? value[0] : value;
  return typeof single === 'string' ? single : undefined;
}

/** The credential of an `Authorization: Atproto-Space-Credential <jwt>` header, or null for any other scheme. */
export function spaceCredentialFromHeaders(headers: Record<string, string | string[] | undefined>): string | null {
  const auth = headerValue(headers['authorization'])?.trim();
  if (!auth) return null;
  const match = /^Atproto-Space-Credential\s+(\S+)$/i.exec(auth);
  return match ? (match[1] as string) : null;
}

function decodePart(part: string | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(part ?? '', 'base64url').toString('utf8')) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new SpaceAuthError(401, 'BadJwt', 'Malformed token');
}

export class SpaceCredentials {
  private readonly now: () => number;

  public constructor(private readonly options: SpaceCredentialsOptions) {
    this.now = options.now ?? Date.now;
  }

  private async signingKey(iss: string, fresh: boolean): Promise<string> {
    const bare = iss.split('#', 1)[0] as string;
    if (!DID_RE.test(bare)) throw new SpaceAuthError(401, 'BadJwtIss', 'Token issuer is not a DID');
    const key = atprotoDidKey(await this.options.resolveDidDocument(bare, fresh));
    if (!key) throw new SpaceAuthError(401, 'BadJwtIss', `Missing or bad key (#atproto) in DID document: ${bare}`);
    return key;
  }

  /** Check a credential read request; answers the space, issuer and audience it may read. */
  public async verifyRequest(headers: Record<string, string | string[] | undefined>): Promise<VerifiedSpaceCredential> {
    const jwt = spaceCredentialFromHeaders(headers);
    if (!jwt || jwt.length > 8192) throw new SpaceAuthError(401, 'MissingJwt', 'Missing space credential');
    let payload: { iss: string; sub: string; jti: string; cnf: { kid: string } };
    try {
      ({ payload } = await verifySpaceToken('credential', jwt, {
        getSigningKey: (iss: string, forceRefresh: boolean) => this.signingKey(iss, forceRefresh),
      }));
    } catch (error) {
      if (error instanceof SpaceAuthError) throw error;
      const code = (error as { code?: unknown }).code;
      throw new SpaceAuthError(401, typeof code === 'string' ? code : 'BadJwt', (error as Error).message);
    }
    const authority = SPACE_RE.exec(payload.sub)?.[1];
    if (!authority) throw new SpaceAuthError(401, 'BadJwtSub', 'Space credential subject is not a space');
    if (payload.iss !== authority) {
      throw new SpaceAuthError(401, 'BadJwtIss', 'Space credential issuer is not the space authority');
    }
    const audience = headerValue(headers['atproto-space-audience']);
    if (!audience || !DID_RE.test(audience)) {
      throw new SpaceAuthError(401, 'BadSpaceSignature', 'Missing or invalid space audience DID');
    }
    try {
      await verifyCredentialSig(headers, payload.cnf.kid as never);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      throw new SpaceAuthError(401, typeof code === 'string' ? code : 'BadSpaceSignature', (error as Error).message);
    }
    if (!(await this.options.isLocalAccount(audience))) {
      throw new SpaceAuthError(401, 'BadSpaceAudience', 'The space audience is not an account of this server');
    }
    if (await this.isRevoked(payload.sub, payload.jti)) {
      throw new SpaceAuthError(401, 'CredentialRevoked', 'Space credential has been revoked');
    }
    return { space: payload.sub, iss: payload.iss, audience, jti: payload.jti };
  }

  private async isRevoked(space: string, jti: string): Promise<boolean> {
    return (await this.options.redis.exists(`${REVOKED_PREFIX}${space} ${jti}`)) > 0;
  }

  /**
   * com.atproto.space.notifyCredentialsRevoked: the space authority, by a service token for one of our accounts,
   * names credentials it no longer stands behind. Each is refused from then on, for a credential's longest life.
   */
  public async revoke(
    headers: Record<string, string | string[] | undefined>,
    body: Record<string, unknown>,
  ): Promise<void> {
    const auth = headerValue(headers['authorization'])?.trim() ?? '';
    const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
    if (!token) throw new SpaceAuthError(401, 'AuthMissing', 'A service token is required');
    const { iss, aud } = await this.verifyServiceToken(token, NOTIFY_CREDENTIALS_REVOKED_LXM);
    const space = typeof body['space'] === 'string' ? body['space'] : '';
    const authority = SPACE_RE.exec(space)?.[1];
    if (!authority) throw new SpaceAuthError(400, 'InvalidSpaceUri', 'space must be a space reference');
    if (iss !== authority) throw new SpaceAuthError(403, 'Forbidden', 'Revocation issuer is not the space authority');
    if (!DID_RE.test(aud) || !(await this.options.isLocalAccount(aud))) {
      throw new SpaceAuthError(403, 'Forbidden', 'Revocation audience does not match a repo hosted here');
    }
    const credentials = body['credentials'];
    if (
      !Array.isArray(credentials) ||
      credentials.length < 1 ||
      credentials.length > 100 ||
      !credentials.every((jti) => typeof jti === 'string' && jti.length >= 1 && jti.length <= 256)
    ) {
      throw new SpaceAuthError(400, 'InvalidRequest', 'credentials must be 1 to 100 credential ids');
    }
    // Cover clock skew at both issuance and expiry, as the reference PDS does.
    const ttlMs = (SPACE_CREDENTIAL_MAX_AGE_SEC + 2 * CLOCK_SKEW_SEC) * 1000;
    for (const jti of credentials as string[]) {
      await this.options.redis.set(`${REVOKED_PREFIX}${space} ${jti}`, '1', 'PX', ttlMs);
    }
  }

  /**
   * An inter-service token (as @atproto/xrpc-server createServiceJwt makes it) for one method: signature by the
   * issuer's #atproto key, not expired, the method named, used once. Answers the issuer's DID and the audience.
   */
  public async verifyServiceToken(token: string, lxm: string): Promise<{ iss: string; aud: string }> {
    const parts = token.split('.');
    if (parts.length !== 3 || token.length > 8192) throw new SpaceAuthError(401, 'BadJwt', 'Malformed token');
    const header = decodePart(parts[0]);
    const payload = decodePart(parts[1]);
    if (header['alg'] !== 'ES256K' && header['alg'] !== 'ES256') {
      throw new SpaceAuthError(401, 'BadJwt', 'Unsupported token algorithm');
    }
    if (header['typ'] !== undefined && header['typ'] !== 'JWT') {
      throw new SpaceAuthError(401, 'BadJwtType', 'Not a service token');
    }
    const iss = typeof payload['iss'] === 'string' ? payload['iss'] : '';
    const aud = typeof payload['aud'] === 'string' ? payload['aud'] : '';
    const exp = payload['exp'];
    const iat = payload['iat'];
    const nowSec = Math.floor(this.now() / 1000);
    if (typeof exp !== 'number' || exp + CLOCK_SKEW_SEC < nowSec) throw new SpaceAuthError(401, 'JwtExpired', 'Token has expired');
    if (typeof iat === 'number' && exp - iat > MAX_SERVICE_TOKEN_LIFE_SEC) {
      throw new SpaceAuthError(401, 'BadJwt', 'Token lives too long');
    }
    if (payload['lxm'] !== lxm) throw new SpaceAuthError(401, 'BadJwtLexiconMethod', 'Token is not for this method');
    const bareIss = iss.split('#', 1)[0] as string;
    let key = await this.signingKey(iss, false);
    const data = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const sig = Buffer.from(parts[2] as string, 'base64url');
    let valid = await verifySignature(key, data, sig).catch(() => false);
    if (!valid) {
      // The issuer may have rotated its key since the document was cached.
      key = await this.signingKey(iss, true);
      valid = await verifySignature(key, data, sig).catch(() => false);
    }
    if (!valid) throw new SpaceAuthError(401, 'BadJwtSignature', 'Token signature does not verify');
    const jti = typeof payload['jti'] === 'string' ? payload['jti'] : null;
    if (jti) {
      const ttlMs = Math.max(1, exp + CLOCK_SKEW_SEC - nowSec) * 1000;
      const fresh = await this.options.redis.set(`${JTI_PREFIX}${bareIss} ${jti}`, '1', 'PX', ttlMs, 'NX');
      if (fresh !== 'OK') throw new SpaceAuthError(401, 'BadJwt', 'Token has already been used');
    }
    return { iss: bareIss, aud };
  }
}
