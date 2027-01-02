/**
 * RFC 9421 (Signature-Input / Signature) verification on the sidecar's own
 * inbound path, beside draft-cavage.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

vi.mock("../../federation/fep8fcf/RemoteKeyDocumentFetcher.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../federation/fep8fcf/RemoteKeyDocumentFetcher.js")>();
  return { ...actual, fetchRemoteActivityPubDocument: vi.fn() };
});

import {
  createHash,
  createSign,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { signRequest } from "@fedify/fedify";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LegacyDocumentFetcher, LegacySignatureEnvelope } from "../legacy-http-signature-verifier.js";
import { verifyInboundHttpSignature } from "../inbound-http-signature-verifier.js";
import { InboundWorker } from "../inbound-worker.js";
import { fetchRemoteActivityPubDocument } from "../../federation/fep8fcf/RemoteKeyDocumentFetcher.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";

const VICTIM = "https://victim.example/users/alice";
const VICTIM_KEY = `${VICTIM}#main-key`;
const VICTIM_ED_KEY = `${VICTIM}#ed25519-key`;
const ATTACKER = "https://evil.example/users/mallory";
const ATTACKER_STANDALONE_KEY = "https://evil.example/keys/1";
const HOUR = 60 * 60 * 1000;
const INBOX = "/users/bob/inbox";
const HOST = "local.example";

let rsa: { publicPem: string; privateKey: KeyObject };
let attackerRsa: { publicPem: string; privateKey: KeyObject };
let ed: { publicKey: KeyObject; privateKey: KeyObject; multibase: string };

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let value = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let out = "";
  while (value > 0n) {
    out = BASE58[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = `1${out}`;
  }
  return out;
}

function actorDocument(extra: Record<string, unknown> = {}) {
  return {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      "https://w3id.org/security/v1",
      "https://w3id.org/security/multikey/v1",
    ],
    id: VICTIM,
    type: "Person",
    preferredUsername: "alice",
    inbox: `${VICTIM}/inbox`,
    outbox: `${VICTIM}/outbox`,
    publicKey: { id: VICTIM_KEY, owner: VICTIM, publicKeyPem: rsa.publicPem },
    assertionMethod: [
      { id: VICTIM_ED_KEY, type: "Multikey", controller: VICTIM, publicKeyMultibase: ed.multibase },
    ],
    ...extra,
  };
}

function activityBody(): string {
  return JSON.stringify({
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://victim.example/activities/${Math.random().toString(36).slice(2)}`,
    type: "Create",
    actor: VICTIM,
    object: { id: "https://victim.example/notes/1", type: "Note", content: "hi" },
  });
}

interface HandSignOptions {
  keyId: string;
  algorithm: "rsa-v1_5-sha256" | "ed25519";
  privateKey: KeyObject;
  components?: string[];
  created?: number;
  expires?: number;
  includeAlg?: boolean;
  body?: string;
}

/** A minimal, independent RFC 9421 signer (for Ed25519 and edge cases Fedify cannot produce). */
function handSigned(options: HandSignOptions): LegacySignatureEnvelope {
  const receivedAt = Date.now();
  const body = options.body ?? activityBody();
  const headers: Record<string, string> = {
    host: HOST,
    "content-type": "application/activity+json",
    "content-digest": `sha-256=:${createHash("sha256").update(body).digest("base64")}:`,
  };
  const components = options.components ?? ["@method", "@target-uri", "content-digest"];
  const values: Record<string, string> = {
    "@method": "POST",
    "@target-uri": `https://${HOST}${INBOX}`,
    "@authority": HOST,
    "@path": INBOX,
    host: HOST,
    "content-digest": headers["content-digest"]!,
    "content-type": headers["content-type"]!,
  };
  const created = options.created ?? Math.floor(receivedAt / 1000);
  let params = `(${components.map((c) => `"${c}"`).join(" ")});created=${created}`;
  if (options.expires !== undefined) params += `;expires=${options.expires}`;
  params += `;keyid="${options.keyId}"`;
  if (options.includeAlg !== false) params += `;alg="${options.algorithm}"`;
  const base = [...components.map((c) => `"${c}": ${values[c]}`), `"@signature-params": ${params}`].join("\n");
  let signature: Buffer;
  if (options.algorithm === "ed25519") {
    signature = cryptoSign(null, Buffer.from(base), options.privateKey);
  } else {
    const signer = createSign("RSA-SHA256");
    signer.update(base);
    signature = signer.sign(options.privateKey);
  }
  headers["signature-input"] = `sig1=${params}`;
  headers["signature"] = `sig1=:${signature.toString("base64")}:`;
  return { method: "POST", path: INBOX, headers, body, receivedAt };
}

/** A request signed by Fedify's own RFC 9421 signer (independent implementation). */
async function fedifySigned(
  privateKey: KeyObject,
  keyId: string,
  rfc9421: { expires?: true } = {},
  body = activityBody(),
): Promise<LegacySignatureEnvelope> {
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    privateKey.export({ type: "pkcs8", format: "der" }),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    true,
    ["sign"],
  );
  const signed = await signRequest(
    new Request(`https://${HOST}${INBOX}`, {
      method: "POST",
      headers: { "content-type": "application/activity+json" },
      body,
    }),
    cryptoKey,
    new URL(keyId),
    { spec: "rfc9421", rfc9421 },
  );
  const headers: Record<string, string> = {};
  signed.headers.forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  headers["host"] ??= HOST;
  return { method: "POST", path: INBOX, headers, body, receivedAt: Date.now() };
}

let documents: Map<string, Record<string, unknown>>;
const fetchDocument: LegacyDocumentFetcher = async (url) => documents.get(url) ?? null;
const verify = (envelope: LegacySignatureEnvelope) => verifyInboundHttpSignature(envelope, { fetchDocument });

beforeAll(() => {
  const r = generateKeyPairSync("rsa", { modulusLength: 2048 });
  rsa = { publicPem: r.publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey: r.privateKey };
  const a = generateKeyPairSync("rsa", { modulusLength: 2048 });
  attackerRsa = { publicPem: a.publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey: a.privateKey };
  const e = generateKeyPairSync("ed25519");
  const raw = Buffer.from(e.publicKey.export({ format: "jwk" }).x as string, "base64url");
  ed = {
    publicKey: e.publicKey,
    privateKey: e.privateKey,
    multibase: `z${base58(Buffer.concat([Buffer.from([0xed, 0x01]), raw]))}`,
  };
});

beforeEach(() => {
  documents = new Map<string, Record<string, unknown>>([[VICTIM, actorDocument()]]);
  vi.mocked(fetchRemoteActivityPubDocument).mockReset();
});

describe("RFC 9421: valid signatures", () => {
  it("accepts a request signed by Fedify's RFC 9421 signer (rsa-v1_5-sha256)", async () => {
    const envelope = await fedifySigned(rsa.privateKey, VICTIM_KEY);
    expect(envelope.headers["signature-input"]).toBeDefined();
    expect(await verify(envelope)).toMatchObject({ valid: true, actorUri: VICTIM, keyId: VICTIM_KEY });
  });

  it("accepts a Fedify signature that carries expires", async () => {
    const envelope = await fedifySigned(rsa.privateKey, VICTIM_KEY, { expires: true });
    expect(envelope.headers["signature-input"]).toContain("expires=");
    expect(await verify(envelope)).toMatchObject({ valid: true, actorUri: VICTIM });
  });

  it("accepts an ed25519 signature with a Multikey from the actor's assertionMethod", async () => {
    const envelope = handSigned({ keyId: VICTIM_ED_KEY, algorithm: "ed25519", privateKey: ed.privateKey });
    expect(await verify(envelope)).toMatchObject({ valid: true, actorUri: VICTIM, keyId: VICTIM_ED_KEY });
  });

  it("accepts @authority + @path coverage and a signature with no alg parameter", async () => {
    const envelope = handSigned({
      keyId: VICTIM_KEY,
      algorithm: "rsa-v1_5-sha256",
      privateKey: rsa.privateKey,
      components: ["@method", "@authority", "@path", "content-digest"],
      includeAlg: false,
    });
    expect(await verify(envelope)).toMatchObject({ valid: true, actorUri: VICTIM });
  });
});

describe("RFC 9421: refused signatures", () => {
  it("rejects a body changed after signing (Content-Digest mismatch)", async () => {
    const envelope = await fedifySigned(rsa.privateKey, VICTIM_KEY);
    envelope.body = envelope.body.replace("hi", "pwned");
    expect(await verify(envelope)).toMatchObject({ valid: false, error: "Content-Digest mismatch" });
  });

  it("rejects a body whose Content-Digest was recomputed after signing", async () => {
    const envelope = await fedifySigned(rsa.privateKey, VICTIM_KEY);
    envelope.body = envelope.body.replace("hi", "pwned");
    envelope.headers["content-digest"] = `sha-256=:${createHash("sha256").update(envelope.body).digest("base64")}:`;
    expect(await verify(envelope)).toMatchObject({ valid: false, error: "Signature verification failed" });
  });

  it("rejects a signature made with the wrong key for the victim's keyId", async () => {
    const envelope = await fedifySigned(attackerRsa.privateKey, VICTIM_KEY);
    expect(await verify(envelope)).toMatchObject({ valid: false, error: "Signature verification failed" });
  });

  it("rejects an alg that does not fit the key", async () => {
    const envelope = handSigned({ keyId: VICTIM_ED_KEY, algorithm: "ed25519", privateKey: ed.privateKey });
    envelope.headers["signature-input"] = envelope.headers["signature-input"]!.replace(
      'alg="ed25519"',
      'alg="rsa-v1_5-sha256"',
    );
    expect((await verify(envelope)).valid).toBe(false);
  });

  it("rejects an expired signature", async () => {
    const now = Math.floor(Date.now() / 1000);
    const envelope = handSigned({
      keyId: VICTIM_KEY,
      algorithm: "rsa-v1_5-sha256",
      privateKey: rsa.privateKey,
      created: now - 120,
      expires: now - 60,
    });
    expect(await verify(envelope)).toMatchObject({ valid: false, error: "Signature has expired" });
  });

  it("rejects a created time outside the window, judged by receipt time", async () => {
    const stale = handSigned({
      keyId: VICTIM_KEY,
      algorithm: "rsa-v1_5-sha256",
      privateKey: rsa.privateKey,
      created: Math.floor((Date.now() - 2 * HOUR) / 1000),
    });
    expect(await verify(stale)).toMatchObject({ valid: false, error: "Signature created is too old" });

    // Queue delay does not matter: receipt time is what counts.
    const delayed = await fedifySigned(rsa.privateKey, VICTIM_KEY);
    expect(await verify({ ...delayed, receivedAt: Date.now() + 1000 })).toMatchObject({ valid: true });
  });

  it("requires @method, the target and content-digest to be signed", async () => {
    const base = { keyId: VICTIM_KEY, algorithm: "rsa-v1_5-sha256" as const, privateKey: rsa.privateKey };
    expect(await verify(handSigned({ ...base, components: ["@target-uri", "content-digest"] })))
      .toMatchObject({ valid: false, error: "@method must be signed" });
    expect((await verify(handSigned({ ...base, components: ["@method", "content-digest"] }))).valid).toBe(false);
    expect(await verify(handSigned({ ...base, components: ["@method", "@target-uri"] })))
      .toMatchObject({ valid: false, error: "content-digest must be signed for requests with a body" });
  });

  it("binds the actor to the key: a standalone key claiming the victim as owner is refused", async () => {
    documents.set(ATTACKER_STANDALONE_KEY, {
      id: ATTACKER_STANDALONE_KEY,
      owner: VICTIM,
      publicKeyPem: attackerRsa.publicPem,
    });
    const envelope = await fedifySigned(attackerRsa.privateKey, ATTACKER_STANDALONE_KEY);
    expect(await verify(envelope)).toMatchObject({
      valid: false,
      error: "Claimed key owner does not list the signing key",
    });
  });

  it("rejects a malformed Signature-Input header", async () => {
    const envelope = await fedifySigned(rsa.privateKey, VICTIM_KEY);
    envelope.headers["signature-input"] = 'sig1=("@method";created=1';
    expect(await verify(envelope)).toMatchObject({ valid: false, error: "Invalid Signature-Input header" });
  });

  it("refuses component parameters it does not implement instead of guessing", async () => {
    const envelope = await fedifySigned(rsa.privateKey, VICTIM_KEY);
    envelope.headers["signature-input"] = envelope.headers["signature-input"]!.replace(
      '"content-digest"',
      '"content-digest";sf',
    );
    expect((await verify(envelope)).valid).toBe(false);
  });
});

class Worker extends InboundWorker {
  verifyForTest(envelope: InboundEnvelope) {
    return this.verifySignature(envelope);
  }
}

describe("InboundWorker accepts both formats", () => {
  function makeWorker() {
    vi.mocked(fetchRemoteActivityPubDocument).mockImplementation(async (url) => {
      const document = documents.get(url);
      return document ? { document, resolvedUrl: url } : null;
    });
    return new Worker(
      {
        getCachedActorDoc: vi.fn().mockResolvedValue(null),
        cacheActorDoc: vi.fn().mockResolvedValue(undefined),
      } as any,
      { publishToStream1: vi.fn(), publishToStream2: vi.fn() } as any,
      {
        concurrency: 1,
        activityPodsUrl: "http://localhost:3000",
        activityPodsToken: "token",
        requestTimeoutMs: 5_000,
        userAgent: "test-agent",
        fedifyRuntimeIntegrationEnabled: false,
      },
    );
  }
  const asEnvelope = (e: LegacySignatureEnvelope): InboundEnvelope => ({
    ...e,
    envelopeId: "env-1",
    remoteIp: "203.0.113.9",
    attempt: 0,
    notBeforeMs: 0,
  });

  it("verifies an RFC 9421 delivery", async () => {
    const worker = makeWorker();
    const result = await worker.verifyForTest(asEnvelope(await fedifySigned(rsa.privateKey, VICTIM_KEY)));
    expect(result).toEqual({ valid: true, actorUri: VICTIM });
  });

  it("still verifies a draft-cavage delivery", async () => {
    const worker = makeWorker();
    const cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      rsa.privateKey.export({ type: "pkcs8", format: "der" }),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      true,
      ["sign"],
    );
    const body = activityBody();
    const signed = await signRequest(
      new Request(`https://${HOST}${INBOX}`, {
        method: "POST",
        headers: { "content-type": "application/activity+json" },
        body,
      }),
      cryptoKey,
      new URL(VICTIM_KEY),
    );
    const headers: Record<string, string> = {};
    signed.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    expect(headers["signature-input"]).toBeUndefined();
    const result = await worker.verifyForTest(
      asEnvelope({ method: "POST", path: INBOX, headers, body, receivedAt: Date.now() }),
    );
    expect(result).toEqual({ valid: true, actorUri: VICTIM });
  });
});
