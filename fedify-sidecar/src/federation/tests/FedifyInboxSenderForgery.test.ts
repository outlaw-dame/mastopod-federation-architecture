/**
 * Fedify inbox path: a delivery must only be handed to the sidecar queue as
 * "verified" for the actor that actually owns the signing key.
 *
 * Regression test for GHSA-q9f8-5hc7-898f (fixed in @fedify/fedify 2.1.24):
 * before the fix, Fedify trusted a key document's self-declared `owner`, so an
 * attacker could publish `{ id: <their key>, owner: <victim> }`, sign with
 * their own key, and the sidecar would enqueue the activity with
 * verifiedActorUri = <victim>.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import Fastify, { type FastifyInstance } from "fastify";
import {
  MemoryKvStore,
  exportSpki,
  generateCryptoKeyPair,
  preloadedContexts,
  signRequest,
} from "@fedify/fedify";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerFedifyRoutes } from "../FedifyFastifyBridge.js";
import {
  createFedifyAdapter,
  type VerifiedInboxDelivery,
} from "../FedifyFederationAdapter.js";

const LOCAL_DOMAIN = "fed.example.com";
const VICTIM = "https://victim.example/users/alice";
const VICTIM_KEY = `${VICTIM}#main-key`;
const ATTACKER = "https://evil.example/users/mallory";
const ATTACKER_ACTOR_KEY = `${ATTACKER}#main-key`;
const ATTACKER_STANDALONE_KEY = "https://evil.example/keys/1";

const AS_CONTEXT = "https://www.w3.org/ns/activitystreams";
const SEC_CONTEXT = "https://w3id.org/security/v1";

let victimKeys: CryptoKeyPair;
let attackerKeys: CryptoKeyPair;
let documents: Map<string, unknown>;

function actorDocument(id: string, keyId: string, publicKeyPem: string) {
  return {
    "@context": [AS_CONTEXT, SEC_CONTEXT],
    id,
    type: "Person",
    preferredUsername: id.split("/").pop(),
    inbox: `${id}/inbox`,
    outbox: `${id}/outbox`,
    publicKey: { id: keyId, owner: id, publicKeyPem },
  };
}

function createActivity(actor: string, idOrigin = new URL(actor).origin) {
  const suffix = Math.random().toString(36).slice(2);
  return {
    "@context": AS_CONTEXT,
    id: `${idOrigin}/activities/${suffix}`,
    type: "Create",
    actor,
    to: [`https://${LOCAL_DOMAIN}/users/bob`],
    object: {
      id: `${idOrigin}/notes/${suffix}`,
      type: "Note",
      attributedTo: actor,
      to: [`https://${LOCAL_DOMAIN}/users/bob`],
      content: "hello",
    },
  };
}

function buildApp(enqueue: ReturnType<typeof vi.fn>): FastifyInstance {
  const adapter = createFedifyAdapter(new MemoryKvStore(), {
    domain: LOCAL_DOMAIN,
    activityPodsUrl: "http://activitypods.internal",
    activityPodsToken: "test-token",
    enqueueVerifiedInbox: enqueue as unknown as (d: VerifiedInboxDelivery) => Promise<void>,
    // Deterministic in-memory "remote" documents instead of network fetches.
    // JSON-LD contexts come from Fedify's preloaded set (no network).
    documentLoaderFactory: () => async (url: string) => {
      if (Object.prototype.hasOwnProperty.call(preloadedContexts, url)) {
        return { contextUrl: null, documentUrl: url, document: preloadedContexts[url] };
      }
      const key = url.split("#")[0]!;
      const document = documents.get(key);
      if (document === undefined) {
        throw new Error(`No test document for ${url}`);
      }
      return { contextUrl: null, documentUrl: key, document };
    },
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

async function deliver(
  app: FastifyInstance,
  activity: Record<string, unknown>,
  privateKey: CryptoKey,
  keyId: string,
) {
  const body = JSON.stringify(activity);
  const unsigned = new Request(`https://${LOCAL_DOMAIN}/inbox`, {
    method: "POST",
    headers: { "content-type": "application/activity+json" },
    body,
  });
  const signed = await signRequest(unsigned, privateKey, new URL(keyId));
  const headers: Record<string, string> = { "x-forwarded-proto": "https" };
  signed.headers.forEach((value, name) => {
    headers[name] = value;
  });
  headers["host"] = LOCAL_DOMAIN;
  return app.inject({ method: "POST", url: "/inbox", headers, payload: body });
}

describe("Fedify inbox: sender forgery is rejected (GHSA-q9f8-5hc7-898f)", () => {
  beforeAll(async () => {
    victimKeys = await generateCryptoKeyPair("RSASSA-PKCS1-v1_5");
    attackerKeys = await generateCryptoKeyPair("RSASSA-PKCS1-v1_5");
  });

  beforeEach(async () => {
    const victimPem = await exportSpki(victimKeys.publicKey);
    const attackerPem = await exportSpki(attackerKeys.publicKey);
    documents = new Map<string, unknown>([
      [VICTIM, actorDocument(VICTIM, VICTIM_KEY, victimPem)],
      [ATTACKER, actorDocument(ATTACKER, ATTACKER_ACTOR_KEY, attackerPem)],
      [
        ATTACKER_STANDALONE_KEY,
        {
          "@context": SEC_CONTEXT,
          id: ATTACKER_STANDALONE_KEY,
          type: "CryptographicKey",
          // The forgery: the attacker's key claims to belong to the victim.
          owner: VICTIM,
          publicKeyPem: attackerPem,
        },
      ],
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("accepts a legitimate delivery signed by the actor's own key", async () => {
    const enqueue = vi.fn().mockResolvedValue({ envelopeId: "env-1" });
    const app = buildApp(enqueue);

    const response = await deliver(app, createActivity(VICTIM), victimKeys.privateKey, VICTIM_KEY);

    expect(response.statusCode).toBeGreaterThanOrEqual(200);
    expect(response.statusCode).toBeLessThan(300);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({ verifiedActorUri: VICTIM, path: "/inbox" });
  });

  it("does not acknowledge a verified inbox request until the durable handoff resolves", async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const enqueue = vi.fn(async () => {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
      return { envelopeId: "durable" };
    });
    const app = buildApp(enqueue);
    try {
      let finished = false;
      const response = deliver(app, createActivity(VICTIM), victimKeys.privateKey, VICTIM_KEY)
        .then(result => { finished = true; return result; });
      await started;
      await Promise.resolve();
      expect(finished).toBe(false);
      release();
      expect((await response).statusCode).toBeLessThan(300);
      expect(enqueue).toHaveBeenCalledTimes(1);
    } finally {
      release?.();
      await app.close();
    }
  });

  it("returns an unsuccessful response when durable handoff fails and accepts a subsequent retry", async () => {
    const enqueue = vi.fn().mockRejectedValueOnce(Error("fixture queue unavailable"))
      .mockResolvedValue({ envelopeId: "retried" });
    const app = buildApp(enqueue);
    try {
      const activity = createActivity(VICTIM);
      const failed = await deliver(app, activity, victimKeys.privateKey, VICTIM_KEY);
      expect(failed.statusCode).toBeGreaterThanOrEqual(500);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const retried = await deliver(app, activity, victimKeys.privateKey, VICTIM_KEY);
      expect(retried.statusCode).toBeLessThan(300);
      expect(enqueue).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it("rejects a key document that claims the victim as owner but is not listed by the victim", async () => {
    const enqueue = vi.fn().mockResolvedValue({ envelopeId: "env-2" });
    const app = buildApp(enqueue);

    const response = await deliver(
      app,
      createActivity(VICTIM),
      attackerKeys.privateKey,
      ATTACKER_STANDALONE_KEY,
    );

    expect(response.statusCode).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects an activity whose actor differs from the owner of a valid signing key", async () => {
    const enqueue = vi.fn().mockResolvedValue({ envelopeId: "env-3" });
    const app = buildApp(enqueue);

    // Signed correctly by the attacker's own actor key, but claims actor = victim.
    const response = await deliver(
      app,
      createActivity(VICTIM),
      attackerKeys.privateKey,
      ATTACKER_ACTOR_KEY,
    );

    expect(response.statusCode).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects a delivery signed with the attacker's key but naming the victim's keyId", async () => {
    const enqueue = vi.fn().mockResolvedValue({ envelopeId: "env-4" });
    const app = buildApp(enqueue);

    const response = await deliver(
      app,
      createActivity(VICTIM),
      attackerKeys.privateKey,
      VICTIM_KEY,
    );

    expect(response.statusCode).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
