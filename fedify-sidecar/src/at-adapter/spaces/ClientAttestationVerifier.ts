/**
 * Which app is asking a space authority for a credential (com.atproto.space.authorizeSpaceSync's clientAttestation),
 * as the reference PDS establishes it (pds/src/client-attestation-verifier.ts).
 *
 * The attestation is a JWT the app signs with its own OAuth client key. Its issuer is the app's client_id, a URL
 * whose client metadata document publishes the key (jwks, or jwks_uri). Verifying it means fetching that document
 * and its keys, checking the signature, the audience (this space's host, so one made for another authority is no
 * use here) and that it has not been used before. Without that, a memberspace's allowedApps would be a claim anyone
 * could make. Documents and keys are cached for an hour; every fetch goes through the public-network fetcher, with
 * no redirects.
 */

import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import type { Redis } from 'ioredis';
import { CLIENT_ATTESTATION_TYP, parseSpaceToken } from '@atproto/space';
import { safeGet } from '../../utils/safeHttp.js';

export class ClientAttestationError extends Error {
  public readonly status = 400;
  public readonly error = 'InvalidClientAttestation';
}

const CACHE_TTL_SEC = 3600;
const META_PREFIX = 'at:space:client-meta:';
const JWKS_PREFIX = 'at:space:client-jwks:';
const JTI_PREFIX = 'at:space:attjti:';
const MAX_DOC_BYTES = 64 * 1024;
const MAX_TOKEN_LENGTH = 8192;
const FETCH_TIMEOUT_MS = 5_000;
/** Clock skew allowed on the attestation's expiry, as for the other space tokens. */
const CLOCK_TOLERANCE_SEC = 5;

export interface ClientAttestationVerifierOptions {
  redis: Pick<Redis, 'get' | 'set'>;
  /** A JSON document at a public https URL, or null. Defaults to the public-network fetcher, no redirects. */
  fetchJson?(url: string): Promise<unknown>;
  now?: () => number;
}

function fail(message: string): ClientAttestationError {
  return new ClientAttestationError(message);
}

/** An https URL with no userinfo or fragment: what a client_id or a jwks_uri must be. */
function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    return url.href === value ? value : null;
  } catch {
    return null;
  }
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const result = await safeGet(url, {
    headers: { accept: 'application/json' },
    timeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_DOC_BYTES,
    maxRedirects: 0,
  });
  if (!result || result.truncated || result.statusCode !== 200) return null;
  if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(result.contentType)) return null;
  try {
    return JSON.parse(result.body.toString('utf8'));
  } catch {
    return null;
  }
}

function asJwks(value: unknown): JSONWebKeySet | null {
  if (!value || typeof value !== 'object') return null;
  const keys = (value as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 32) return null;
  for (const key of keys) {
    if (!key || typeof key !== 'object') return null;
    // A public key set only: a private part here means a broken document, never a key to trust.
    if ('d' in key || 'p' in key || 'q' in key || 'k' in key) return null;
  }
  return { keys } as JSONWebKeySet;
}

export class ClientAttestationVerifier {
  private readonly fetchJson: (url: string) => Promise<unknown>;
  private readonly now: () => number;

  public constructor(private readonly options: ClientAttestationVerifierOptions) {
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.now = options.now ?? Date.now;
  }

  /** The verified client_id. `audience` is the space host the attestation must name (spaceHostAud). */
  public async verify(attestation: string, audience: string): Promise<string> {
    if (attestation.length > MAX_TOKEN_LENGTH) throw fail('Malformed client attestation');
    let payload: { iss: string; jti?: string; exp: number };
    try {
      ({ payload } = parseSpaceToken('clientAttestation', attestation));
    } catch (error) {
      throw fail(`Malformed client attestation: ${(error as Error).message}`);
    }
    const clientId = httpsUrl(payload.iss);
    if (!clientId) throw fail(`Client attestation issuer is not a client_id: ${String(payload.iss)}`);

    const keys = await this.keysFor(clientId);
    try {
      await jwtVerify(attestation, createLocalJWKSet(keys), {
        issuer: clientId,
        subject: clientId,
        audience,
        typ: CLIENT_ATTESTATION_TYP,
        requiredClaims: ['jti', 'exp'],
        clockTolerance: CLOCK_TOLERANCE_SEC,
        currentDate: new Date(this.now()),
      });
    } catch {
      throw fail(`Invalid client attestation for "${clientId}"`);
    }

    // Used once, checked after the signature so nobody can spend another app's attestation.
    const jti = typeof payload.jti === 'string' ? payload.jti : '';
    if (!jti || jti.length > 256) throw fail(`Invalid client attestation for "${clientId}"`);
    const ttlMs = Math.max(1, payload.exp * 1000 + CLOCK_TOLERANCE_SEC * 1000 - this.now());
    const fresh = await this.options.redis.set(`${JTI_PREFIX}${clientId} ${jti}`, '1', 'PX', ttlMs, 'NX');
    if (fresh !== 'OK') throw fail(`Client attestation for "${clientId}" has already been used`);
    return clientId;
  }

  private async keysFor(clientId: string): Promise<JSONWebKeySet> {
    const metadata = await this.cached(META_PREFIX, clientId, (doc) => {
      if (!doc || typeof doc !== 'object') return null;
      const record = doc as Record<string, unknown>;
      // The document must be the one for this client_id (OAuth client ID metadata document).
      if (record['client_id'] !== clientId) return null;
      return {
        jwks: record['jwks'] === undefined ? undefined : asJwks(record['jwks']),
        jwks_uri: record['jwks_uri'],
      };
    });
    if (!metadata) throw fail(`Could not resolve client metadata for "${clientId}"`);
    if (metadata.jwks) return metadata.jwks;
    if (metadata.jwks === null) throw fail(`Client "${clientId}" publishes a bad key set`);
    const jwksUri = httpsUrl(metadata.jwks_uri);
    if (!jwksUri) throw fail(`Client "${clientId}" publishes no keys to verify an attestation against`);
    const jwks = await this.cached(JWKS_PREFIX, jwksUri, asJwks);
    if (!jwks) throw fail(`Could not resolve client JWKS from "${jwksUri}"`);
    return jwks;
  }

  /** A fetched document, through the shared cache. A document that does not check out is not cached. */
  private async cached<T>(prefix: string, url: string, check: (doc: unknown) => T | null): Promise<T | null> {
    const key = `${prefix}${url}`;
    const hit = await this.options.redis.get(key).catch(() => null);
    if (hit) {
      try {
        const value = check(JSON.parse(hit));
        if (value) return value;
      } catch {
        // fall through to a fresh fetch
      }
    }
    const doc = await this.fetchJson(url).catch(() => null);
    const value = check(doc);
    if (!value) return null;
    await this.options.redis.set(key, JSON.stringify(doc), 'EX', CACHE_TTL_SEC).catch(() => undefined);
    return value;
  }
}
