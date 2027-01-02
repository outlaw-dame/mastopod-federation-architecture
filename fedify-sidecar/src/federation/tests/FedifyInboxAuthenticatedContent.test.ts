/**
 * Shared inbox (Fedify path): only content the sender authenticated may reach
 * the sidecar queue. Regression tests for the two advisories fixed in
 * @fedify/fedify 2.4.7:
 *
 *  - GHSA-hf54-gfqq-c65c: an RFC 9421 signature that leaves out the method,
 *    the target or the body digest must be refused.
 *  - GHSA-62r7-6m37-38m4: an activity authenticated by an Object Integrity
 *    Proof must be handed on as it was signed, not under a JSON-LD context
 *    that someone swapped in afterwards.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { createHash, webcrypto } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import {
  MemoryKvStore,
  exportSpki,
  generateCryptoKeyPair,
  preloadedContexts,
  signObject,
  verifyObject,
} from "@fedify/fedify";
import { Create, Multikey, Note } from "@fedify/fedify/vocab";
import { beforeAll, describe, expect, it, vi } from "vitest";
import stable from "fast-json-stable-stringify";
import { base58btc } from "multiformats/bases/base58";
import { classifyManagedOriginalCreateProof, verifyManagedOriginalCreate, verifyPublishedManagedOriginalCreate } from "../../delivery/managed-original-create-proof.js";
import { registerFedifyRoutes } from "../FedifyFastifyBridge.js";
import { createFedifyAdapter, type VerifiedInboxDelivery } from "../FedifyFederationAdapter.js";

const DOMAIN = "fed.example.com";
const ALICE = "https://remote.example/users/alice";
const RSA_KEY = `${ALICE}#main-key`;
const ED_KEY = `${ALICE}#ed25519-key`;

let rsa: CryptoKeyPair;
let ed: CryptoKeyPair;
let actor: Record<string, unknown>;

const loader = async (url: string) => {
  const preloaded = (preloadedContexts as Record<string, unknown>)[url];
  if (preloaded) return { contextUrl: null, documentUrl: url, document: preloaded };
  const documentUrl = url.split("#")[0]!;
  if (documentUrl !== ALICE) throw new Error(`No test document for ${url}`);
  return { contextUrl: null, documentUrl, document: actor };
};

function buildApp(
  enqueue: (delivery: VerifiedInboxDelivery) => Promise<{ envelopeId: string }>,
): FastifyInstance {
  const adapter = createFedifyAdapter(new MemoryKvStore(), {
    domain: DOMAIN,
    activityPodsUrl: "http://activitypods.internal",
    activityPodsToken: "test-token",
    enqueueVerifiedInbox: enqueue,
    documentLoaderFactory: () => loader,
  });
  const app = Fastify({ logger: false, trustProxy: true });
  app.addContentTypeParser(
    ["application/activity+json", "application/ld+json"],
    { parseAs: "string" },
    (_req, body, done) => done(null, body),
  );
  registerFedifyRoutes(app, adapter);
  return app;
}

async function post(body: string, headers: Record<string, string> = {}) {
  const deliveries: VerifiedInboxDelivery[] = [];
  const app = buildApp(async (delivery) => {
    deliveries.push(delivery);
    return { envelopeId: "test" };
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/inbox",
      headers: {
        host: DOMAIN,
        "x-forwarded-proto": "https",
        "content-type": "application/activity+json",
        ...headers,
      },
      payload: body,
    });
    return { status: response.statusCode, deliveries };
  } finally {
    await app.close();
  }
}

/** A correct RFC 9421 signature over exactly the given components. */
async function signatureHeaders(components: string[], body: string): Promise<Record<string, string>> {
  const digest = `sha-256=:${createHash("sha256").update(body).digest("base64")}:`;
  const values: Record<string, string> = {
    "@method": "POST",
    "@target-uri": `https://${DOMAIN}/inbox`,
    "@authority": DOMAIN,
    "@path": "/inbox",
    "content-digest": digest,
  };
  const covered = components.map((name) => `"${name}"`).join(" ");
  const params = `(${covered});created=${Math.floor(Date.now() / 1000)};keyid="${RSA_KEY}";alg="rsa-v1_5-sha256"`;
  const base = [
    ...components.map((name) => `"${name}": ${values[name]}`),
    `"@signature-params": ${params}`,
  ].join("\n");
  const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", rsa.privateKey, Buffer.from(base));
  return {
    "signature-input": `sig1=${params}`,
    signature: `sig1=:${Buffer.from(signature).toString("base64")}:`,
    "content-digest": digest,
  };
}

const activityBody = () =>
  JSON.stringify({
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://remote.example/activities/${Math.random().toString(36).slice(2)}`,
    type: "Create",
    actor: ALICE,
    object: { id: "https://remote.example/notes/1", type: "Note", attributedTo: ALICE, content: "hello" },
  });

describe("Fedify shared inbox: only authenticated content is queued", () => {
  beforeAll(async () => {
    rsa = await generateCryptoKeyPair("RSASSA-PKCS1-v1_5");
    ed = await generateCryptoKeyPair("Ed25519");
    const multikey = await new Multikey({
      id: new URL(ED_KEY),
      controller: new URL(ALICE),
      publicKey: ed.publicKey,
    }).toJsonLd({ contextLoader: loader });
    const { "@context": _context, ...assertionMethod } = multikey as Record<string, unknown>;
    actor = {
      "@context": [
        "https://www.w3.org/ns/activitystreams",
        "https://w3id.org/security/v1",
        "https://w3id.org/security/multikey/v1",
        { assertionMethod: { "@id": "https://w3id.org/security#assertionMethod", "@type": "@id" } },
      ],
      id: ALICE,
      type: "Person",
      preferredUsername: "alice",
      inbox: `${ALICE}/inbox`,
      outbox: `${ALICE}/outbox`,
      publicKey: { id: RSA_KEY, owner: ALICE, publicKeyPem: await exportSpki(rsa.publicKey) },
      assertionMethod: [assertionMethod],
    };
  });

  it.each([
    [["@method", "@target-uri", "content-digest"]],
    [["@method", "@authority", "@path", "content-digest"]],
  ])("accepts a signature covering %j", async (components) => {
    const body = activityBody();
    const { status, deliveries } = await post(body, await signatureHeaders(components, body));
    expect(status).toBeLessThan(300);
    expect(deliveries).toHaveLength(1);
  });

  it.each([
    ["nothing but the method", ["@method"]],
    ["no body digest", ["@method", "@target-uri"]],
    ["no target", ["@method", "content-digest"]],
    ["no method", ["@target-uri", "content-digest"]],
  ])("refuses a signature covering %s", async (_label, components) => {
    const body = activityBody();
    const { status, deliveries } = await post(body, await signatureHeaders(components, body));
    expect(status).toBe(401);
    expect(deliveries).toHaveLength(0);
  });

  async function signedByProof() {
    const activity = await signObject(
      new Create({
        id: new URL("https://remote.example/activities/proof"),
        actor: new URL(ALICE),
        object: new Note({
          id: new URL("https://remote.example/notes/2"),
          attribution: new URL(ALICE),
          content: "what Alice wrote",
        }),
      }),
      ed.privateKey,
      new URL(ED_KEY),
      { contextLoader: loader, documentLoader: loader },
    );
    return (await activity.toJsonLd({ contextLoader: loader })) as Record<string, unknown>;
  }

  it("accepts an activity authenticated by its own proof", async () => {
    const { status, deliveries } = await post(JSON.stringify(await signedByProof()));
    expect(status).toBeLessThan(300);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.verifiedActorUri).toBe(ALICE);
  });

  it("never queues a swapped-in JSON-LD context beside a valid proof", async () => {
    const signed = await signedByProof();
    const marker = "https://attacker.example/ns#";
    const tampered = {
      ...signed,
      // `content` now means something else to anyone reading the document.
      "@context": [signed["@context"], { content: `${marker}content` }].flat(),
      proof: { ...(signed["proof"] as object), "@context": signed["@context"] },
    };
    const { deliveries } = await post(JSON.stringify(tampered));
    for (const delivery of deliveries) expect(delivery.body).not.toContain(marker);
  });
  it("qualifies original direct managed Create proof from the real Fedify ingress without admitting it", async () => {
    const as = "https://www.w3.org/ns/activitystreams";
    const ownerUri = "https://fed.example.com/users/owner";
    const rootUri = ownerUri + "/posts/root";
    const historyUri = rootUri + "/context/history";
    const activityUri = ALICE + "/activities/managed-create";
    const objectUri = ALICE + "/posts/reply";
    const scope = { ownerUri, rootUri, historyUri, parentUri: rootUri, activityUri, authorUri: ALICE, objectUri };
    const typed = await Create.fromJsonLd({
      "@context": [as, "https://w3id.org/security/data-integrity/v2"], id: activityUri, type: "Create", actor: ALICE,
      context: historyUri, to: [as + "#Public"],
      object: { id: objectUri, type: "Note", attributedTo: ALICE, inReplyTo: rootUri, to: [as + "#Public"], content: "synthetic managed reply" },
    }, { contextLoader: loader, documentLoader: loader });
    const signed = await signObject(typed, ed.privateKey, new URL(ED_KEY), { contextLoader: loader, documentLoader: loader });
    const original = await signed.toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
    const rawBody = JSON.stringify(original);
    // Real existing Fastify + pinned Fedify proof verification and queue callback.
    const delivery = await post(rawBody);
    expect(delivery.status).toBeLessThan(300);
    expect(delivery.deliveries).toHaveLength(1);
    const forwarded = delivery.deliveries[0]!;
    const compatibilityInput = { rawBody, normalizedBody: forwarded.body, transportActorUri: forwarded.verifiedActorUri, scope };
    const fresh = async (url: string) => url === ALICE
      ? { document: structuredClone(actor), resolvedUrl: url } : null;
    expect(original["to"]).toBe("as:Public");
    expect(JSON.parse(forwarded.body)["to"]).toBe(as + "#Public");
    expect(await verifyObject(Create, original, { contextLoader: loader, documentLoader: loader })).not.toBeNull();
    const compatibility = await classifyManagedOriginalCreateProof(compatibilityInput, fresh);
    expect(compatibility).toMatchObject({ grade: "public-alias-compatibility-only", evidence: { ...scope, verificationMethod: ED_KEY } });
    expect(await verifyManagedOriginalCreate(compatibilityInput, fresh)).toBeNull();
    const oneFieldOnly = JSON.stringify({ ...original, to: as + "#Public" });
    expect(await classifyManagedOriginalCreateProof({ ...compatibilityInput, rawBody: oneFieldOnly }, fresh))
      .toMatchObject({ grade: "public-alias-compatibility-only" });
    expect(await verifyManagedOriginalCreate({ ...compatibilityInput, rawBody: oneFieldOnly }, fresh)).toBeNull();
    const wrongAudience = JSON.stringify({ ...original, to: "https://wrong.example/private" });
    expect(await classifyManagedOriginalCreateProof({ ...compatibilityInput, rawBody: wrongAudience }, fresh)).toBeNull();
    // This is a distinct actual fixture delivery whose raw wire already has
    // both full Public IRIs, not a reinterpretation of the earlier ingress.
    const fullBody = forwarded.body;
    const fullDelivery = await post(fullBody);
    expect(fullDelivery.status).toBeLessThan(300);
    expect(fullDelivery.deliveries).toHaveLength(1);
    const fullForward = fullDelivery.deliveries[0]!;
    const input = { rawBody: fullBody, normalizedBody: fullForward.body, transportActorUri: fullForward.verifiedActorUri, scope };
    const classified = await classifyManagedOriginalCreateProof(input, fresh);
    expect(classified).toMatchObject({ grade: "exact-original-jcs", evidence: { ...scope, verificationMethod: ED_KEY } });
    const evidence = await verifyManagedOriginalCreate(input, fresh);
    expect(evidence).toEqual(classified?.evidence);
    expect(evidence?.createDigest).toEqual(compatibility?.evidence.createDigest);
    expect(evidence?.originalDigest).not.toEqual(compatibility?.evidence.originalDigest);
    expect(await verifyManagedOriginalCreate(input, fresh)).toEqual(evidence); // same proof identity; no receipt/delivery
    expect(evidence?.createDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await verifyManagedOriginalCreate({ ...input, transportActorUri: ownerUri }, fresh)).toBeNull();
    expect(await verifyManagedOriginalCreate({ ...input, scope: { ...scope, parentUri: rootUri + "/wrong" } }, fresh)).toBeNull();
    expect(await verifyManagedOriginalCreate({ ...input, scope: { ...scope, activityUri: activityUri + "/wrong" } }, fresh)).toBeNull();
    expect(await verifyManagedOriginalCreate({ ...input, scope: { ...scope, historyUri: historyUri + "/wrong" } }, fresh)).toBeNull();
    const changed = JSON.stringify({ ...original, object: { ...(original["object"] as Record<string, unknown>), content: "tampered original" } });
    expect(await verifyManagedOriginalCreate({ ...input, normalizedBody: changed }, fresh)).toBeNull();
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: changed, normalizedBody: changed }, fresh)).toBeNull();
    const spoofed = JSON.stringify({ ...original, "@context": [...original["@context"] as unknown[], { actor: "https://wrong.example/actor" }] });
    expect(await verifyManagedOriginalCreate({ ...input, normalizedBody: spoofed }, fresh)).toBeNull();
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: spoofed, normalizedBody: spoofed }, fresh)).toBeNull();
    const nestedSpoof = JSON.stringify({ ...original, object: { ...(original["object"] as Record<string, unknown>), "@context": { attributedTo: "https://wrong.example/author" } } });
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: nestedSpoof, normalizedBody: nestedSpoof }, fresh)).toBeNull();
    // Independent W3C JCS compact AS/DI form using fixture-only WebCrypto.
    // This is not a second runtime signer; pinned Fedify must verify it.
    const compact = { "@context": [as, "https://w3id.org/security/data-integrity/v2"], id: activityUri, type: "Create",
      actor: ALICE, context: historyUri, to: as + "#Public", object: { id: objectUri, type: "Note",
        attributedTo: ALICE, inReplyTo: rootUri, content: "synthetic managed reply", to: as + "#Public" } };
    const options = { "@context": compact["@context"], type: "DataIntegrityProof", cryptosuite: "eddsa-jcs-2022",
      proofPurpose: "assertionMethod", verificationMethod: ED_KEY, created: "2026-01-01T00:00:00Z" };
    const sha = (value: object) => createHash("sha256").update(stable(value)).digest();
    const signature = await webcrypto.subtle.sign("Ed25519", ed.privateKey, Buffer.concat([sha(options), sha(compact)]));
    const compactBody = JSON.stringify({ ...compact, proof: { ...options, proofValue: base58btc.encode(new Uint8Array(signature)) } });
    const compactDelivered = await post(compactBody);
    expect(compactDelivered.status).toBeLessThan(300);
    expect(compactDelivered.deliveries).toHaveLength(1);
    const compactForward = compactDelivered.deliveries[0]!;
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: compactBody,
      normalizedBody: compactForward.body, transportActorUri: compactForward.verifiedActorUri }, fresh)).not.toBeNull();
    const exactAlias = { ...compact, to: "as:Public", object: { ...compact.object, to: "as:Public" } };
    const aliasSignature = await webcrypto.subtle.sign("Ed25519", ed.privateKey, Buffer.concat([sha(options), sha(exactAlias)]));
    const exactAliasBody = JSON.stringify({ ...exactAlias, proof: { ...options, proofValue: base58btc.encode(new Uint8Array(aliasSignature)) } });
    const aliasDelivery = await post(exactAliasBody);
    expect(aliasDelivery.status).toBeLessThan(300);
    expect(aliasDelivery.deliveries).toHaveLength(1);
    expect(await classifyManagedOriginalCreateProof({ ...input, rawBody: exactAliasBody,
      normalizedBody: aliasDelivery.deliveries[0]!.body, transportActorUri: aliasDelivery.deliveries[0]!.verifiedActorUri }, fresh))
      .toMatchObject({ grade: "exact-original-jcs" });
    // Distinct versioned provider-published scope, exact copied audience.
    const publishedScope={...scope,version:"published-managed-v2" as const,rootCreateUri:ownerUri+"/activities/root-create",
      historyUri:rootUri+"/context/managed-history",epoch:"1".repeat(64),rootRawSha:"2".repeat(64),
      audienceMode:"public-followers" as const,followersUri:ownerUri+"/followers"};
    const published={...compact,context:publishedScope.historyUri,cc:publishedScope.followersUri,object:{...compact.object,cc:publishedScope.followersUri}};
    const publishedSig=await webcrypto.subtle.sign("Ed25519",ed.privateKey,Buffer.concat([sha(options),sha(published)]));
    const publishedBody=JSON.stringify({...published,proof:{...options,proofValue:base58btc.encode(new Uint8Array(publishedSig))}});
    const publishedDelivery=await post(publishedBody);
    expect(publishedDelivery.status).toBeLessThan(300);
    expect(publishedDelivery.deliveries).toHaveLength(1);
    const publishedInput={rawBody:publishedBody,normalizedBody:publishedDelivery.deliveries[0]!.body,
      transportActorUri:publishedDelivery.deliveries[0]!.verifiedActorUri,scope:publishedScope};
    expect(await verifyPublishedManagedOriginalCreate(publishedInput,fresh)).toMatchObject({
      version:"published-managed-v2",rootRawSha:publishedScope.rootRawSha,epoch:publishedScope.epoch,
      audienceMode:"public-followers",followersUri:publishedScope.followersUri,verificationMethod:ED_KEY});
    expect(await verifyManagedOriginalCreate({...publishedInput,scope},fresh)).toBeNull();
    expect(await verifyPublishedManagedOriginalCreate({...publishedInput,scope:{...publishedScope,historyUri}},fresh)).toBeNull();
    expect(await verifyPublishedManagedOriginalCreate({...publishedInput,scope:{...publishedScope,followersUri:ownerUri+"/wrong"}},fresh)).toBeNull();
    expect(await verifyPublishedManagedOriginalCreate({...publishedInput,scope:{...publishedScope,audienceMode:"public-only",followersUri:null}},fresh)).toBeNull();
    expect(await verifyPublishedManagedOriginalCreate({...publishedInput,scope:{...publishedScope,epoch:"invalid"}},fresh)).toBeNull();
    const changedAudience=JSON.stringify({...JSON.parse(publishedInput.normalizedBody),cc:ownerUri+"/unreviewed"});
    expect(await verifyPublishedManagedOriginalCreate({...publishedInput,normalizedBody:changedAudience},fresh)).toBeNull();
    const publishedPublicScope={...publishedScope,audienceMode:"public-only" as const,followersUri:null};
    const publicPublished={...compact,context:publishedPublicScope.historyUri};
    const publicPublishedSig=await webcrypto.subtle.sign("Ed25519",ed.privateKey,Buffer.concat([sha(options),sha(publicPublished)]));
    const publicPublishedBody=JSON.stringify({...publicPublished,proof:{...options,proofValue:base58btc.encode(new Uint8Array(publicPublishedSig))}});
    const publicPublishedDelivery=await post(publicPublishedBody);
    expect(publicPublishedDelivery.deliveries).toHaveLength(1);
    expect(await verifyPublishedManagedOriginalCreate({rawBody:publicPublishedBody,normalizedBody:publicPublishedDelivery.deliveries[0]!.body,
      transportActorUri:publicPublishedDelivery.deliveries[0]!.verifiedActorUri,scope:publishedPublicScope},fresh)).not.toBeNull();
    expect(await verifyPublishedManagedOriginalCreate({...input,scope:publishedPublicScope},fresh)).toBeNull();

    expect(await verifyManagedOriginalCreate(input, async url => ({
      document: structuredClone(actor), resolvedUrl: url.replace("remote.example", "wrong.example"),
    }))).toBeNull();
    expect(await verifyManagedOriginalCreate(input, async url => ({
      document: { ...actor, assertionMethod: [] }, resolvedUrl: url,
    }))).toBeNull();
    expect(await verifyManagedOriginalCreate(input, async url => ({
      document: { ...actor, assertionMethod: (actor["assertionMethod"] as Record<string, unknown>[]).map(key =>
        ({ ...key, controller: ownerUri })) }, resolvedUrl: url,
    }))).toBeNull();
    expect(await verifyManagedOriginalCreate(input, async url => ({
      document: { ...actor, assertionMethod: (actor["assertionMethod"] as Record<string, unknown>[]).map(key =>
        ({ ...key, revoked: "2000-01-01T00:00:00Z" })) }, resolvedUrl: url,
    }))).toBeNull();
    // Separate published key resource (the existing provider's common form):
    // actor assertion and fresh key resource must agree, with no origin alias.
    const separateId = ALICE + "/public-key/managed";
    const keyDocument = await new Multikey({ id: new URL(separateId), controller: new URL(ALICE), publicKey: ed.publicKey })
      .toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
    const separateSigned = await signObject(typed, ed.privateKey, new URL(separateId), { contextLoader: loader, documentLoader: loader });
    const separateWire = await separateSigned.toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
    const separateBody = JSON.stringify({ ...separateWire, to: as + "#Public",
      object: { ...(separateWire["object"] as Record<string, unknown>), to: as + "#Public" } });
    const separateInput = { ...input, rawBody: separateBody, normalizedBody: separateBody };
    const actorWithReference = { ...actor, assertionMethod: [separateId] };
    const separateFresh = async (url: string) => url === ALICE
      ? { document: actorWithReference, resolvedUrl: url } : url === separateId ? { document: keyDocument, resolvedUrl: url } : null;
    expect(await verifyManagedOriginalCreate(separateInput, separateFresh)).toMatchObject({ verificationMethod: separateId });
    for (const conflicting of [
      { "https://w3id.org/security#expires": "2030-01-01T00:00:00Z" },
      { "https://w3id.org/security#expiration": "2030-01-01T00:00:00Z" },
      { "https://w3id.org/security#controller": ownerUri },
      { "@id": ownerUri },
      { "sec:owner": ownerUri },
    ]) {
      expect(await verifyManagedOriginalCreate(separateInput, async url => url === ALICE
        ? { document: actorWithReference, resolvedUrl: url } : url === separateId
          ? { document: { ...keyDocument, ...conflicting }, resolvedUrl: url } : null)).toBeNull();
    }
    const smuggledReference = JSON.stringify({ ...original, actor: { id: ALICE, "@context": { id: "https://wrong.example/id" } } });
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: smuggledReference, normalizedBody: smuggledReference }, fresh)).toBeNull();
    const duplicateActor = rawBody.slice(0, -1) + ',"actor":' + JSON.stringify(ALICE) + "}";
    expect(await verifyManagedOriginalCreate({ ...input, rawBody: duplicateActor }, fresh)).toBeNull();

    expect(await verifyManagedOriginalCreate(separateInput, async url => url === ALICE
      ? { document: { ...actor, assertionMethod: [keyDocument] }, resolvedUrl: url } : url === separateId
        ? { document: { ...keyDocument, revoked: "2000-01-01T00:00:00Z" }, resolvedUrl: url } : null)).toBeNull();

  });

});
