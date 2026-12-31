/**
 * The raw inbox ingress verifies the HTTP Signature before it answers:
 * 401 (not enqueued) for a bad or missing signature, 503 when the sender's
 * key could not be read just now, 202 with the verified actor otherwise.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { signRequest, signObject, generateCryptoKeyPair, preloadedContexts } from "@fedify/fedify";
import { Create, Multikey } from "@fedify/fedify/vocab";
import { classifyManagedOriginalCreateProof, verifyManagedOriginalCreate } from "../managed-original-create-proof.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TemporaryKeyFetchError,
  type LegacyDocumentFetcher,
} from "../legacy-http-signature-verifier.js";
import { createRawInboundIngressHandler, InboundIngressVerifier } from "../raw-inbound-ingress.js";
import { InboundWorker } from "../inbound-worker.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";

const SENDER = "https://remote.example/users/alice";
const SENDER_KEY = `${SENDER}#main-key`;
const HOST = "local.example";
const PATH = "/users/bob/inbox";

let senderKey: { publicPem: string; privateKey: KeyObject };
let otherKey: { publicPem: string; privateKey: KeyObject };

function actorDocument() {
  return {
    id: SENDER,
    type: "Person",
    preferredUsername: "alice",
    inbox: `${SENDER}/inbox`,
    outbox: `${SENDER}/outbox`,
    publicKey: { id: SENDER_KEY, owner: SENDER, publicKeyPem: senderKey.publicPem },
  };
}

function activityBody() {
  return JSON.stringify({
    "@context": "https://www.w3.org/ns/activitystreams",
    id: "https://remote.example/activities/1",
    type: "Create",
    actor: SENDER,
    object: { id: "https://remote.example/notes/1", type: "Note", content: "hi" },
  });
}

function cavageHeaders(body: string, privateKey: KeyObject): Record<string, string> {
  const headers: Record<string, string> = {
    host: HOST,
    date: new Date().toUTCString(),
    digest: `SHA-256=${createHash("sha256").update(body).digest("base64")}`,
    "content-type": "application/activity+json",
  };
  const signed = ["(request-target)", "host", "date", "digest"];
  const signer = createSign("RSA-SHA256");
  signer.update(
    signed.map((name) => (name === "(request-target)" ? `(request-target): post ${PATH}` : `${name}: ${headers[name]}`)).join("\n"),
  );
  headers["signature"] =
    `keyId="${SENDER_KEY}",algorithm="rsa-sha256",headers="${signed.join(" ")}",signature="${signer.sign(privateKey, "base64")}"`;
  return headers;
}

let mode: "ok" | "temporary" | "missing";
const fetchDocument: LegacyDocumentFetcher = async (url) => {
  if (mode === "temporary") throw new TemporaryKeyFetchError();
  if (mode === "missing") return null;
  return url === SENDER ? actorDocument() : null;
};

let app: FastifyInstance;
let queue: { enqueueInbound: ReturnType<typeof vi.fn<(envelope: InboundEnvelope) => Promise<void>>> };

async function buildApp(verifyBeforeAccept: boolean) {
  queue = { enqueueInbound: vi.fn<(envelope: InboundEnvelope) => Promise<void>>().mockResolvedValue(undefined) };
  const verificationFetcher = vi.fn((_signAs: string | null) => fetchDocument);
  const verifier = verifyBeforeAccept
    ? new InboundIngressVerifier({ loader: { verificationFetcher }, activityPodsUrl: `https://${HOST}`, domain: HOST })
    : null;
  const handler = createRawInboundIngressHandler({
    getQueue: () => queue,
    verifier,
    sendQueueCapacityResponse: () => false,
  });
  app = Fastify();
  app.addContentTypeParser(
    ["application/activity+json", "application/ld+json", "application/json"],
    { parseAs: "string" },
    (_req, body, done) => done(null, body),
  );
  app.post("/users/:username/inbox", async (request, reply) => {
    const { username } = request.params as { username: string };
    await handler(request, reply, `/users/${username}/inbox`);
  });
  await app.ready();
  return { verificationFetcher };
}

function post(headers: Record<string, string>, body: string) {
  return app.inject({ method: "POST", url: PATH, headers, payload: body });
}

beforeAll(() => {
  for (const target of ["sender", "other"] as const) {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pair = { publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
    if (target === "sender") senderKey = pair;
    else otherKey = pair;
  }
});

beforeEach(() => {
  mode = "ok";
});

afterEach(async () => {
  await app?.close();
});

describe("raw inbox ingress: verify before accepting", () => {
  it("enqueues a validly signed delivery with the verified actor and answers 202", async () => {
    const { verificationFetcher } = await buildApp(true);
    const body = activityBody();

    const response = await post(cavageHeaders(body, senderKey.privateKey), body);

    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ accepted: true });
    expect(queue.enqueueInbound).toHaveBeenCalledTimes(1);
    const envelope = queue.enqueueInbound.mock.calls[0]![0] as InboundEnvelope;
    expect(envelope.path).toBe(PATH);
    expect(envelope.verification).toMatchObject({ source: "sidecar-native", actorUri: SENDER });
    // The key fetch is signed as the local recipient.
    expect(verificationFetcher).toHaveBeenCalledWith(`https://${HOST}/users/bob`);
  });

  it("retains original signed Create through real raw HTTP authentication; transport signature cannot replace JCS proof", async () => {
    await buildApp(true);
    const as = "https://www.w3.org/ns/activitystreams", di = "https://w3id.org/security/data-integrity/v2";
    const mk = "https://w3id.org/security/multikey/v1";
    const ownerUri = "https://local.example/users/bob", rootUri = ownerUri + "/posts/root";
    const historyUri = rootUri + "/context/history", activityUri = SENDER + "/activities/managed";
    const objectUri = SENDER + "/posts/reply", edKeyId = SENDER + "#managed-ed";
    const scope = { ownerUri, rootUri, historyUri, parentUri: rootUri, activityUri, objectUri, authorUri: SENDER };
    const loader = async (url: string) => {
      const document = (preloadedContexts as Record<string, unknown>)[url];
      if (!document) throw Error("Unknown fixture context");
      return { documentUrl: url, contextUrl: null, document };
    };
    const ed = await generateCryptoKeyPair("Ed25519");
    const publicKey = await new Multikey({ id: new URL(edKeyId), controller: new URL(SENDER), publicKey: ed.publicKey })
      .toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
    const { "@context": _context, ...assertionMethod } = publicKey;
    const actor = { ...actorDocument(), "@context": [as, "https://w3id.org/security/v1", mk,
      { assertionMethod: { "@id": "https://w3id.org/security#assertionMethod", "@type": "@id" } }],
      assertionMethod: [assertionMethod] };
    const create = await Create.fromJsonLd({ "@context": [as, di], id: activityUri, type: "Create", actor: SENDER,
      context: historyUri, to: [as + "#Public"],
      object: { id: objectUri, type: "Note", attributedTo: SENDER, inReplyTo: rootUri, content: "synthetic reply", to: [as + "#Public"] } },
    { contextLoader: loader, documentLoader: loader });
    const signed = await signObject(create, ed.privateKey, new URL(edKeyId), { contextLoader: loader, documentLoader: loader });
    const nativeWire = await signed.toJsonLd({ contextLoader: loader }) as Record<string, unknown>;
    const aliasBody = JSON.stringify(nativeWire);
    const fresh = async (url: string) => url === SENDER ? { resolvedUrl: url, document: structuredClone(actor) } : null;
    expect(await classifyManagedOriginalCreateProof({ rawBody: aliasBody, normalizedBody: aliasBody,
      transportActorUri: SENDER, scope }, fresh)).toMatchObject({ grade: "public-alias-compatibility-only" });
    expect(await verifyManagedOriginalCreate({ rawBody: aliasBody, normalizedBody: aliasBody,
      transportActorUri: SENDER, scope }, fresh)).toBeNull();
    // Ordinary raw HTTP still queues the alias wire with valid transport.
    expect((await post(cavageHeaders(aliasBody, senderKey.privateKey), aliasBody)).statusCode).toBe(202);
    const aliasEnvelope = queue.enqueueInbound.mock.calls[0]![0] as InboundEnvelope;
    expect(aliasEnvelope.body).toBe(aliasBody);
    expect(await verifyManagedOriginalCreate({ rawBody: aliasEnvelope.body, normalizedBody: aliasEnvelope.body,
      transportActorUri: aliasEnvelope.verification!.actorUri, scope }, fresh)).toBeNull();
    // Actual raw HTTP sender transmits the already full-Public native map.
    const body = JSON.stringify({ ...nativeWire, to: as + "#Public",
      object: { ...(nativeWire["object"] as Record<string, unknown>), to: as + "#Public" } });
    expect((await post(cavageHeaders(body, senderKey.privateKey), body)).statusCode).toBe(202);
    const envelope = queue.enqueueInbound.mock.calls[1]![0] as InboundEnvelope;
    expect(envelope.body).toBe(body);
    expect(envelope.verification?.actorUri).toBe(SENDER);
    expect(await verifyManagedOriginalCreate({ rawBody: envelope.body, normalizedBody: JSON.stringify(JSON.parse(envelope.body)),
      transportActorUri: envelope.verification!.actorUri, scope }, fresh)).toMatchObject({ ...scope, verificationMethod: edKeyId });
    // An actual valid replacement HTTP signature alone is not author proof.
    const tampered = body.replace("synthetic reply", "modified reply");
    expect((await post(cavageHeaders(tampered, senderKey.privateKey), tampered)).statusCode).toBe(202);
    const changed = queue.enqueueInbound.mock.calls[2]![0] as InboundEnvelope;
    expect(changed.verification?.actorUri).toBe(SENDER);
    expect(await verifyManagedOriginalCreate({ rawBody: changed.body, normalizedBody: changed.body,
      transportActorUri: changed.verification!.actorUri, scope }, fresh)).toBeNull();
  });

  it("accepts an RFC 9421 delivery", async () => {
    await buildApp(true);
    const body = activityBody();
    const cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      senderKey.privateKey.export({ type: "pkcs8", format: "der" }),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      true,
      ["sign"],
    );
    const signed = await signRequest(
      new Request(`https://${HOST}${PATH}`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body,
      }),
      cryptoKey,
      new URL(SENDER_KEY),
      { spec: "rfc9421" },
    );
    const headers: Record<string, string> = { host: HOST };
    signed.headers.forEach((value, name) => {
      headers[name] = value;
    });

    const response = await post(headers, body);

    expect(response.statusCode).toBe(202);
    expect(queue.enqueueInbound).toHaveBeenCalledTimes(1);
  });

  it("answers 401 and enqueues nothing for a signature made with the wrong key", async () => {
    await buildApp(true);
    const body = activityBody();

    const response = await post(cavageHeaders(body, otherKey.privateKey), body);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: "Invalid HTTP signature" });
    expect(queue.enqueueInbound).not.toHaveBeenCalled();
  });

  it("answers 401 for a missing signature and for a body changed after signing", async () => {
    await buildApp(true);
    const body = activityBody();
    const unsigned = cavageHeaders(body, senderKey.privateKey);
    delete unsigned["signature"];
    expect((await post(unsigned, body)).statusCode).toBe(401);

    const tampered = await post(cavageHeaders(body, senderKey.privateKey), body.replace("hi", "pwned"));
    expect(tampered.statusCode).toBe(401);
    expect(queue.enqueueInbound).not.toHaveBeenCalled();
  });

  it("answers 401 when the key document does not exist", async () => {
    await buildApp(true);
    mode = "missing";
    const body = activityBody();
    expect((await post(cavageHeaders(body, senderKey.privateKey), body)).statusCode).toBe(401);
    expect(queue.enqueueInbound).not.toHaveBeenCalled();
  });

  it("answers 503 with Retry-After when the sender's key is temporarily unreachable", async () => {
    await buildApp(true);
    mode = "temporary";
    const body = activityBody();

    const response = await post(cavageHeaders(body, senderKey.privateKey), body);

    expect(response.statusCode).toBe(503);
    expect(response.headers["retry-after"]).toBe("60");
    expect(response.json()).toMatchObject({ code: "KEY_FETCH_UNAVAILABLE" });
    expect(queue.enqueueInbound).not.toHaveBeenCalled();
  });

  it("escape hatch (verifier off): accepts first, with no verification marker", async () => {
    await buildApp(false);
    const body = activityBody();

    const response = await post(cavageHeaders(body, otherKey.privateKey), body);

    expect(response.statusCode).toBe(202);
    const envelope = queue.enqueueInbound.mock.calls[0]![0] as InboundEnvelope;
    expect(envelope.verification).toBeUndefined();
  });
});

describe("InboundIngressVerifier", () => {
  it("answers busy beyond its in-flight limit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFetcher: LegacyDocumentFetcher = async () => {
      await gate;
      return actorDocument();
    };
    const verifier = new InboundIngressVerifier({
      loader: { verificationFetcher: () => slowFetcher },
      activityPodsUrl: `https://${HOST}`,
      maxInFlight: 1,
    });
    const body = activityBody();
    const envelope = {
      envelopeId: "e",
      method: "POST",
      path: PATH,
      headers: cavageHeaders(body, senderKey.privateKey),
      body,
      remoteIp: "203.0.113.1",
      receivedAt: Date.now(),
      attempt: 0,
      notBeforeMs: 0,
    };
    const first = verifier.verify(envelope);
    expect(await verifier.verify(envelope)).toEqual({ kind: "busy" });
    release();
    expect(await first).toEqual({ kind: "verified", actorUri: SENDER });
  });

  it("answers unavailable past its deadline, and keeps the slot until the work ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowFetcher: LegacyDocumentFetcher = async () => {
      await gate;
      return actorDocument();
    };
    const verifier = new InboundIngressVerifier({
      loader: { verificationFetcher: () => slowFetcher },
      activityPodsUrl: `https://${HOST}`,
      maxInFlight: 1,
      deadlineMs: 30,
    });
    const body = activityBody();
    const envelope = {
      envelopeId: "e",
      method: "POST",
      path: PATH,
      headers: cavageHeaders(body, senderKey.privateKey),
      body,
      remoteIp: "203.0.113.1",
      receivedAt: Date.now(),
      attempt: 0,
      notBeforeMs: 0,
    };
    expect(await verifier.verify(envelope)).toEqual({ kind: "unavailable", error: "Verification took too long" });
    expect(await verifier.verify(envelope)).toEqual({ kind: "busy" });
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await verifier.verify(envelope)).toEqual({ kind: "verified", actorUri: SENDER });
  });
});

describe("InboundWorker and the sidecar-native marker", () => {
  class Worker extends InboundWorker {
    verifyCalls = 0;
    protected override async verifySignature() {
      this.verifyCalls += 1;
      return { valid: false, error: "should not be called" };
    }
    run(envelope: InboundEnvelope) {
      return this.processEnvelope("msg-1", envelope);
    }
  }

  function makeWorker() {
    const queue = {
      ack: vi.fn().mockResolvedValue(undefined),
      moveToDlq: vi.fn().mockResolvedValue(undefined),
      enqueueInbound: vi.fn().mockResolvedValue(undefined),
      isDomainBlocked: vi.fn().mockResolvedValue(false),
      getCachedActorDoc: vi.fn().mockResolvedValue(null),
      cacheActorDoc: vi.fn().mockResolvedValue(undefined),
    } as any;
    const bridge = { forwardInboundActivity: vi.fn().mockResolvedValue({ status: 200 }) };
    const worker = new Worker(
      queue,
      { publishToStream1: vi.fn(), publishToStream2: vi.fn(), publishTombstone: vi.fn() } as any,
      {
        concurrency: 1,
        activityPodsUrl: `https://${HOST}`,
        activityPodsToken: "token",
        requestTimeoutMs: 5_000,
        userAgent: "test",
        domain: HOST,
        fedifyRuntimeIntegrationEnabled: false,
        activityPodsBridge: bridge,
      } as any,
    );
    return { worker, queue, bridge };
  }

  const baseEnvelope = (): InboundEnvelope => ({
    envelopeId: "env-1",
    method: "POST",
    path: PATH,
    headers: { host: HOST },
    body: JSON.stringify({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/9",
      type: "Follow",
      actor: SENDER,
      object: `https://${HOST}/users/bob`,
    }),
    remoteIp: "203.0.113.1",
    receivedAt: Date.now(),
    attempt: 0,
    notBeforeMs: 0,
  });

  it("trusts the ingress's verified actor and does not verify again", async () => {
    const { worker, bridge } = makeWorker();
    await worker.run({
      ...baseEnvelope(),
      verification: { source: "sidecar-native", actorUri: SENDER, verifiedAt: Date.now() },
    });
    expect(worker.verifyCalls).toBe(0);
    expect(bridge.forwardInboundActivity).toHaveBeenCalledTimes(1);
    expect(bridge.forwardInboundActivity.mock.calls[0]![2]).toBe(SENDER);
  });

  it("still refuses an activity whose actor is not the verified actor", async () => {
    const { worker, bridge, queue } = makeWorker();
    await worker.run({
      ...baseEnvelope(),
      verification: { source: "sidecar-native", actorUri: "https://other.example/users/eve", verifiedAt: Date.now() },
    });
    expect(bridge.forwardInboundActivity).not.toHaveBeenCalled();
    expect(queue.moveToDlq).toHaveBeenCalledWith("inbound", expect.anything(), expect.stringContaining("Verified actor mismatch"));
  });

  it("verifies an envelope with no marker itself", async () => {
    const { worker, bridge } = makeWorker();
    await worker.run(baseEnvelope());
    expect(worker.verifyCalls).toBe(1);
    expect(bridge.forwardInboundActivity).not.toHaveBeenCalled();
  });

  it("requeues instead of dead-lettering when the key was temporarily unreachable", async () => {
    const { worker, queue } = makeWorker();
    (worker as any).verifySignature = async () => ({ valid: false, error: "down", temporary: true });
    await worker.run(baseEnvelope());
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(queue.enqueueInbound).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
    expect(queue.ack).toHaveBeenCalledWith("inbound", "msg-1");
  });
});

describe("queue verification marker parsing", () => {
  it("keeps fedify-v2 and sidecar-native markers and drops anything else", async () => {
    const { RedisStreamsQueue } = await import("../../queue/sidecar-redis-queue-core.js");
    const queue = new RedisStreamsQueue({}) as any;
    const parse = (raw: unknown) => queue.parseInboundVerification(JSON.stringify(raw), "1-0");
    expect(parse({ source: "sidecar-native", actorUri: SENDER, verifiedAt: 1 })).toMatchObject({
      source: "sidecar-native",
    });
    expect(parse({ source: "fedify-v2", actorUri: SENDER, verifiedAt: 1 })).toMatchObject({ source: "fedify-v2" });
    expect(parse({ source: "self-claimed", actorUri: SENDER, verifiedAt: 1 })).toBeUndefined();
    expect(parse({ source: "sidecar-native", verifiedAt: 1 })).toBeUndefined();
  });
});
