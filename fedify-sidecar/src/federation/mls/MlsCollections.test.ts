vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

vi.mock("undici", () => ({
  request: vi.fn(),
}));

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "undici";
import { registerKeyPackagesRoutes } from "./KeyPackagesFastifyBridge.js";
import { registerMlsMessagesRoutes, sanitizeMessageActivity } from "./MlsMessagesFastifyBridge.js";
import { normalizeMlsObject } from "./MlsCollectionPaging.js";

const OPTS = {
  activityPodsUrl: "http://activitypods.internal",
  activityPodsToken: "secret-token",
  domain: "fed.example.com",
  userAgent: "Fedify-Test/1.0",
  requestTimeoutMs: 1000,
};

function jsonResponse(value: unknown, statusCode = 200) {
  const payload = JSON.stringify(value);
  return { statusCode, headers: {}, body: { json: async () => value, text: async () => payload } } as never;
}

function keyPackage(n: number, extra: Record<string, unknown> = {}) {
  return {
    "@context": "https://pod.example.com/.well-known/context.jsonld",
    id: `https://pod.example.com/alice/data/mls-key-packages/kp${n}`,
    type: "KeyPackage",
    attributedTo: "https://pod.example.com/alice",
    mediaType: "message/mls",
    encoding: "base64",
    content: "AAECAwQ=",
    ciphersuite: "MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519",
    ...extra,
  };
}

function messageActivity(n: number, objectExtra: Record<string, unknown> = {}) {
  return {
    "@context": "https://pod.example.com/.well-known/context.jsonld",
    id: `https://remote.example/activities/${n}`,
    type: "Create",
    actor: "https://remote.example/users/bob",
    to: ["https://fed.example.com/users/alice"],
    object: {
      id: `https://remote.example/messages/${n}`,
      type: "PrivateMessage",
      mediaType: "message/mls",
      encoding: "base64",
      content: "BQYHCA==",
      ...objectExtra,
    },
  };
}

function signatureHeader(method: string, path: string, date: string, keyId: string, privateKey: KeyObject) {
  const signingString = `(request-target): ${method.toLowerCase()} ${path}\ndate: ${date}`;
  const signature = createSign("RSA-SHA256").update(signingString).sign(privateKey, "base64");
  return `keyId="${keyId}",headers="(request-target) date",signature="${signature}"`;
}

describe("MLS collection shapes", () => {
  it("keeps a spec KeyPackage and drops the Pod's own context", () => {
    const out = normalizeMlsObject(keyPackage(1), new Set(["KeyPackage"]));
    expect(out).not.toBeNull();
    expect(out).not.toHaveProperty("@context");
    expect(out?.["type"]).toBe("KeyPackage");
    expect(out?.["ciphersuite"]).toBe("MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519");
  });

  it("serves the older cipherSuite spelling under the spec's ciphersuite", () => {
    const { ciphersuite: _c, ...rest } = keyPackage(1);
    const out = normalizeMlsObject({ ...rest, cipherSuite: "X" }, new Set(["KeyPackage"]));
    expect(out?.["ciphersuite"]).toBe("X");
    expect(out).not.toHaveProperty("cipherSuite");
  });

  it("reads prefixed and full-IRI types", () => {
    expect(normalizeMlsObject(keyPackage(1, { type: "mls:KeyPackage" }), new Set(["KeyPackage"]))?.["type"]).toBe(
      "KeyPackage",
    );
    expect(
      normalizeMlsObject(
        keyPackage(1, { type: ["https://purl.archive.org/socialweb/mls#KeyPackage"] }),
        new Set(["KeyPackage"]),
      )?.["type"],
    ).toBe("KeyPackage");
  });

  it("drops objects a client can't use", () => {
    const types = new Set(["KeyPackage"]);
    expect(normalizeMlsObject(keyPackage(1, { type: "Note" }), types)).toBeNull();
    expect(normalizeMlsObject(keyPackage(1, { content: "not base64!" }), types)).toBeNull();
    expect(normalizeMlsObject(keyPackage(1, { mediaType: "text/plain" }), types)).toBeNull();
    expect(normalizeMlsObject(keyPackage(1, { id: "javascript:alert(1)" }), types)).toBeNull();
    expect(normalizeMlsObject("https://pod.example.com/x", types)).toBeNull();
  });

  it("keeps a Create of a PrivateMessage and drops anything else", () => {
    expect(sanitizeMessageActivity(messageActivity(1))?.["object"]).toMatchObject({ type: "PrivateMessage" });
    expect(sanitizeMessageActivity({ ...messageActivity(1), type: "Announce" })).toBeNull();
    expect(sanitizeMessageActivity(messageActivity(1, { type: "Note" }))).toBeNull();
    expect(sanitizeMessageActivity({ ...messageActivity(1), object: "https://remote.example/messages/1" })).toBeNull();
    expect(sanitizeMessageActivity({ ...messageActivity(1), actor: undefined })).toBeNull();
  });
});

describe("GET /users/:identifier/keyPackages", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("is public and embeds the first page with a next link", async () => {
    const app = Fastify({ logger: false });
    registerKeyPackagesRoutes(app, OPTS);
    vi.mocked(request).mockResolvedValueOnce(
      jsonResponse({ actorUri: "https://pod.example.com/alice", items: [keyPackage(2), keyPackage(1)], next: "abc_DEF-1" }),
    );

    const response = await app.inject({ method: "GET", url: "/users/alice/keyPackages?limit=2" });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body["@context"]).toEqual([
      "https://www.w3.org/ns/activitystreams",
      "https://purl.archive.org/socialweb/mls",
    ]);
    expect(body.type).toBe("OrderedCollection");
    expect(body.id).toBe("https://fed.example.com/users/alice/keyPackages");
    expect(body.first.type).toBe("OrderedCollectionPage");
    expect(body.first.orderedItems.map((i: { id: string }) => i.id)).toEqual([
      "https://pod.example.com/alice/data/mls-key-packages/kp2",
      "https://pod.example.com/alice/data/mls-key-packages/kp1",
    ]);
    expect(body.first.next).toBe("https://fed.example.com/users/alice/keyPackages?cursor=abc_DEF-1&limit=2");
    expect(vi.mocked(request).mock.calls[0]?.[0]).toBe(
      "http://activitypods.internal/api/internal/mls-keys/key-packages?actorIdentifier=alice&limit=2",
    );
    await app.close();
  });

  it("serves a later page with the cursor passed to the Pod", async () => {
    const app = Fastify({ logger: false });
    registerKeyPackagesRoutes(app, OPTS);
    vi.mocked(request).mockResolvedValueOnce(jsonResponse({ items: [keyPackage(0)], next: null }));

    const response = await app.inject({ method: "GET", url: "/users/alice/keyPackages?cursor=abc_DEF-1" });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.type).toBe("OrderedCollectionPage");
    expect(body.partOf).toBe("https://fed.example.com/users/alice/keyPackages");
    expect(body).not.toHaveProperty("next");
    expect(vi.mocked(request).mock.calls[0]?.[0]).toBe(
      "http://activitypods.internal/api/internal/mls-keys/key-packages?actorIdentifier=alice&limit=20&cursor=abc_DEF-1",
    );
    await app.close();
  });

  it("refuses a malformed cursor or limit before calling the Pod", async () => {
    const app = Fastify({ logger: false });
    registerKeyPackagesRoutes(app, OPTS);
    expect((await app.inject({ method: "GET", url: "/users/alice/keyPackages?cursor=a%2Fb" })).statusCode).toBe(400);
    expect((await app.inject({ method: "GET", url: "/users/alice/keyPackages?limit=-1" })).statusCode).toBe(400);
    expect(vi.mocked(request)).not.toHaveBeenCalled();
    await app.close();
  });

  it("has no write route", async () => {
    const app = Fastify({ logger: false });
    registerKeyPackagesRoutes(app, OPTS);
    const response = await app.inject({ method: "POST", url: "/users/alice/keyPackages", payload: {} });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});

describe("GET /users/:identifier/messages", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("needs the owner's signature", async () => {
    const app = Fastify({ logger: false });
    registerMlsMessagesRoutes(app, OPTS);
    const response = await app.inject({ method: "GET", url: "/users/alice/messages" });
    expect(response.statusCode).toBeGreaterThanOrEqual(401);
    expect(response.statusCode).toBeLessThan(404);
    await app.close();
  });

  it("refuses another actor, even with a valid signature, before calling the Pod", async () => {
    const bobUri = "https://fed.example.com/users/bob";
    const keyId = `${bobUri}#main-key`;
    const date = "Sun, 19 Apr 2026 15:10:00 GMT";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const app = Fastify({ logger: false });
    registerMlsMessagesRoutes(app, OPTS);
    vi.mocked(request).mockImplementation((async () =>
      jsonResponse({
        id: bobUri,
        publicKey: { id: keyId, owner: bobUri, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() },
      })) as never);

    const response = await app.inject({
      method: "GET",
      url: "/users/alice/messages",
      headers: { date, signature: signatureHeader("GET", "/users/alice/messages", date, keyId, privateKey) },
    });

    expect(response.statusCode).toBe(403);
    expect(vi.mocked(request).mock.calls.some(([url]) => String(url).startsWith("http://activitypods.internal"))).toBe(
      false,
    );
    await app.close();
  });

  it("serves the owner's messages as Create activities, newest first", async () => {
    const actorUri = "https://fed.example.com/users/alice";
    const keyId = `${actorUri}#main-key`;
    const date = "Sun, 19 Apr 2026 15:10:00 GMT";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const app = Fastify({ logger: false });
    registerMlsMessagesRoutes(app, OPTS);

    const keyDoc = jsonResponse({
      id: actorUri,
      publicKey: { id: keyId, owner: actorUri, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() },
    });
    const page = jsonResponse({ items: [messageActivity(2), { ...messageActivity(1), type: "Like" }], next: null });
    vi.mocked(request).mockImplementation((async (url: string) =>
      String(url).startsWith("http://activitypods.internal") ? page : keyDoc) as never);

    const response = await app.inject({
      method: "GET",
      url: "/users/alice/messages",
      headers: { date, signature: signatureHeader("GET", "/users/alice/messages", date, keyId, privateKey) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    const body = response.json();
    expect(body.first.orderedItems).toHaveLength(1);
    expect(body.first.orderedItems[0]).toMatchObject({
      type: "Create",
      actor: "https://remote.example/users/bob",
      object: { type: "PrivateMessage", content: "BQYHCA==" },
    });
    expect(body.first.orderedItems[0]).not.toHaveProperty("@context");
    await app.close();
  });

  it("has no write route", async () => {
    const app = Fastify({ logger: false });
    registerMlsMessagesRoutes(app, OPTS);
    const response = await app.inject({ method: "POST", url: "/users/alice/messages", payload: {} });
    expect(response.statusCode).toBe(404);
    await app.close();
  });
});
