/**
 * Inbound HTTP Signature verification for the sidecar's own (non-Fedify)
 * ingress: RFC 9421 when the request carries `Signature-Input`, draft-cavage
 * otherwise. Both bind the verified actor to the actor that owns the key and
 * judge freshness by the ingress receipt time.
 */

import {
  verifyLegacyHttpSignature,
  type LegacySignatureEnvelope,
  type LegacySignatureVerificationResult,
  type LegacySignatureVerifierOptions,
} from "./legacy-http-signature-verifier.js";
import { hasRfc9421Signature, verifyRfc9421HttpSignature } from "./rfc9421-http-signature-verifier.js";
import { rememberInboundRfc9421 } from "../signing/signature-format-memory.js";

export async function verifyInboundHttpSignature(
  envelope: LegacySignatureEnvelope,
  options: LegacySignatureVerifierOptions,
): Promise<LegacySignatureVerificationResult> {
  if (!hasRfc9421Signature(envelope.headers)) return verifyLegacyHttpSignature(envelope, options);
  const result = await verifyRfc9421HttpSignature(envelope, options);
  // A server that signs RFC 9421 verifies it too: sign later deliveries to it that way.
  if (result.valid) void rememberInboundRfc9421(result.actorUri ?? result.keyId);
  return result;
}
