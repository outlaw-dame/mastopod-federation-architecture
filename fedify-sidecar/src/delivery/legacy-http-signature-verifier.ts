/**
 * Legacy (draft-cavage) HTTP Signature verifier for the inbound worker.
 *
 * This is the verifier used for envelopes that did NOT come through Fedify's
 * inbox handler (`envelope.verification.source !== "fedify-v2"`), e.g. when
 * ENABLE_FEDIFY_RUNTIME_INTEGRATION=false.
 *
 * Security properties (each one is covered by tests):
 *
 *  1. Key ownership is bound to the actor, not self-declared.
 *     A key document's `owner`/`controller` is only trusted when the owner's
 *     own actor document lists that exact keyId. An actor document is only
 *     trusted for keys it lists and only when it is served from the keyId's
 *     own origin. This closes the same hole as Fedify GHSA-q9f8-5hc7-898f,
 *     where anyone could publish a key claiming `owner: <victim>` and deliver
 *     activities as the victim.
 *  2. Freshness. A signed `Date` header and/or `(created)`/`(expires)`
 *     parameters are required and checked against the time the sidecar
 *     received the request (`receivedAt`), not the time the queue processes
 *     it, so queue delay and retries do not cause false rejections.
 *  3. Coverage. `(request-target)` must be signed, and so must `Digest` for
 *     requests with a body; every listed header must actually be present.
 *  4. Network safety is the caller's job: `fetchDocument` must go through the
 *     SSRF-guarded, size-capped egress policy (see InboundWorker).
 */

import { createHash, createPublicKey, createVerify } from "node:crypto";

export interface LegacySignatureEnvelope {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  /** Epoch ms at which the sidecar's ingress received the request. */
  receivedAt: number;
}

/**
 * Fetches an actor or key document. Returns null when the document does not
 * exist or is refused; throws TemporaryKeyFetchError when the remote could
 * not be reached right now (so the sender should retry, not be refused).
 */
export type LegacyDocumentFetcher = (
  url: string,
  options: { bypassCache: boolean },
) => Promise<Record<string, unknown> | null>;

/** The key document could not be fetched right now (network, timeout, 429/5xx). */
export class TemporaryKeyFetchError extends Error {
  constructor(message = "Key document temporarily unavailable") {
    super(message);
    this.name = "TemporaryKeyFetchError";
  }
}

export interface LegacySignatureVerifierOptions {
  fetchDocument: LegacyDocumentFetcher;
  /**
   * Maximum distance, in either direction, between the signed time and the
   * receipt time. Defaults to one hour, matching Fedify's default
   * `signatureTimeWindow`.
   */
  timeWindowMs?: number;
}

export interface LegacySignatureVerificationResult {
  valid: boolean;
  actorUri?: string;
  keyId?: string;
  error?: string;
  /**
   * Set on a failure caused by a temporarily unreachable key document: the
   * signature was not judged, so the sender should retry later.
   */
  temporary?: true;
}

export const DEFAULT_SIGNATURE_TIME_WINDOW_MS = 60 * 60 * 1000;

const MAX_SIGNATURE_HEADER_BYTES = 8 * 1024;
const MAX_KEY_ID_LENGTH = 4096;
const MAX_SIGNATURE_VALUE_LENGTH = 2048;
const MAX_SIGNED_HEADERS = 32;
const MAX_PUBLIC_KEY_PEM_LENGTH = 16 * 1024;

const ACTOR_TYPES = new Set(["Application", "Group", "Organization", "Person", "Service"]);
const SUPPORTED_ALGORITHMS = new Set(["rsa-sha256", "hs2019"]);
const BODY_METHODS = new Set(["post", "put", "patch"]);

type JsonRecord = Record<string, unknown>;

/** A verification step failed; the message is safe to log and return. */
export class VerificationFailure extends Error {}

export function fail(message: string): never {
  throw new VerificationFailure(message);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Extract an IRI from a string or `{ id }` node. */
function iriOf(value: unknown): string | null {
  if (typeof value === "string") return value.length > 0 ? value : null;
  if (isRecord(value)) return nonEmptyString(value["id"]);
  return null;
}

function stripFragment(url: string): string {
  const index = url.indexOf("#");
  return index === -1 ? url : url.slice(0, index);
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizePem(pem: string): string {
  return pem.replace(/\s+/g, "");
}

export function looksLikeActorDocument(document: JsonRecord): boolean {
  const type = document["type"];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((entry) => typeof entry === "string" && ACTOR_TYPES.has(entry))) {
    return true;
  }
  return (
    nonEmptyString(document["inbox"]) !== null &&
    (nonEmptyString(document["outbox"]) !== null ||
      nonEmptyString(document["preferredUsername"]) !== null)
  );
}

function publicKeyEntries(actor: JsonRecord): JsonRecord[] {
  const raw = actor["publicKey"];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.filter(isRecord);
}

/**
 * Parse a draft-cavage `Signature` header into its parameters.
 * Accepts quoted and bare (numeric) values; rejects duplicates.
 */
export function parseSignatureHeader(header: string): Record<string, string> | null {
  const params: Record<string, string> = {};
  const pattern = /\s*([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|([^",\s]+))\s*(?:,|$)/gy;
  let consumed = 0;
  let match: RegExpExecArray | null;
  while (consumed < header.length && (match = pattern.exec(header)) !== null) {
    const key = match[1]!.toLowerCase();
    const value = match[2] ?? match[3] ?? "";
    if (Object.prototype.hasOwnProperty.call(params, key)) return null;
    params[key] = value;
    consumed = pattern.lastIndex;
  }
  if (consumed !== header.length && header.slice(consumed).trim() !== "") return null;
  return params;
}

function parseUnixSeconds(value: string | undefined, name: string): number | null {
  if (value === undefined) return null;
  if (!/^\d{1,12}(?:\.\d{1,9})?$/.test(value)) fail(`Invalid ${name} signature parameter`);
  return Number.parseFloat(value) * 1000;
}

function verifyDigest(digestHeader: string, body: string): void {
  let recognized = 0;
  for (const part of digestHeader.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const algorithm = part.slice(0, separator).trim().toLowerCase();
    const value = part.slice(separator + 1).trim();
    const nodeAlgorithm =
      algorithm === "sha-256" ? "sha256" : algorithm === "sha-512" ? "sha512" : null;
    if (!nodeAlgorithm) continue;
    recognized += 1;
    const expected = createHash(nodeAlgorithm).update(body, "utf8").digest("base64");
    if (value !== expected) fail("Digest mismatch");
  }
  if (recognized === 0) fail("Digest header has no supported algorithm");
}

function buildSigningString(
  envelope: LegacySignatureEnvelope,
  signedHeaders: string[],
  params: Record<string, string>,
): string {
  const lines: string[] = [];
  for (const name of signedHeaders) {
    if (name === "(request-target)") {
      lines.push(`(request-target): ${envelope.method.toLowerCase()} ${envelope.path}`);
    } else if (name === "(created)") {
      if (params["created"] === undefined) fail("(created) is signed but has no created parameter");
      lines.push(`(created): ${params["created"]}`);
    } else if (name === "(expires)") {
      if (params["expires"] === undefined) fail("(expires) is signed but has no expires parameter");
      lines.push(`(expires): ${params["expires"]}`);
    } else {
      const value = envelope.headers[name];
      if (typeof value !== "string") fail(`Signed header "${name}" is missing from the request`);
      lines.push(`${name}: ${value}`);
    }
  }
  return lines.join("\n");
}

export interface ResolvedSigningKey {
  actorUri: string;
  publicKeyPem: string;
}

/**
 * Resolve `keyId` to a public key AND the actor that provably owns it.
 *
 * Accepted shapes:
 *  - keyId dereferences to an actor document (Mastodon, Akkoma, Misskey,
 *    GoToSocial's minimal key actor, ...). The actor must be on the keyId's
 *    origin and must list `keyId` in `publicKey`.
 *  - keyId dereferences to a standalone key document whose `id` is `keyId`.
 *    Its `owner`/`controller` actor is fetched and must list `keyId` (and the
 *    same PEM, when it includes one). The key document alone is never trusted
 *    to name its owner.
 */
export async function resolveSigningKey(
  keyId: string,
  fetchDocument: LegacyDocumentFetcher,
  bypassCache: boolean,
): Promise<ResolvedSigningKey> {
  const keyOrigin = originOf(keyId);
  if (!keyOrigin) fail("keyId is not an HTTP(S) URL");

  const document = await fetchDocument(stripFragment(keyId), { bypassCache });
  if (!document) fail("Could not fetch actor or key document");

  if (looksLikeActorDocument(document)) {
    const actorUri = nonEmptyString(document["id"]);
    if (!actorUri) fail("Actor document has no id");
    if (originOf(actorUri) !== keyOrigin) {
      fail("Actor document served for keyId belongs to a different origin");
    }
    const entries = publicKeyEntries(document);
    let entry = entries.find((candidate) => candidate["id"] === keyId);
    // Some servers use the bare actor id as keyId; accept only when unambiguous.
    if (!entry && keyId === actorUri && entries.length === 1) entry = entries[0];
    if (!entry) {
      // FEP-521a: an Ed25519 Multikey listed in the actor's assertionMethod.
      const multikey = assertionMethodEntries(document).find((candidate) => candidate["id"] === keyId);
      if (multikey) {
        const controller = iriOf(multikey["controller"]);
        if (controller !== null && controller !== actorUri) {
          fail("Key entry owner does not match the actor that lists it");
        }
        return { actorUri, publicKeyPem: multikeyToPem(multikey) };
      }
    }
    if (!entry) fail("Actor document does not list the signing key");
    const entryOwner = iriOf(entry["owner"]) ?? iriOf(entry["controller"]);
    if (entryOwner !== null && entryOwner !== actorUri) {
      fail("Key entry owner does not match the actor that lists it");
    }
    const publicKeyPem = nonEmptyString(entry["publicKeyPem"]);
    if (!publicKeyPem || publicKeyPem.length > MAX_PUBLIC_KEY_PEM_LENGTH) {
      fail("Actor has no usable public key");
    }
    return { actorUri, publicKeyPem };
  }

  // Standalone key document.
  if (document["id"] !== keyId) fail("Key document id does not match keyId");
  if (nonEmptyString(document["publicKeyMultibase"]) && !nonEmptyString(document["publicKeyPem"])) {
    return resolveStandaloneMultikey(keyId, document, fetchDocument, bypassCache);
  }
  const publicKeyPem = nonEmptyString(document["publicKeyPem"]);
  if (!publicKeyPem || publicKeyPem.length > MAX_PUBLIC_KEY_PEM_LENGTH) {
    fail("Key document has no usable public key");
  }
  const ownerUri = iriOf(document["owner"]) ?? iriOf(document["controller"]);
  if (!ownerUri || !originOf(ownerUri)) fail("Key document has no owner");

  const owner = await fetchDocument(stripFragment(ownerUri), { bypassCache });
  if (!owner) fail("Could not fetch the key owner's actor document");
  if (owner["id"] !== ownerUri || !looksLikeActorDocument(owner)) {
    fail("Key owner document is not the claimed actor");
  }
  const ownerEntry = publicKeyEntries(owner).find((candidate) => candidate["id"] === keyId);
  if (!ownerEntry) fail("Claimed key owner does not list the signing key");
  const ownerPem = nonEmptyString(ownerEntry["publicKeyPem"]);
  if (ownerPem && normalizePem(ownerPem) !== normalizePem(publicKeyPem)) {
    fail("Claimed key owner lists a different key for this keyId");
  }
  return { actorUri: ownerUri, publicKeyPem };
}

function assertionMethodEntries(actor: JsonRecord): JsonRecord[] {
  const raw = actor["assertionMethod"];
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  return list.filter(isRecord);
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase58(value: string): Uint8Array | null {
  if (value.length === 0 || value.length > 128) return null;
  const bytes: number[] = [0];
  for (const char of value) {
    const digit = BASE58_ALPHABET.indexOf(char);
    if (digit < 0) return null;
    let carry = digit;
    for (let i = 0; i < bytes.length; i += 1) {
      carry += bytes[i]! * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const char of value) {
    if (char !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

/**
 * An Ed25519 Multikey (`publicKeyMultibase` = "z" + base58btc of the
 * multicodec 0xed01 prefix and the 32-byte key) as an SPKI PEM.
 */
function multikeyToPem(entry: JsonRecord): string {
  const multibase = nonEmptyString(entry["publicKeyMultibase"]);
  if (!multibase || !multibase.startsWith("z")) fail("Multikey has no usable public key");
  const decoded = decodeBase58(multibase.slice(1));
  if (!decoded || decoded.length !== 34 || decoded[0] !== 0xed || decoded[1] !== 0x01) {
    fail("Multikey is not a supported Ed25519 key");
  }
  try {
    return createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(decoded.subarray(2)).toString("base64url") },
      format: "jwk",
    })
      .export({ type: "spki", format: "pem" })
      .toString();
  } catch {
    fail("Multikey has no usable public key");
  }
}

/** A standalone Multikey document; its controller must list it in assertionMethod. */
async function resolveStandaloneMultikey(
  keyId: string,
  document: JsonRecord,
  fetchDocument: LegacyDocumentFetcher,
  bypassCache: boolean,
): Promise<ResolvedSigningKey> {
  const publicKeyPem = multikeyToPem(document);
  const ownerUri = iriOf(document["controller"]) ?? iriOf(document["owner"]);
  if (!ownerUri || !originOf(ownerUri)) fail("Key document has no owner");
  const owner = await fetchDocument(stripFragment(ownerUri), { bypassCache });
  if (!owner) fail("Could not fetch the key owner's actor document");
  if (owner["id"] !== ownerUri || !looksLikeActorDocument(owner)) {
    fail("Key owner document is not the claimed actor");
  }
  const raw = owner["assertionMethod"];
  const listed = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).find(
    (candidate) => iriOf(candidate) === keyId,
  );
  if (!listed) fail("Claimed key owner does not list the signing key");
  if (isRecord(listed) && nonEmptyString(listed["publicKeyMultibase"])) {
    if (listed["publicKeyMultibase"] !== document["publicKeyMultibase"]) {
      fail("Claimed key owner lists a different key for this keyId");
    }
  }
  return { actorUri: ownerUri, publicKeyPem };
}

function verifyRsaSignature(signingString: string, publicKeyPem: string, signature: string): boolean {
  try {
    const verifier = createVerify("RSA-SHA256");
    verifier.update(signingString);
    return verifier.verify(publicKeyPem, signature, "base64");
  } catch {
    return false;
  }
}

export async function verifyLegacyHttpSignature(
  envelope: LegacySignatureEnvelope,
  options: LegacySignatureVerifierOptions,
): Promise<LegacySignatureVerificationResult> {
  const timeWindowMs =
    Number.isFinite(options.timeWindowMs) && (options.timeWindowMs as number) > 0
      ? (options.timeWindowMs as number)
      : DEFAULT_SIGNATURE_TIME_WINDOW_MS;
  let keyId: string | undefined;

  try {
    const signatureHeader = envelope.headers["signature"];
    if (!signatureHeader) fail("Missing Signature header");
    if (Buffer.byteLength(signatureHeader, "utf8") > MAX_SIGNATURE_HEADER_BYTES) {
      fail("Signature header too large");
    }

    const params = parseSignatureHeader(signatureHeader);
    if (!params) fail("Invalid Signature header format");
    keyId = params["keyid"];
    const signature = params["signature"];
    const headersParam = params["headers"];
    if (!keyId || !signature || !headersParam) fail("Invalid Signature header format");
    if (keyId.length > MAX_KEY_ID_LENGTH || signature.length > MAX_SIGNATURE_VALUE_LENGTH) {
      fail("Signature header parameter too large");
    }

    const algorithm = params["algorithm"]?.toLowerCase();
    if (algorithm !== undefined && !SUPPORTED_ALGORITHMS.has(algorithm)) {
      fail(`Unsupported signature algorithm: ${algorithm.slice(0, 32)}`);
    }

    const signedHeaders = headersParam.toLowerCase().split(/\s+/).filter(Boolean);
    if (signedHeaders.length === 0 || signedHeaders.length > MAX_SIGNED_HEADERS) {
      fail("Invalid signed header list");
    }
    const signed = new Set(signedHeaders);

    // --- Coverage ---------------------------------------------------------
    if (!signed.has("(request-target)")) fail("(request-target) must be signed");
    if (!signed.has("date") && !signed.has("(created)")) {
      fail("Date or (created) must be signed");
    }
    const hasBody = envelope.body.length > 0 || BODY_METHODS.has(envelope.method.toLowerCase());
    if (hasBody && !signed.has("digest")) fail("Digest must be signed for requests with a body");

    // --- Freshness (relative to ingress receipt time) ---------------------
    const receivedAt = envelope.receivedAt;
    if (!Number.isFinite(receivedAt) || receivedAt <= 0) fail("Envelope has no receipt time");

    if (signed.has("date")) {
      const dateHeader = envelope.headers["date"];
      const signedAt = dateHeader ? Date.parse(dateHeader) : Number.NaN;
      if (!Number.isFinite(signedAt)) fail("Signed Date header is missing or invalid");
      if (signedAt > receivedAt + timeWindowMs) fail("Signature Date is too far in the future");
      if (signedAt < receivedAt - timeWindowMs) fail("Signature Date is too old");
    }

    const createdMs = parseUnixSeconds(params["created"], "created");
    if (createdMs !== null) {
      if (createdMs > receivedAt + timeWindowMs) fail("Signature (created) is in the future");
      if (createdMs < receivedAt - timeWindowMs) fail("Signature (created) is too old");
    } else if (signed.has("(created)")) {
      fail("(created) is signed but has no created parameter");
    }
    const expiresMs = parseUnixSeconds(params["expires"], "expires");
    if (expiresMs !== null && expiresMs < receivedAt) fail("Signature has expired");

    // --- Body integrity ---------------------------------------------------
    const digestHeader = envelope.headers["digest"];
    if (signed.has("digest") || digestHeader) {
      if (!digestHeader) fail("Signed Digest header is missing");
      verifyDigest(digestHeader, envelope.body);
    }

    const signingString = buildSigningString(envelope, signedHeaders, params);

    // --- Key resolution + signature check ---------------------------------
    // First attempt may use cached documents; on any failure retry once with
    // fresh documents so key rotation does not cause permanent rejection.
    let lastError = "Signature verification failed";
    for (const bypassCache of [false, true]) {
      let resolved: ResolvedSigningKey;
      try {
        resolved = await resolveSigningKey(keyId, options.fetchDocument, bypassCache);
      } catch (err) {
        if (err instanceof TemporaryKeyFetchError) {
          return { valid: false, keyId, error: err.message, temporary: true };
        }
        if (!(err instanceof VerificationFailure)) throw err;
        lastError = err.message;
        continue;
      }
      if (verifyRsaSignature(signingString, resolved.publicKeyPem, signature)) {
        return { valid: true, actorUri: resolved.actorUri, keyId };
      }
      lastError = "Signature verification failed";
    }
    return { valid: false, keyId, error: lastError };
  } catch (err) {
    if (err instanceof VerificationFailure) {
      return { valid: false, ...(keyId ? { keyId } : {}), error: err.message };
    }
    return {
      valid: false,
      ...(keyId ? { keyId } : {}),
      error: `Verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
