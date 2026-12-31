/** Inactive original witness proof/replay, distinct from pure queue codec. */
import stable from "fast-json-stable-stringify";
import { stripUnverifiedSyntheticVerification, type InboundEnvelope } from "../queue/sidecar-redis-queue.js";
import { verifyPublishedManagedOriginalCreate, type FetchManagedProofDocument } from "./managed-original-create-proof.js";
import { transport, observation, selectedScope, projectionDigest, deriveManagedOrdinaryProjection,
  parseManagedOriginalWitness, MAX_MANAGED_ORIGINAL_BYTES, type ManagedOriginalWitness } from "./managed-original-witness-codec.js";
export { deriveManagedOrdinaryProjection, parseManagedOriginalWitness, type ManagedOriginalWitness } from "./managed-original-witness-codec.js";
type CandidateEnvelope = Omit<InboundEnvelope,"managedOriginal"> & { managedOriginal?: unknown };

/** Inactive fixture entry: actual cryptographic verification, no caller-supplied
 * proof boolean/evidence object. Scope must be a trusted current provider
 * observation supplied by the eventual bridge, not from presented JSON. */
export async function buildManagedOriginalWitness(input: {
  body: string; normalizedBody: string; scope: unknown; verification: unknown;
}, fetchFresh: FetchManagedProofDocument): Promise<ManagedOriginalWitness | null> {
  try {
    const scope = observation(input.scope), received = transport(input.verification);
    if (!scope || !received || received.actorUri !== scope.authorUri) return null;
    const projection = deriveManagedOrdinaryProjection(input.body, received.source, scope);
    if (!projection || typeof input.normalizedBody !== "string" || Buffer.byteLength(input.normalizedBody) > MAX_MANAGED_ORIGINAL_BYTES ||
        projectionDigest(projection) !== projectionDigest(input.normalizedBody)) return null;
    const evidence = await verifyPublishedManagedOriginalCreate({ rawBody: input.body, normalizedBody: input.normalizedBody,
      transportActorUri: received.actorUri, scope }, fetchFresh);
    if (!evidence) return null;
    return { ...evidence, witnessVersion: 2, transportSource: received.source,
      transportActorUri: received.actorUri, transportVerifiedAt: received.verifiedAt };
  } catch { return null; }
}

/** Retry/restart decoding never authorizes the old receipt. Fresh provider
 * scope and fresh current author assertion proof must match all exact evidence. */
export async function reverifyManagedOriginalWitness(input: { witness: unknown; body: string; verification: unknown; currentScope: unknown },
  fetchFresh: FetchManagedProofDocument): Promise<ManagedOriginalWitness | null> {
  const prior = parseManagedOriginalWitness(input.witness, input.body, input.verification);
  const current = observation(input.currentScope);
  if (!prior || !current || stable(selectedScope(prior)) !== stable(current)) return null;
  const projection = deriveManagedOrdinaryProjection(input.body, prior.transportSource, current);
  if (!projection) return null;
  const fresh = await buildManagedOriginalWitness({ body: input.body, normalizedBody: projection,
    scope: current, verification: input.verification }, fetchFresh);
  return fresh && stable(fresh) === stable(prior) ? fresh : null;
}

/** Inactive fixture helper applies the same no-downgrade rule when a
 * malformed candidate is examined separately from the queue codec. */
export function stripUntrustedManagedWitness(envelope: CandidateEnvelope): CandidateEnvelope {
  const ordinary = stripUnverifiedSyntheticVerification(envelope as InboundEnvelope) as CandidateEnvelope;
  if(!Object.hasOwn(ordinary,"managedOriginal"))return ordinary;
  const witness = parseManagedOriginalWitness(ordinary.managedOriginal, ordinary.body, ordinary.verification);
  if (witness) return ordinary;
  const { managedOriginal: _discarded, verification:_untrusted, ...without } = ordinary;
  void [_discarded,_untrusted];
  return without;
}
