import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed links for the private media tier.
 *
 * Private objects live under `private/<name>/<role>`, where `<name>` is an
 * HMAC of the content hash (so the key cannot be derived from a known file),
 * and are only served through a link that carries an expiry and a signature:
 *
 *   <base>/_s/<exp>/<sig>/private/<name>/<role>
 *
 * The signature covers the asset's whole prefix (`private/<name>/`), so one
 * link authorises every rendition of the asset. That matters for HLS and DASH,
 * whose players resolve segment URLs relative to the manifest URL and drop any
 * query string; a token in the path survives that resolution.
 *
 *   sig = base64url(HMAC-SHA256(secret, "apods-media-v1\n<exp>\n<scope>"))
 *
 * The pod issues these links after its own access check. The same algorithm is
 * implemented in activity-pods (pod-provider/backend/utils/media-signing.js);
 * both test suites pin the same vector.
 */

export const SIGNED_PATH_MARKER = '_s';
const SIGNATURE_CONTEXT = 'apods-media-v1';
const NAME_CONTEXT = 'apods-media-name-v1';
const PRIVATE_KEY_PATTERN = /^private\/([0-9a-f]{64})\/((?:[A-Za-z0-9_-][A-Za-z0-9._-]*)(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*)$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface ParsedPrivateKey {
  name: string;
  role: string;
  scope: string;
}

export function privateObjectName(sha256Hex: string, nameSecret: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) {
    throw new Error('privateObjectName requires a lowercase hex SHA-256 digest');
  }
  requireSecret(nameSecret, 'MEDIA_PRIVATE_NAME_SECRET or MEDIA_URL_SIGNING_SECRET');
  return createHmac('sha256', nameSecret).update(`${NAME_CONTEXT}\n${sha256Hex}`).digest('hex');
}

export function parsePrivateKey(key: string): ParsedPrivateKey | null {
  const match = PRIVATE_KEY_PATTERN.exec(key);
  if (!match) return null;
  return { name: match[1], role: match[2], scope: `private/${match[1]}/` };
}

export function isPrivateObjectKey(key: string): boolean {
  return key.startsWith('private/') || key.startsWith('private-transient/');
}

export function computeSignature(secret: string, exp: number, scope: string): string {
  requireSecret(secret, 'MEDIA_URL_SIGNING_SECRET');
  return createHmac('sha256', secret).update(`${SIGNATURE_CONTEXT}\n${exp}\n${scope}`).digest('base64url');
}

/**
 * Expiry rounded up to a window so that readers in the same window share one
 * URL, which keeps browser and CDN caches useful.
 */
export function alignedExpiry(nowSeconds: number, ttlSeconds: number, windowSeconds = Math.min(300, ttlSeconds)): number {
  const target = Math.floor(nowSeconds) + Math.max(1, Math.floor(ttlSeconds));
  const window = Math.max(1, Math.floor(windowSeconds));
  return Math.ceil(target / window) * window;
}

export function signPrivateMediaPath(key: string, options: { secret: string; exp: number }): string {
  const parsed = parsePrivateKey(key);
  if (!parsed) {
    throw new Error(`Not a private media key: ${key}`);
  }
  const sig = computeSignature(options.secret, options.exp, parsed.scope);
  return `${SIGNED_PATH_MARKER}/${options.exp}/${sig}/${key}`;
}

/**
 * Turns an unsigned private canonical URL into a signed one by inserting the
 * token in front of the `private/` path segment.
 */
export function signPrivateMediaUrl(url: string, options: { secret: string; exp: number }): string {
  const parsed = new URL(url);
  const index = parsed.pathname.indexOf('/private/');
  if (index < 0) {
    throw new Error('URL does not point at a private media object');
  }
  const key = decodeURIComponent(parsed.pathname.slice(index + 1));
  parsed.pathname = `${parsed.pathname.slice(0, index)}/${signPrivateMediaPath(key, options)}`;
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

export type SignedPathResult =
  | { ok: true; key: string; exp: number; scope: string }
  | { ok: false; reason: 'malformed' | 'expired' | 'too-long' | 'bad-signature' };

/**
 * Verifies `_s/<exp>/<sig>/private/<name>/<role>` (the part of the path after
 * the delivery prefix). Constant-time comparison; rejects expiries further in
 * the future than `maxTtlSeconds` so a leaked secret cannot mint permanent links.
 */
export function verifySignedMediaPath(
  pathAfterPrefix: string,
  options: { secret: string; nowSeconds: number; maxTtlSeconds: number }
): SignedPathResult {
  const segments = pathAfterPrefix.split('/');
  if (segments.length < 6 || segments[0] !== SIGNED_PATH_MARKER) {
    return { ok: false, reason: 'malformed' };
  }
  const [, rawExp, sig, ...rest] = segments;
  if (!/^\d{1,12}$/.test(rawExp) || !SIGNATURE_PATTERN.test(sig)) {
    return { ok: false, reason: 'malformed' };
  }
  const key = rest.join('/');
  const parsed = parsePrivateKey(key);
  if (!parsed) {
    return { ok: false, reason: 'malformed' };
  }
  const exp = Number(rawExp);
  if (exp <= options.nowSeconds) {
    return { ok: false, reason: 'expired' };
  }
  if (exp - options.nowSeconds > options.maxTtlSeconds) {
    return { ok: false, reason: 'too-long' };
  }
  if (!options.secret) {
    return { ok: false, reason: 'bad-signature' };
  }
  const expected = Buffer.from(computeSignature(options.secret, exp, parsed.scope));
  const provided = Buffer.from(sig);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    return { ok: false, reason: 'bad-signature' };
  }
  return { ok: true, key, exp, scope: parsed.scope };
}

function requireSecret(secret: string, name: string): void {
  if (!secret || secret.length < 32) {
    throw new Error(`${name} must be set to at least 32 characters to use the private media tier`);
  }
}
