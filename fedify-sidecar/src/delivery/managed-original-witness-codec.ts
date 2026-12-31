/** Inactive bounded managed witness shape/byte codec. No runtime proof
 * verification or queue import; current proof is independently reverified. */
import { createHash } from "node:crypto";
import stable from "fast-json-stable-stringify";
import type { PublishedManagedCreateScope, PublishedManagedCreateProofEvidence } from "./managed-original-create-proof.js";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
export const MAX_MANAGED_ORIGINAL_BYTES = 256 * 1024;
const hex = /^[0-9a-f]{64}$/u;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
const keysExactly = (value: Json, names: readonly string[]) =>
  Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
const uriScopeKeys = ["ownerUri", "rootUri", "rootCreateUri", "historyUri", "parentUri", "activityUri", "authorUri", "objectUri"] as const;
const scopeKeys = ["version", ...uriScopeKeys, "epoch", "rootRawSha", "audienceMode", "followersUri"] as const;
const evidenceKeys = ["verificationMethod", "createDigest", "proofDigest", "originalDigest", "normalizedDigest"] as const;
const witnessKeys = ["witnessVersion", ...scopeKeys, ...evidenceKeys, "transportSource", "transportActorUri", "transportVerifiedAt"] as const;
export type RoutedManagedObservation = PublishedManagedCreateScope;
export type ManagedTransportSource = "fedify-v2" | "sidecar-native";
interface Transport { source: ManagedTransportSource; actorUri: string; verifiedAt: number }
export interface ManagedOriginalWitness extends PublishedManagedCreateProofEvidence {
  witnessVersion: 2; transportSource: ManagedTransportSource; transportActorUri: string; transportVerifiedAt: number;
}
export function transport(value: unknown): Transport | null {
  const v = record(value);
  if (!v || !keysExactly(v, ["source", "actorUri", "verifiedAt"]) ||
      (v["source"] !== "fedify-v2" && v["source"] !== "sidecar-native") ||
      typeof v["actorUri"] !== "string" || !Number.isSafeInteger(v["verifiedAt"]) ||
      Number(v["verifiedAt"]) <= 0) return null;
  return v as unknown as Transport;
}
function httpsUri(value: unknown, fragment = false) {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.href === value && !url.username && !url.password &&
      !url.search && (fragment || !url.hash) ? url : null;
  } catch { return null; }
}
export function observation(value: unknown): RoutedManagedObservation | null {
  const v = record(value);
  if (!v || !keysExactly(v, scopeKeys) || v["version"] !== "published-managed-v2" ||
      typeof v["epoch"] !== "string" || !hex.test(v["epoch"]) ||
      typeof v["rootRawSha"] !== "string" || !hex.test(v["rootRawSha"]) ||
      !uriScopeKeys.every(name => httpsUri(v[name]))) return null;
  const s = v as unknown as RoutedManagedObservation;
  if (!s.rootUri.startsWith(s.ownerUri + "/") || !s.rootCreateUri.startsWith(s.ownerUri + "/") ||
      s.rootCreateUri === s.rootUri || s.parentUri !== s.rootUri || s.historyUri !== s.rootUri + "/context/managed-history" ||
      new URL(s.activityUri).origin !== new URL(s.authorUri).origin ||
      new URL(s.objectUri).origin !== new URL(s.authorUri).origin ||
      new URL(s.ownerUri).origin === new URL(s.authorUri).origin ||
      !["public-only", "public-followers"].includes(s.audienceMode) ||
      (s.audienceMode === "public-only" ? s.followersUri !== null :
        s.followersUri !== s.ownerUri + "/followers")) return null;
  return s;
}
export function selectedScope(w: ManagedOriginalWitness): RoutedManagedObservation {
  return { version: w.version, ownerUri: w.ownerUri, rootUri: w.rootUri, rootCreateUri: w.rootCreateUri, historyUri: w.historyUri,
    parentUri: w.parentUri, activityUri: w.activityUri, authorUri: w.authorUri, objectUri: w.objectUri, epoch: w.epoch,
    rootRawSha: w.rootRawSha, audienceMode: w.audienceMode, followersUri: w.followersUri };
}
function publicOnly(value: unknown): boolean {
  const entries = Array.isArray(value) ? value : [value];
  return entries.length === 1 && typeof entries[0] === "string" && [PUBLIC, "as:Public", "Public"].includes(entries[0]);
}
/** The only admitted ordinary projection transform is the observed pinned
 * Fedify Public alias expansion; raw ingress retains its original map.
 * The witness always binds the exact original string separately. */
export function deriveManagedOrdinaryProjection(body: string, source: ManagedTransportSource, scope: RoutedManagedObservation): string | null {
  if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > MAX_MANAGED_ORIGINAL_BYTES) return null;
  try {
    const value = record(JSON.parse(body)), note = record(value?.["object"]);
    if (!value || !note || JSON.stringify(value) !== body || !publicOnly(value["to"]) || !publicOnly(note["to"])) return null;
    for(const addressed of [value,note]){
      if(["bto","bcc","audience"].some(name=>Object.hasOwn(addressed,name)))return null;
      if(scope.audienceMode==="public-only"?Object.hasOwn(addressed,"cc"):
        (Array.isArray(addressed["cc"])?addressed["cc"].length!==1||addressed["cc"][0]!==scope.followersUri:addressed["cc"]!==scope.followersUri))return null;
    }
    return source === "sidecar-native" ? body :
      JSON.stringify({ ...value, to: PUBLIC, object: { ...note, to: PUBLIC } });
  } catch { return null; }
}
export function projectionDigest(body: string) { return digest(stable(JSON.parse(body))); }

/** Strict shape and byte binding on a deserialized candidate. Not proof or
 * admission. The eventual queue decoder must refuse malformed candidate data
 * without using arbitrary extra fields on the transport verification cast. */
export function parseManagedOriginalWitness(value: unknown, body: string, verification: unknown): ManagedOriginalWitness | null {
  try {
    const w = record(value), received = transport(verification);
    if (!w || !received || !keysExactly(w, witnessKeys) || w["witnessVersion"] !== 2 ||
        w["transportSource"] !== received.source || w["transportActorUri"] !== received.actorUri ||
        w["transportVerifiedAt"] !== received.verifiedAt) return null;
    const witness = w as unknown as ManagedOriginalWitness;
    if (!observation(selectedScope(witness)) || received.actorUri !== witness.authorUri ||
        !httpsUri(witness.verificationMethod, true) ||
        new URL(witness.verificationMethod).origin !== new URL(witness.authorUri).origin ||
        !evidenceKeys.slice(1).every(name => typeof w[name] === "string" && hex.test(w[name] as string))) return null;
    const projection = deriveManagedOrdinaryProjection(body, received.source, selectedScope(witness));
    if (!projection || digest(body) !== witness.originalDigest || projectionDigest(projection) !== witness.normalizedDigest) return null;
    const original=record(JSON.parse(body)),note=record(original?.["object"]),proof=record(original?.["proof"]);
    const bare=(value:unknown)=>typeof value==="string"?value:record(value)&&Object.keys(value as Json).length===1?(value as Json)["id"]:null;
    if(!original||!note||!proof||original["type"]!=="Create"||original["id"]!==witness.activityUri||
      bare(original["actor"])!==witness.authorUri||bare(original["context"])!==witness.historyUri||
      note["type"]!=="Note"||note["id"]!==witness.objectUri||bare(note["attributedTo"])!==witness.authorUri||
      bare(note["inReplyTo"])!==witness.parentUri||proof["verificationMethod"]!==witness.verificationMethod)return null;
    const {proof:_proof,...unsigned}=original;void _proof;
    if(digest(stable(unsigned))!==witness.createDigest||digest(stable(proof))!==witness.proofDigest)return null;
    return witness;
  } catch { return null; }
}


/** Synthetic producer flags never confer authenticated managed provenance. */
export function isSyntheticManagedEnvelope(headers:Record<string,string>):boolean{
  return headers["x-origin-reconciliation"]==="true"||
    typeof headers["x-backfill-source"]==="string"&&headers["x-backfill-source"].length>0||
    headers["x-sidecar-benchmark"]==="1";
}
