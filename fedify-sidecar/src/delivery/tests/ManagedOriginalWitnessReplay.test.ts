/** Isolated schema/replay unit qualification; actual broker replacement and
 * existing queue/worker quarantine are independently covered by the AOF fixture. */
vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});
import { createHash } from "node:crypto";
import { generateCryptoKeyPair, preloadedContexts, signObject } from "@fedify/fedify";
import { Create, Multikey } from "@fedify/fedify/vocab";
import { describe, expect, it, vi } from "vitest";
import { createInboundEnvelope } from "../../queue/sidecar-redis-queue.js";
import { buildManagedOriginalWitness, deriveManagedOrdinaryProjection, parseManagedOriginalWitness,
  reverifyManagedOriginalWitness, stripUntrustedManagedWitness } from "../managed-original-witness.js";

const AS = "https://www.w3.org/ns/activitystreams", DI = "https://w3id.org/security/data-integrity/v2";
const AUTHOR = "https://remote.example/bob", OWNER = "https://local.example/alice";
const ROOT = OWNER + "/posts/root", KEY = AUTHOR + "#ed";
const SCOPE = { version: "published-managed-v2" as const, ownerUri: OWNER, rootUri: ROOT, rootCreateUri: OWNER + "/activities/root-create",
  historyUri: ROOT + "/context/managed-history", parentUri: ROOT, authorUri: AUTHOR,
  activityUri: AUTHOR + "/activities/reply", objectUri: AUTHOR + "/posts/reply", epoch: "1".repeat(64), rootRawSha: "3".repeat(64), audienceMode: "public-followers" as const, followersUri: OWNER+"/followers" };

async function fixture() {
  const key = await generateCryptoKeyPair("Ed25519");
  const loader = async (url: string) => {
    const document = (preloadedContexts as Record<string, unknown>)[url];
    if (!document) throw Error("Unknown fixture context");
    return { documentUrl: url, contextUrl: null, document };
  };
  const published = await new Multikey({ id: new URL(KEY), controller: new URL(AUTHOR), publicKey: key.publicKey })
    .toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
  const { "@context": _context, ...assertionMethod } = published;
  void _context;
  const actor = { "@context": [AS, "https://w3id.org/security/v1", "https://w3id.org/security/multikey/v1",
    { assertionMethod: { "@id": "https://w3id.org/security#assertionMethod", "@type": "@id" } }],
    type: "Person", id: AUTHOR, assertionMethod: [assertionMethod] };
  const object = await Create.fromJsonLd({ "@context": [AS, DI], type: "Create", id: SCOPE.activityUri, actor: AUTHOR,
    context: SCOPE.historyUri, to: [AS + "#Public"], cc:[SCOPE.followersUri],
    object: { type: "Note", id: SCOPE.objectUri, attributedTo: AUTHOR, inReplyTo: ROOT, content: "Disposable signed reply", to: [AS + "#Public"],cc:[SCOPE.followersUri] } },
  { contextLoader: loader, documentLoader: loader });
  const signed = await signObject(object, key.privateKey, new URL(KEY), { contextLoader: loader, documentLoader: loader });
  const nativeWire = await signed.toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
  const nativeAliasBody = JSON.stringify(nativeWire);
  // A fixture whose actual wire uses both full Public IRIs verifies exactly.
  // Native alias-wire compatibility alone cannot make a durable witness.
  const body = JSON.stringify({ ...nativeWire, to: AS + "#Public",
    object: { ...(nativeWire["object"] as Record<string, unknown>), to: AS + "#Public" } });
  const fresh = async (url: string) => url === AUTHOR ? { resolvedUrl: url, document: structuredClone(actor) } : null;
  const revoked = async (url: string) => url === AUTHOR ? {
    resolvedUrl: url, document: { ...actor, assertionMethod: [] },
  } : null;
  return { body, nativeAliasBody, fresh, revoked };
}

describe("inactive managed original witness schema/replay", () => {
  it.each(["fedify-v2", "sidecar-native"] as const)("binds one original body and deterministically reconstructs %s ordinary projection", async source => {
    const f = await fixture();
    const verification = { source, actorUri: AUTHOR, verifiedAt: Date.now() };
    const normalizedBody = deriveManagedOrdinaryProjection(f.body, source, SCOPE)!;
    const input = { body: f.body, normalizedBody, scope: SCOPE, verification };
    expect(await buildManagedOriginalWitness({ ...input, body: f.nativeAliasBody }, f.fresh)).toBeNull();
    const witness = await buildManagedOriginalWitness(input, f.fresh);
    expect(witness).toMatchObject({ witnessVersion: 2, ...SCOPE, transportSource: source, transportActorUri: AUTHOR, verificationMethod: KEY });
    expect(witness?.originalDigest).toBe(createHash("sha256").update(f.body).digest("hex"));
    expect(witness).not.toHaveProperty("body");
    expect(witness).not.toHaveProperty("projection");
    // Schema serialization only; actual Redis queue/restart remains unqualified.
    const wire = JSON.parse(JSON.stringify(witness));
    expect(parseManagedOriginalWitness(wire, f.body, verification)).toEqual(witness);
    expect(await reverifyManagedOriginalWitness({ witness: wire, body: f.body, verification, currentScope: SCOPE }, f.fresh)).toEqual(witness);
    expect(parseManagedOriginalWitness({ ...wire, verified: true }, f.body, verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, witnessVersion: 1 }, f.body, verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, historyUri: ROOT+"/context/history" }, f.body, verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, audienceMode: "public-only", followersUri:null }, f.body, verification)).toBeNull();
    expect(parseManagedOriginalWitness(wire, f.body, { ...verification, managedProofVerified: true })).toBeNull();
    expect(parseManagedOriginalWitness(wire, f.body + " ", verification)).toBeNull();
    expect(await buildManagedOriginalWitness({ ...input, normalizedBody: f.body.replace("Disposable signed reply", "changed") }, f.fresh)).toBeNull();
    expect(await buildManagedOriginalWitness({ ...input, scope: { ...SCOPE, verified: true } }, f.fresh)).toBeNull();
    expect(await buildManagedOriginalWitness({ ...input, verification: { ...verification, arbitraryInnerProof: true } }, f.fresh)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, normalizedDigest: "2".repeat(64) }, f.body, verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, createDigest:"2".repeat(64) },f.body,verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, proofDigest:"2".repeat(64) },f.body,verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, activityUri:AUTHOR+"/activities/other" },f.body,verification)).toBeNull();
    expect(parseManagedOriginalWitness({ ...wire, verificationMethod:AUTHOR+"#other" },f.body,verification)).toBeNull();
    expect(parseManagedOriginalWitness(wire, f.body, { ...verification, verifiedAt: verification.verifiedAt + 1 })).toBeNull();
    expect(await reverifyManagedOriginalWitness({ witness: wire, body: f.body, verification, currentScope: null }, f.fresh)).toBeNull();
    expect(await reverifyManagedOriginalWitness({ witness: wire, body: f.body, verification, currentScope: { ...SCOPE, epoch: "2".repeat(64) } }, f.fresh)).toBeNull();
    expect(await reverifyManagedOriginalWitness({ witness: wire, body: f.body, verification, currentScope: { ...SCOPE, rootRawSha: "4".repeat(64) } }, f.fresh)).toBeNull();
    expect(await reverifyManagedOriginalWitness({ witness: wire, body: f.body, verification, currentScope: { ...SCOPE, audienceMode:"public-only",followersUri:null } }, f.fresh)).toBeNull();
    expect(await reverifyManagedOriginalWitness({ witness: wire, body: f.body, verification, currentScope: SCOPE }, f.revoked)).toBeNull();
    expect(await reverifyManagedOriginalWitness({ witness: { ...wire, createDigest: "2".repeat(64) }, body: f.body, verification, currentScope: SCOPE }, f.fresh)).toBeNull();
  });

  it("drops candidate metadata from all existing synthetic producer classes even when verification is absent", async () => {
    const f = await fixture();
    const verification = { source: "sidecar-native" as const, actorUri: AUTHOR, verifiedAt: Date.now() };
    const witness = await buildManagedOriginalWitness({ body: f.body, normalizedBody: f.body, scope: SCOPE, verification }, f.fresh);
    expect(witness).not.toBeNull();
    const base = createInboundEnvelope({ method: "POST", path: "/users/alice/inbox", body: f.body,
      headers: {}, remoteIp: "127.0.0.1", verification });
    const valid = { ...base, managedOriginal: witness };
    expect(stripUntrustedManagedWitness(valid).managedOriginal).toEqual(witness);
    const syntheticHeaders: Record<string, string>[] = [{ "x-origin-reconciliation": "true" }, { "x-backfill-source": "fixture" }, { "x-sidecar-benchmark": "1" }];
    for (const headers of syntheticHeaders) {
      expect(stripUntrustedManagedWitness({ ...valid, headers }).managedOriginal).toBeUndefined();
      expect(stripUntrustedManagedWitness({ ...valid, headers, verification: undefined }).managedOriginal).toBeUndefined();
    }
    expect(stripUntrustedManagedWitness({ ...valid, body: f.body.replace("Disposable", "Changed") }).managedOriginal).toBeUndefined();
  });
});
