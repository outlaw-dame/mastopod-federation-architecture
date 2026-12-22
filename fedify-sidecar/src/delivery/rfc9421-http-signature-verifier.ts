/**
 * RFC 9421 (HTTP Message Signatures) verifier for the sidecar's own inbound
 * path, beside the draft-cavage verifier.
 *
 * Senders such as Fedify-based servers, Mastodon 4.5+ and Mitra sign with
 * `Signature-Input` / `Signature`. The sidecar-native path used to understand
 * only draft-cavage, so those deliveries were refused unless they happened to
 * reach Fedify's inbox handler.
 *
 * Same security properties as the draft-cavage verifier:
 *
 *  1. Key ownership is bound to the actor (resolveSigningKey): the verified
 *     actor is the actor whose own document lists the key, never the key
 *     document's self-declared owner.
 *  2. Freshness: `created` is required and must be within the time window of
 *     the ingress receipt time; an `expires` in the past is refused.
 *  3. Coverage: `@method` and the target (`@target-uri`, or `@authority` /
 *     `host` with `@path` / `@request-target`) must be signed, and
 *     `content-digest` must be signed and match the body for a request with a
 *     body. Component parameters (`;sf`, `;key`, `;bs`, `;req`, ...) are not
 *     supported and refused rather than guessed at.
 *  4. Algorithms: rsa-v1_5-sha256, rsa-pss-sha512, ecdsa-p256-sha256 and
 *     ed25519, checked against the key's type (an `alg` that does not fit
 *     the key is refused; with no `alg` the key type decides).
 *
 * Network safety stays the caller's job (fetchDocument).
 *
 * Fedify's own verifyRequest was considered: it does not check `expires` (and
 * required no target/digest coverage before 2.4.7), it would parse every key document through
 * JSON-LD (with its own context fetches outside the sidecar's egress policy),
 * and the ownership rule above would still need our resolver, so the key
 * documents would be processed twice. Fedify's signRequest is used in the
 * tests as an independent signer.
 */

import { createHash, createPublicKey, verify as cryptoVerify, constants, type KeyObject } from "node:crypto";
import { decodeDict, serializeInnerList } from "structured-field-values";
import {
  DEFAULT_SIGNATURE_TIME_WINDOW_MS,
  TemporaryKeyFetchError,
  VerificationFailure,
  fail,
  resolveSigningKey,
  type LegacySignatureEnvelope,
  type LegacySignatureVerificationResult,
  type LegacySignatureVerifierOptions,
  type ResolvedSigningKey,
} from "./legacy-http-signature-verifier.js";

const MAX_HEADER_BYTES = 8 * 1024;
const MAX_SIGNATURES = 3;
const MAX_COMPONENTS = 32;
const MAX_KEY_ID_LENGTH = 4096;
const MAX_SIGNATURE_BYTES = 1024;
const BODY_METHODS = new Set(["post", "put", "patch"]);
const SUPPORTED_DERIVED = new Set([
  "@method",
  "@target-uri",
  "@authority",
  "@scheme",
  "@request-target",
  "@path",
  "@query",
]);

type Algorithm = "rsa-v1_5-sha256" | "rsa-pss-sha512" | "ecdsa-p256-sha256" | "ed25519";
const SUPPORTED_ALGORITHMS = new Set<Algorithm>([
  "rsa-v1_5-sha256",
  "rsa-pss-sha512",
  "ecdsa-p256-sha256",
  "ed25519",
]);

interface SfItem {
  value: unknown;
  params: Record<string, unknown> | null;
}

function isSfItem(value: unknown): value is SfItem {
  return typeof value === "object" && value !== null && "value" in value;
}

/** Whether a request carries an RFC 9421 signature (as opposed to draft-cavage). */
export function hasRfc9421Signature(headers: Record<string, string>): boolean {
  return typeof headers["signature-input"] === "string";
}

function decodeDictionary(header: string, name: string): Record<string, unknown> {
  if (Buffer.byteLength(header, "utf8") > MAX_HEADER_BYTES) fail(`${name} header too large`);
  try {
    const decoded = decodeDict(header) as unknown;
    if (!decoded || typeof decoded !== "object" || decoded instanceof Map) fail(`Invalid ${name} header`);
    return decoded as Record<string, unknown>;
  } catch (err) {
    if (err instanceof VerificationFailure) throw err;
    fail(`Invalid ${name} header`);
  }
}

function targetScheme(headers: Record<string, string>): string {
  const forwarded = headers["x-forwarded-proto"]?.split(",")[0]?.trim().toLowerCase();
  return forwarded === "http" || forwarded === "https" ? forwarded : "https";
}

function targetAuthority(headers: Record<string, string>, scheme: string): string {
  const host = headers["host"]?.trim().toLowerCase();
  if (!host) fail("Request has no Host header");
  // RFC 9421 §2.2.3: the default port is omitted.
  if (scheme === "https" && host.endsWith(":443")) return host.slice(0, -4);
  if (scheme === "http" && host.endsWith(":80")) return host.slice(0, -3);
  return host;
}

function splitTarget(path: string): { path: string; query: string } {
  const index = path.indexOf("?");
  return index === -1 ? { path, query: "" } : { path: path.slice(0, index), query: path.slice(index + 1) };
}

function componentValue(name: string, envelope: LegacySignatureEnvelope): string {
  const scheme = targetScheme(envelope.headers);
  const target = splitTarget(envelope.path);
  switch (name) {
    case "@method":
      return envelope.method.toUpperCase();
    case "@scheme":
      return scheme;
    case "@authority":
      return targetAuthority(envelope.headers, scheme);
    case "@target-uri":
      return `${scheme}://${targetAuthority(envelope.headers, scheme)}${envelope.path}`;
    case "@request-target":
      return envelope.path;
    case "@path":
      return target.path;
    case "@query":
      return `?${target.query}`;
    default: {
      const value = envelope.headers[name];
      if (typeof value !== "string") fail(`Signed header "${name}" is missing from the request`);
      return value.trim();
    }
  }
}

function verifyContentDigest(header: string, body: string): void {
  const digests = decodeDictionary(header, "Content-Digest");
  let recognized = 0;
  for (const [algorithm, member] of Object.entries(digests)) {
    const nodeAlgorithm = algorithm === "sha-256" ? "sha256" : algorithm === "sha-512" ? "sha512" : null;
    if (!nodeAlgorithm) continue;
    if (!isSfItem(member) || !(member.value instanceof Uint8Array)) fail("Invalid Content-Digest header");
    recognized += 1;
    const expected = createHash(nodeAlgorithm).update(body, "utf8").digest();
    if (!expected.equals(Buffer.from(member.value))) fail("Content-Digest mismatch");
  }
  if (recognized === 0) fail("Content-Digest header has no supported algorithm");
}

function keyAlgorithm(key: KeyObject): Algorithm | null {
  switch (key.asymmetricKeyType) {
    case "rsa":
      return "rsa-v1_5-sha256";
    case "ed25519":
      return "ed25519";
    case "ec":
      return key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? "ecdsa-p256-sha256" : null;
    default:
      return null;
  }
}

function algorithmFitsKey(algorithm: Algorithm, key: KeyObject): boolean {
  switch (algorithm) {
    case "rsa-v1_5-sha256":
      return key.asymmetricKeyType === "rsa";
    case "rsa-pss-sha512":
      return key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss";
    case "ed25519":
      return key.asymmetricKeyType === "ed25519";
    case "ecdsa-p256-sha256":
      return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  }
}

function verifyWithKey(
  declared: Algorithm | null,
  publicKeyPem: string,
  base: Buffer,
  signature: Buffer,
): boolean {
  let key: KeyObject;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    return false;
  }
  const algorithm = declared ?? keyAlgorithm(key);
  if (!algorithm || !algorithmFitsKey(algorithm, key)) return false;
  try {
    switch (algorithm) {
      case "rsa-v1_5-sha256":
        return cryptoVerify("sha256", base, key, signature);
      case "rsa-pss-sha512":
        return cryptoVerify(
          "sha512",
          base,
          { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 },
          signature,
        );
      case "ecdsa-p256-sha256":
        return cryptoVerify("sha256", base, { key, dsaEncoding: "ieee-p1363" }, signature);
      case "ed25519":
        return cryptoVerify(null, base, key, signature);
    }
  } catch {
    return false;
  }
}

interface PreparedSignature {
  keyId: string;
  algorithm: Algorithm | null;
  base: Buffer;
  signature: Buffer;
}

/** Check one labelled signature's metadata and build its signature base. */
function prepareSignature(
  label: string,
  input: unknown,
  signatureMember: unknown,
  envelope: LegacySignatureEnvelope,
  timeWindowMs: number,
): PreparedSignature {
  if (!isSfItem(input) || !Array.isArray(input.value)) fail(`Signature-Input ${label} is not an inner list`);
  const params = input.params ?? {};

  const keyId = params["keyid"];
  if (typeof keyId !== "string" || keyId.length === 0) fail("Signature has no keyid");
  if (keyId.length > MAX_KEY_ID_LENGTH) fail("Signature keyid too large");

  const declaredAlg = params["alg"];
  let algorithm: Algorithm | null = null;
  if (declaredAlg !== undefined) {
    if (typeof declaredAlg !== "string" || !SUPPORTED_ALGORITHMS.has(declaredAlg as Algorithm)) {
      fail(`Unsupported signature algorithm: ${String(declaredAlg).slice(0, 32)}`);
    }
    algorithm = declaredAlg as Algorithm;
  }

  // --- Freshness (relative to ingress receipt time) ---------------------
  const receivedAt = envelope.receivedAt;
  if (!Number.isFinite(receivedAt) || receivedAt <= 0) fail("Envelope has no receipt time");
  const created = params["created"];
  if (typeof created !== "number" || !Number.isInteger(created)) fail("Signature has no created parameter");
  const createdMs = created * 1000;
  if (createdMs > receivedAt + timeWindowMs) fail("Signature created is in the future");
  if (createdMs < receivedAt - timeWindowMs) fail("Signature created is too old");
  const expires = params["expires"];
  if (expires !== undefined) {
    if (typeof expires !== "number" || !Number.isInteger(expires)) fail("Invalid expires parameter");
    if (expires * 1000 < receivedAt) fail("Signature has expired");
  }

  // --- Coverage ---------------------------------------------------------
  const components: string[] = [];
  if (input.value.length === 0 || input.value.length > MAX_COMPONENTS) fail("Invalid covered component list");
  for (const component of input.value) {
    if (!isSfItem(component) || typeof component.value !== "string") fail("Invalid covered component");
    if (component.params && Object.keys(component.params).length > 0) {
      fail(`Unsupported component parameters on "${component.value.slice(0, 64)}"`);
    }
    const name = component.value;
    if (name !== name.toLowerCase()) fail("Covered component names must be lowercase");
    if (name.startsWith("@") && !SUPPORTED_DERIVED.has(name)) {
      fail(`Unsupported derived component: ${name.slice(0, 64)}`);
    }
    if (name === "@signature-params") fail("@signature-params cannot be a covered component");
    if (components.includes(name)) fail("Duplicate covered component");
    components.push(name);
  }
  const covered = new Set(components);
  if (!covered.has("@method")) fail("@method must be signed");
  const coversTarget =
    covered.has("@target-uri")
    || ((covered.has("@authority") || covered.has("host"))
      && (covered.has("@path") || covered.has("@request-target")));
  if (!coversTarget) fail("The request target (@target-uri, or @authority with @path) must be signed");
  const hasBody = envelope.body.length > 0 || BODY_METHODS.has(envelope.method.toLowerCase());
  if (hasBody && !covered.has("content-digest")) {
    fail("content-digest must be signed for requests with a body");
  }

  // --- Body integrity ---------------------------------------------------
  const contentDigest = envelope.headers["content-digest"];
  if (covered.has("content-digest") || (hasBody && contentDigest)) {
    if (!contentDigest) fail("Signed Content-Digest header is missing");
    verifyContentDigest(contentDigest, envelope.body);
  }

  // --- Signature value ---------------------------------------------------
  if (!isSfItem(signatureMember) || !(signatureMember.value instanceof Uint8Array)) {
    fail(`Signature ${label} is missing or not a byte sequence`);
  }
  const signature = Buffer.from(signatureMember.value);
  if (signature.length === 0 || signature.length > MAX_SIGNATURE_BYTES) fail("Invalid signature value");

  // --- Signature base (RFC 9421 §2.5) ------------------------------------
  const lines = components.map((name) => `"${name}": ${componentValue(name, envelope)}`);
  let params_: string;
  try {
    params_ = serializeInnerList(input);
  } catch {
    fail("Signature-Input cannot be serialized");
  }
  lines.push(`"@signature-params": ${params_}`);
  for (const line of lines) {
    if (/[\r\n]/.test(line)) fail("Signed component value contains a line break");
  }

  return { keyId, algorithm, base: Buffer.from(lines.join("\n"), "utf8"), signature };
}

export async function verifyRfc9421HttpSignature(
  envelope: LegacySignatureEnvelope,
  options: LegacySignatureVerifierOptions,
): Promise<LegacySignatureVerificationResult> {
  const timeWindowMs =
    Number.isFinite(options.timeWindowMs) && (options.timeWindowMs as number) > 0
      ? (options.timeWindowMs as number)
      : DEFAULT_SIGNATURE_TIME_WINDOW_MS;
  let lastKeyId: string | undefined;
  let lastError = "Signature verification failed";

  try {
    const inputHeader = envelope.headers["signature-input"];
    const signatureHeader = envelope.headers["signature"];
    if (!inputHeader) fail("Missing Signature-Input header");
    if (!signatureHeader) fail("Missing Signature header");
    const inputs = decodeDictionary(inputHeader, "Signature-Input");
    const signatures = decodeDictionary(signatureHeader, "Signature");
    const labels = Object.keys(inputs).slice(0, MAX_SIGNATURES);
    if (labels.length === 0) fail("Signature-Input has no signatures");

    // Key lookups are shared across labels naming the same key.
    const resolved = new Map<string, ResolvedSigningKey | VerificationFailure>();
    const resolve = async (keyId: string, bypassCache: boolean) => {
      const cacheKey = `${bypassCache ? "fresh" : "any"} ${keyId}`;
      const hit = resolved.get(cacheKey);
      if (hit) return hit;
      let outcome: ResolvedSigningKey | VerificationFailure;
      try {
        outcome = await resolveSigningKey(keyId, options.fetchDocument, bypassCache);
      } catch (err) {
        if (!(err instanceof VerificationFailure)) throw err;
        outcome = err;
      }
      resolved.set(cacheKey, outcome);
      return outcome;
    };

    for (const label of labels) {
      let prepared: PreparedSignature;
      try {
        prepared = prepareSignature(label, inputs[label], signatures[label], envelope, timeWindowMs);
      } catch (err) {
        if (!(err instanceof VerificationFailure)) throw err;
        lastError = err.message;
        continue;
      }
      lastKeyId = prepared.keyId;
      // First attempt may use cached documents; on failure retry once with
      // fresh documents so key rotation does not cause permanent rejection.
      for (const bypassCache of [false, true]) {
        let key: ResolvedSigningKey | VerificationFailure;
        try {
          key = await resolve(prepared.keyId, bypassCache);
        } catch (err) {
          if (err instanceof TemporaryKeyFetchError) {
            return { valid: false, keyId: prepared.keyId, error: err.message, temporary: true };
          }
          throw err;
        }
        if (key instanceof VerificationFailure) {
          lastError = key.message;
          continue;
        }
        if (verifyWithKey(prepared.algorithm, key.publicKeyPem, prepared.base, prepared.signature)) {
          return { valid: true, actorUri: key.actorUri, keyId: prepared.keyId };
        }
        lastError = "Signature verification failed";
      }
    }
    return { valid: false, ...(lastKeyId ? { keyId: lastKeyId } : {}), error: lastError };
  } catch (err) {
    if (err instanceof VerificationFailure) {
      return { valid: false, ...(lastKeyId ? { keyId: lastKeyId } : {}), error: err.message };
    }
    return {
      valid: false,
      ...(lastKeyId ? { keyId: lastKeyId } : {}),
      error: `Verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
