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

export function verifyInboundHttpSignature(
  envelope: LegacySignatureEnvelope,
  options: LegacySignatureVerifierOptions,
): Promise<LegacySignatureVerificationResult> {
  return hasRfc9421Signature(envelope.headers)
    ? verifyRfc9421HttpSignature(envelope, options)
    : verifyLegacyHttpSignature(envelope, options);
}
