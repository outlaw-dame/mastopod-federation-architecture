import { secureActivityPubRequest } from "../../security/activitypub-egress-policy.js";
import { releaseUndiciBody } from "../../utils/releaseUndiciBody.js";

const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 2;
const DEFAULT_MAX_KEY_ID_BYTES = 4096;
const DEFAULT_MAX_PUBLIC_KEY_PEM_BYTES = 16 * 1024;

export interface RemoteKeyDocumentFetcherOptions {
  userAgent: string;
  timeoutMs: number;
  maxResponseBytes?: number;
  maxRedirects?: number;
  maxKeyIdBytes?: number;
  maxPublicKeyPemBytes?: number;
  /**
   * Signs the GET for one hop (called again for each same-origin redirect,
   * since the signature covers the request target). Servers in "authorized
   * fetch" / secure mode (Mastodon secure mode, GoToSocial, Bonfire) refuse
   * unsigned reads of actor and key documents. Returning null, or throwing,
   * sends that hop unsigned.
   */
  sign?: (url: string) => Promise<RemoteDocumentSignedHeaders | null>;
  /**
   * Told why a fetch returned null, once, just before it does. Lets a caller
   * tell a remote outage (retry later) from a refusal or a missing document.
   */
  onFailure?: (failure: RemoteDocumentFetchFailure) => void;
  /**
   * Upper bound on the whole fetch: every hop's signing, request and body.
   * timeoutMs bounds each wait for headers or body bytes only, so a slow
   * trickle or redirects could otherwise run far past it. Expiry aborts the
   * request in flight and counts as "unavailable". Unset: no total bound.
   */
  totalTimeoutMs?: number;
}

export interface RemoteDocumentSignedHeaders {
  date: string;
  signature: string;
}

/**
 * Why a remote document fetch failed:
 *  - "unavailable": network error, timeout, 429 or 5xx; worth retrying later.
 *  - "refused": any other non-2xx status (status is set), a redirect we will
 *    not follow, or an address the egress policy refuses.
 *  - "invalid": the URL or the response body is not acceptable.
 */
export interface RemoteDocumentFetchFailure {
  kind: "unavailable" | "refused" | "invalid";
  status?: number;
  /** True when this fetch sent at least one signed hop. */
  signed: boolean;
}

export interface RemoteKeyDocumentResult {
  document: Record<string, unknown>;
  publicKeyPem: string;
  resolvedUrl: string;
}

type BoundedBody = AsyncIterable<Uint8Array> & { destroy?: () => void };

export interface RemoteJsonDocumentResult {
  document: Record<string, unknown>;
  /** Final URL the document was served from (fragment removed, after any same-origin redirects). */
  resolvedUrl: string;
}

export async function fetchRemoteKeyDocument(
  keyIdValue: string,
  options: RemoteKeyDocumentFetcherOptions,
): Promise<RemoteKeyDocumentResult | null> {
  const maxPublicKeyPemBytes = clampInteger(
    options.maxPublicKeyPemBytes,
    DEFAULT_MAX_PUBLIC_KEY_PEM_BYTES,
    1024,
    64 * 1024,
  );

  const fetched = await fetchRemoteActivityPubDocument(keyIdValue, options);
  if (!fetched) return null;

  const publicKeyPem = extractPublicKeyPem(fetched.document, maxPublicKeyPemBytes);
  if (!publicKeyPem) return null;

  return {
    document: fetched.document,
    publicKeyPem,
    resolvedUrl: fetched.resolvedUrl,
  };
}

/**
 * Fetch a remote ActivityPub JSON object (actor, key, or other document)
 * through the shared pinned-DNS egress policy.
 *
 * - The URL fragment is dropped before fetching.
 * - Only same-origin redirects are followed, each revalidated by the egress
 *   policy, up to `maxRedirects`.
 * - The response body is read with a hard byte cap and must be a JSON object.
 */
export async function fetchRemoteActivityPubDocument(
  urlValue: string,
  options: RemoteKeyDocumentFetcherOptions,
): Promise<RemoteJsonDocumentResult | null> {
  const maxKeyIdBytes = clampInteger(options.maxKeyIdBytes, DEFAULT_MAX_KEY_ID_BYTES, 256, 16 * 1024);
  const maxResponseBytes = clampInteger(
    options.maxResponseBytes,
    DEFAULT_MAX_RESPONSE_BYTES,
    64 * 1024,
    4 * 1024 * 1024,
  );
  const maxRedirects = clampInteger(options.maxRedirects, DEFAULT_MAX_REDIRECTS, 0, 4);
  const keyIdValue = urlValue;
  let signed = false;
  const failWith = (
    kind: RemoteDocumentFetchFailure["kind"],
    status?: number,
  ): null => {
    try {
      options.onFailure?.({ kind, ...(status !== undefined ? { status } : {}), signed });
    } catch {
      // A reporting callback must never change the fetch result.
    }
    return null;
  };

  const deadline = options.totalTimeoutMs && options.totalTimeoutMs > 0
    ? new AbortController()
    : null;
  const deadlineTimer = deadline
    ? setTimeout(() => deadline.abort(), options.totalTimeoutMs)
    : null;
  deadlineTimer?.unref?.();
  try {
    return await fetchWithinDeadline();
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }

  async function fetchWithinDeadline(): Promise<RemoteJsonDocumentResult | null> {
  if (
    typeof keyIdValue !== "string"
    || keyIdValue.length === 0
    || Buffer.byteLength(keyIdValue, "utf8") > maxKeyIdBytes
  ) {
    return failWith("invalid");
  }

  let keyId: URL;
  try {
    keyId = new URL(keyIdValue);
  } catch {
    return failWith("invalid");
  }
  if (
    (keyId.protocol !== "http:" && keyId.protocol !== "https:")
    || keyId.username
    || keyId.password
  ) {
    return failWith("invalid");
  }

  const originalOrigin = keyId.origin;
  keyId.hash = "";
  let current = keyId;

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const headers: Record<string, string> = {
      accept: "application/activity+json, application/ld+json",
      "user-agent": options.userAgent,
    };
    if (deadline?.signal.aborted) return failWith("unavailable");
    if (options.sign) {
      let signature: RemoteDocumentSignedHeaders | null = null;
      try {
        signature = await options.sign(current.toString());
      } catch {
        signature = null;
      }
      if (
        signature
        && typeof signature.date === "string"
        && typeof signature.signature === "string"
        && signature.signature.length > 0
      ) {
        headers["date"] = signature.date;
        headers["signature"] = signature.signature;
        signed = true;
      }
    }

    let response;
    try {
      response = await secureActivityPubRequest(current, {
        method: "GET",
        headers,
        bodyTimeout: options.timeoutMs,
        headersTimeout: options.timeoutMs,
        ...(deadline ? { signal: deadline.signal } : {}),
      });
    } catch (error) {
      return failWith(isEgressRefusal(error) ? "refused" : "unavailable");
    }

    if (isRedirectStatus(response.statusCode)) {
      const location = headerValue(response.headers, "location");
      releaseUndiciBody(response.body);
      if (!location || redirectCount >= maxRedirects) return failWith("refused", response.statusCode);

      let redirected: URL;
      try {
        redirected = new URL(location, current);
      } catch {
        return failWith("refused", response.statusCode);
      }
      if (
        redirected.origin !== originalOrigin
        || redirected.username
        || redirected.password
        || redirected.hash
      ) {
        return failWith("refused", response.statusCode);
      }
      current = redirected;
      continue;
    }

    if (response.statusCode < 200 || response.statusCode >= 300) {
      releaseUndiciBody(response.body);
      const retryable = response.statusCode === 429 || response.statusCode >= 500;
      return failWith(retryable ? "unavailable" : "refused", response.statusCode);
    }

    const read = await readBoundedJsonObject(
      response.body as unknown as BoundedBody,
      maxResponseBytes,
    );
    // A body that broke off (timeout, reset) is a temporary failure; only an
    // oversized or malformed body is the document's own fault.
    if (read === BODY_INTERRUPTED) return failWith("unavailable", response.statusCode);
    if (!read) return failWith("invalid", response.statusCode);

    return {
      document: read,
      resolvedUrl: current.toString(),
    };
  }

  return failWith("refused");
  }
}

/**
 * The egress policy's refusal of an unsafe target (private address, bad
 * scheme, ...), matched by name so this module needs nothing else from it.
 */
function isEgressRefusal(error: unknown): boolean {
  return error instanceof Error
    && (error.name === "UnsafeActivityPubTargetError" || error.name === "OutboundResidenceExpiredError");
}

const BODY_INTERRUPTED = Symbol("body-interrupted");

async function readBoundedJsonObject(
  body: BoundedBody,
  maxResponseBytes: number,
): Promise<Record<string, unknown> | null | typeof BODY_INTERRUPTED> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    for await (const chunk of body) {
      const buffer = Buffer.from(chunk);
      totalBytes += buffer.byteLength;
      if (totalBytes > maxResponseBytes) {
        releaseUndiciBody(body);
        return null;
      }
      chunks.push(buffer);
    }
  } catch {
    releaseUndiciBody(body);
    return BODY_INTERRUPTED;
  }

  try {
    const parsed = JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function extractPublicKeyPem(
  document: Record<string, unknown>,
  maxPublicKeyPemBytes = DEFAULT_MAX_PUBLIC_KEY_PEM_BYTES,
): string | null {
  const embedded = document["publicKey"];
  const candidate = embedded && typeof embedded === "object" && !Array.isArray(embedded)
    ? (embedded as Record<string, unknown>)["publicKeyPem"]
    : document["publicKeyPem"];

  if (typeof candidate !== "string") return null;
  const pem = candidate.trim();
  if (!pem || Buffer.byteLength(pem, "utf8") > maxPublicKeyPemBytes) return null;
  return pem;
}

function isRedirectStatus(statusCode: number): boolean {
  return statusCode === 301
    || statusCode === 302
    || statusCode === 303
    || statusCode === 307
    || statusCode === 308;
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value as number)));
}
