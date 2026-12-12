/**
 * Legacy (non-Fedify) inbound HTTP Signature verification.
 *
 * Covers the three gaps found in the old inbound-worker verifier:
 *  - sender forgery: a key document's self-declared owner was trusted
 *    (same shape as Fedify GHSA-q9f8-5hc7-898f);
 *  - no signed-time window, and Digest / (request-target) not required;
 *  - key documents fetched with a plain HTTP client (no SSRF guard, no size cap).
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return { ...actual, request: vi.fn(actual.request) };
});

vi.mock("../../federation/fep8fcf/RemoteKeyDocumentFetcher.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../federation/fep8fcf/RemoteKeyDocumentFetcher.js")>();
  return { ...actual, fetchRemoteActivityPubDocument: vi.fn() };
});

import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { request as undiciRequest } from "undici";
import { signRequest } from "@fedify/fedify";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  verifyLegacyHttpSignature,
  type LegacyDocumentFetcher,
  type LegacySignatureEnvelope,
} from "../legacy-http-signature-verifier.js";
import { InboundWorker, toActivityPodsInboxPath } from "../inbound-worker.js";
import { fetchRemoteActivityPubDocument } from "../../federation/fep8fcf/RemoteKeyDocumentFetcher.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VICTIM = "https://victim.example/users/alice";
const VICTIM_KEY = `${VICTIM}#main-key`;
const ATTACKER = "https://evil.example/users/mallory";
const ATTACKER_KEY = `${ATTACKER}#main-key`;
const ATTACKER_STANDALONE_KEY = "https://evil.example/keys/1";
const HOUR = 60 * 60 * 1000;

interface KeyPair {
  publicPem: string;
  privateKey: KeyObject;
}

let victim: KeyPair;
let attacker: KeyPair;
let rotated: KeyPair;

function makeKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKey,
  };
}

function actorDocument(id: string, keyId: string, publicKeyPem: string, extra: Record<string, unknown> = {}) {
  return {
    "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
    id,
    type: "Person",
    preferredUsername: id.split("/").pop(),
    inbox: `${id}/inbox`,
    outbox: `${id}/outbox`,
    publicKey: { id: keyId, owner: id, publicKeyPem },
    ...extra,
  };
}

function activityFrom(actor: string): Record<string, unknown> {
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `${new URL(actor).origin}/activities/${Math.random().toString(36).slice(2)}`,
    type: "Create",
    actor,
    to: ["https://local.example/users/bob"],
    object: { id: `${new URL(actor).origin}/notes/1`, type: "Note", content: "hi" },
  };
}

interface SignOptions {
  keyId: string;
  privateKey: KeyObject;
  body?: string;
  receivedAt?: number;
  /** Signed Date; defaults to receivedAt. */
  date?: number | null;
  headers?: string[];
  algorithm?: string | null;
  created?: number;
  expires?: number;
  /** Mutate headers after signing (to simulate tampering). */
  afterSign?: (headers: Record<string, string>) => void;
  bodyAfterSign?: string;
  /** Inbox path the sender signed; defaults to a personal inbox. */
  path?: string;
}

/** Produce a Mastodon-shaped draft-cavage signed envelope. */
function signedEnvelope(options: SignOptions): LegacySignatureEnvelope {
  const receivedAt = options.receivedAt ?? Date.now();
  const body = options.body ?? JSON.stringify(activityFrom(VICTIM));
  const path = options.path ?? "/users/bob/inbox";
  const headers: Record<string, string> = {
    host: "local.example",
    "content-type": "application/activity+json",
    digest: `SHA-256=${createHash("sha256").update(body).digest("base64")}`,
  };
  if (options.date !== null) {
    headers["date"] = new Date(options.date ?? receivedAt).toUTCString();
  }
  const signedHeaders = options.headers ?? ["(request-target)", "host", "date", "digest"];
  const lines = signedHeaders.map((name) => {
    if (name === "(request-target)") return `(request-target): post ${path}`;
    if (name === "(created)") return `(created): ${options.created}`;
    if (name === "(expires)") return `(expires): ${options.expires}`;
    return `${name}: ${headers[name]}`;
  });
  const signer = createSign("RSA-SHA256");
  signer.update(lines.join("\n"));
  const signature = signer.sign(options.privateKey, "base64");

  const params = [`keyId="${options.keyId}"`];
  if (options.algorithm !== null) params.push(`algorithm="${options.algorithm ?? "rsa-sha256"}"`);
  if (options.created !== undefined) params.push(`created=${options.created}`);
  if (options.expires !== undefined) params.push(`expires=${options.expires}`);
  params.push(`headers="${signedHeaders.join(" ")}"`, `signature="${signature}"`);
  headers["signature"] = params.join(",");
  options.afterSign?.(headers);

  return {
    method: "POST",
    path,
    headers,
    body: options.bodyAfterSign ?? body,
    receivedAt,
  };
}

let documents: Map<string, Record<string, unknown>>;
let fetchCalls: Array<{ url: string; bypassCache: boolean }>;

const fetchDocument: LegacyDocumentFetcher = async (url, { bypassCache }) => {
  fetchCalls.push({ url, bypassCache });
  return documents.get(url) ?? null;
};

function verify(envelope: LegacySignatureEnvelope, fetcher: LegacyDocumentFetcher = fetchDocument) {
  return verifyLegacyHttpSignature(envelope, { fetchDocument: fetcher });
}

beforeAll(() => {
  victim = makeKeyPair();
  attacker = makeKeyPair();
  rotated = makeKeyPair();
});

beforeEach(() => {
  fetchCalls = [];
  documents = new Map<string, Record<string, unknown>>([
    [VICTIM, actorDocument(VICTIM, VICTIM_KEY, victim.publicPem)],
    [ATTACKER, actorDocument(ATTACKER, ATTACKER_KEY, attacker.publicPem)],
  ]);
});

afterEach(() => {
  vi.mocked(fetchRemoteActivityPubDocument).mockReset();
  vi.mocked(undiciRequest).mockClear();
});

// ---------------------------------------------------------------------------
// Legitimate deliveries still pass
// ---------------------------------------------------------------------------

describe("legacy verifier: legitimate signed deliveries", () => {
  it("accepts a Mastodon-style delivery (keyId = actor#main-key)", async () => {
    const result = await verify(signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey }));
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM, keyId: VICTIM_KEY });
  });

  it("accepts a GoToSocial-style keyId that serves a minimal actor document", async () => {
    const keyId = `${VICTIM}/main-key`;
    documents.set(keyId, {
      id: VICTIM,
      type: "Person",
      preferredUsername: "alice",
      publicKey: { id: keyId, owner: VICTIM, publicKeyPem: victim.publicPem },
    });
    const result = await verify(signedEnvelope({ keyId, privateKey: victim.privateKey }));
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
  });

  it("accepts a standalone key document whose owner's actor lists the key", async () => {
    const keyId = "https://victim.example/keys/alice-1";
    documents.set(keyId, { id: keyId, type: "CryptographicKey", owner: VICTIM, publicKeyPem: victim.publicPem });
    documents.set(
      VICTIM,
      actorDocument(VICTIM, keyId, victim.publicPem),
    );
    const result = await verify(signedEnvelope({ keyId, privateKey: victim.privateKey }));
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
    expect(fetchCalls.map((call) => call.url)).toEqual([keyId, VICTIM]);
  });

  it("accepts a publicKey array when the keyId matches one entry", async () => {
    documents.set(
      VICTIM,
      actorDocument(VICTIM, VICTIM_KEY, victim.publicPem, {
        publicKey: [
          { id: `${VICTIM}#other-key`, owner: VICTIM, publicKeyPem: rotated.publicPem },
          { id: VICTIM_KEY, owner: VICTIM, publicKeyPem: victim.publicPem },
        ],
      }),
    );
    const result = await verify(signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey }));
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
  });

  it("accepts a request signed by Fedify's own signRequest (independent implementation)", async () => {
    const body = JSON.stringify(activityFrom(VICTIM));
    const cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      victim.privateKey.export({ type: "pkcs8", format: "der" }),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      true, // Fedify inspects the key's algorithm via export
      ["sign"],
    );
    const signed = await signRequest(
      new Request("https://local.example/users/bob/inbox", {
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
    const result = await verify({
      method: "POST",
      path: "/users/bob/inbox",
      headers,
      body,
      receivedAt: Date.now(),
    });
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
  });

  it("judges freshness by ingress receipt time, so queue delay does not reject", async () => {
    const receivedAt = Date.now() - 3 * HOUR; // processed three hours after receipt
    const result = await verify(
      signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey, receivedAt }),
    );
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
  });

  it("accepts hs2019 with a (created) parameter instead of Date", async () => {
    const receivedAt = Date.now();
    const created = Math.floor(receivedAt / 1000) - 5;
    const result = await verify(
      signedEnvelope({
        keyId: VICTIM_KEY,
        privateKey: victim.privateKey,
        algorithm: "hs2019",
        date: null,
        created,
        expires: created + 300,
        headers: ["(request-target)", "(created)", "(expires)", "host", "digest"],
        receivedAt,
      }),
    );
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
  });

  it("refetches once without cache when a cached actor document lacks a rotated key", async () => {
    let served = 0;
    const fetcher: LegacyDocumentFetcher = async (url, { bypassCache }) => {
      fetchCalls.push({ url, bypassCache });
      served += 1;
      // Cached copy still has the old key; the fresh copy has the new one.
      return bypassCache
        ? actorDocument(VICTIM, VICTIM_KEY, rotated.publicPem)
        : actorDocument(VICTIM, VICTIM_KEY, victim.publicPem);
    };
    const result = await verify(
      signedEnvelope({ keyId: VICTIM_KEY, privateKey: rotated.privateKey }),
      fetcher,
    );
    expect(result).toMatchObject({ valid: true, actorUri: VICTIM });
    expect(served).toBe(2);
    expect(fetchCalls.map((call) => call.bypassCache)).toEqual([false, true]);
  });
});

// ---------------------------------------------------------------------------
// Sender forgery is rejected
// ---------------------------------------------------------------------------

describe("legacy verifier: sender forgery is rejected", () => {
  it("rejects a key document that names the victim as owner when the victim does not list it (GHSA-q9f8 shape)", async () => {
    documents.set(ATTACKER_STANDALONE_KEY, {
      id: ATTACKER_STANDALONE_KEY,
      type: "CryptographicKey",
      owner: VICTIM,
      publicKeyPem: attacker.publicPem,
    });
    const result = await verify(
      signedEnvelope({ keyId: ATTACKER_STANDALONE_KEY, privateKey: attacker.privateKey }),
    );
    expect(result.valid).toBe(false);
    expect(result.actorUri).toBeUndefined();
    expect(result.error).toMatch(/does not list the signing key/);
  });

  it("rejects when the claimed owner lists the keyId but with a different key", async () => {
    documents.set(ATTACKER_STANDALONE_KEY, {
      id: ATTACKER_STANDALONE_KEY,
      owner: VICTIM,
      publicKeyPem: attacker.publicPem,
    });
    documents.set(VICTIM, actorDocument(VICTIM, ATTACKER_STANDALONE_KEY, victim.publicPem));
    const result = await verify(
      signedEnvelope({ keyId: ATTACKER_STANDALONE_KEY, privateKey: attacker.privateKey }),
    );
    expect(result).toMatchObject({ valid: false });
    expect(result.error).toMatch(/different key/);
  });

  it("rejects an actor-shaped document on the attacker's origin that claims the victim's id", async () => {
    documents.set(ATTACKER, actorDocument(VICTIM, ATTACKER_KEY, attacker.publicPem));
    const result = await verify(signedEnvelope({ keyId: ATTACKER_KEY, privateKey: attacker.privateKey }));
    expect(result).toMatchObject({ valid: false });
    expect(result.error).toMatch(/different origin/);
  });

  it("rejects an actor's key entry whose owner points at another actor", async () => {
    documents.set(
      ATTACKER,
      actorDocument(ATTACKER, ATTACKER_KEY, attacker.publicPem, {
        publicKey: { id: ATTACKER_KEY, owner: VICTIM, publicKeyPem: attacker.publicPem },
      }),
    );
    const result = await verify(signedEnvelope({ keyId: ATTACKER_KEY, privateKey: attacker.privateKey }));
    expect(result).toMatchObject({ valid: false });
    expect(result.error).toMatch(/owner does not match/);
  });

  it("rejects a key document whose id is not the keyId", async () => {
    documents.set(ATTACKER_STANDALONE_KEY, {
      id: "https://evil.example/keys/other",
      owner: ATTACKER,
      publicKeyPem: attacker.publicPem,
    });
    const result = await verify(
      signedEnvelope({ keyId: ATTACKER_STANDALONE_KEY, privateKey: attacker.privateKey }),
    );
    expect(result).toMatchObject({ valid: false });
  });

  it("rejects a key document with no owner instead of guessing one from the keyId", async () => {
    const keyId = "https://victim.example/users/alice/keys#k1";
    documents.set("https://victim.example/users/alice/keys", {
      id: keyId,
      publicKeyPem: attacker.publicPem,
    });
    const result = await verify(signedEnvelope({ keyId, privateKey: attacker.privateKey }));
    expect(result).toMatchObject({ valid: false });
  });

  it("rejects a signature made with the attacker's key against the victim's keyId", async () => {
    const result = await verify(signedEnvelope({ keyId: VICTIM_KEY, privateKey: attacker.privateKey }));
    expect(result).toMatchObject({ valid: false, error: "Signature verification failed" });
  });
});

// ---------------------------------------------------------------------------
// Freshness and coverage
// ---------------------------------------------------------------------------

describe("legacy verifier: freshness and signed coverage", () => {
  const base = () => ({ keyId: VICTIM_KEY, privateKey: victim.privateKey });

  it("rejects a Date more than an hour before receipt (replay)", async () => {
    const receivedAt = Date.now();
    const result = await verify(signedEnvelope({ ...base(), receivedAt, date: receivedAt - 2 * HOUR }));
    expect(result).toMatchObject({ valid: false, error: "Signature Date is too old" });
    expect(fetchCalls).toHaveLength(0);
  });

  it("rejects a Date more than an hour after receipt", async () => {
    const receivedAt = Date.now();
    const result = await verify(signedEnvelope({ ...base(), receivedAt, date: receivedAt + 2 * HOUR }));
    expect(result).toMatchObject({ valid: false, error: "Signature Date is too far in the future" });
  });

  it("rejects a stale (created) and an expired signature", async () => {
    const receivedAt = Date.now();
    const old = Math.floor((receivedAt - 2 * HOUR) / 1000);
    const stale = await verify(
      signedEnvelope({
        ...base(),
        receivedAt,
        date: null,
        created: old,
        headers: ["(request-target)", "(created)", "digest"],
      }),
    );
    expect(stale).toMatchObject({ valid: false, error: "Signature (created) is too old" });

    const now = Math.floor(receivedAt / 1000);
    const expired = await verify(
      signedEnvelope({
        ...base(),
        receivedAt,
        created: now - 60,
        expires: now - 1,
        headers: ["(request-target)", "(created)", "(expires)", "date", "digest"],
      }),
    );
    expect(expired).toMatchObject({ valid: false, error: "Signature has expired" });
  });

  it("requires (request-target) to be signed", async () => {
    const result = await verify(signedEnvelope({ ...base(), headers: ["host", "date", "digest"] }));
    expect(result).toMatchObject({ valid: false, error: "(request-target) must be signed" });
  });

  it("requires Date or (created) to be signed", async () => {
    const result = await verify(signedEnvelope({ ...base(), headers: ["(request-target)", "host", "digest"] }));
    expect(result).toMatchObject({ valid: false, error: "Date or (created) must be signed" });
  });

  it("requires Digest to be signed for a POST body", async () => {
    const result = await verify(signedEnvelope({ ...base(), headers: ["(request-target)", "host", "date"] }));
    expect(result).toMatchObject({ valid: false, error: "Digest must be signed for requests with a body" });
  });

  it("rejects a body changed after signing", async () => {
    const result = await verify(
      signedEnvelope({ ...base(), bodyAfterSign: JSON.stringify(activityFrom(ATTACKER)) }),
    );
    expect(result).toMatchObject({ valid: false, error: "Digest mismatch" });
  });

  it("rejects a signed header that is missing from the request", async () => {
    const result = await verify(
      signedEnvelope({
        ...base(),
        headers: ["(request-target)", "host", "date", "digest", "content-type"],
        afterSign: (headers) => {
          delete headers["content-type"];
        },
      }),
    );
    expect(result).toMatchObject({ valid: false });
    expect(result.error).toMatch(/content-type/);
  });

  it("rejects unsupported signature algorithms", async () => {
    const result = await verify(signedEnvelope({ ...base(), algorithm: "hmac-sha256" }));
    expect(result).toMatchObject({ valid: false });
    expect(result.error).toMatch(/Unsupported signature algorithm/);
  });

  it("rejects a malformed Signature header", async () => {
    const envelope = signedEnvelope(base());
    envelope.headers["signature"] = 'keyId="a",keyId="b",headers="date",signature="x"';
    expect(await verify(envelope)).toMatchObject({ valid: false, error: "Invalid Signature header format" });
  });
});

// ---------------------------------------------------------------------------
// InboundWorker wiring: guarded fetches and end-to-end rejection
// ---------------------------------------------------------------------------

class LegacyPathWorker extends InboundWorker {
  readonly forwarded: string[] = [];

  protected override async forwardToActivityPods(
    _envelope: InboundEnvelope,
    _activity: unknown,
    verifiedActorUri: string,
  ) {
    this.forwarded.push(verifiedActorUri);
    return { success: true };
  }

  async run(envelope: InboundEnvelope) {
    return this.processEnvelope("msg-1", envelope);
  }

  verifyForTest(envelope: InboundEnvelope) {
    return this.verifySignature(envelope);
  }
}

function makeQueue() {
  return {
    enqueueInbound: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn().mockResolvedValue(undefined),
    moveToDlq: vi.fn().mockResolvedValue(undefined),
    checkIdempotency: vi.fn().mockResolvedValue(true),
    clearIdempotency: vi.fn().mockResolvedValue(undefined),
    isDomainBlocked: vi.fn().mockResolvedValue(false),
    checkDomainRateLimit: vi.fn().mockResolvedValue(true),
    acquireDomainSlot: vi.fn().mockResolvedValue(true),
    releaseDomainSlot: vi.fn().mockResolvedValue(undefined),
    getCachedActorDoc: vi.fn().mockResolvedValue(null),
    cacheActorDoc: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function makeWorker(queue = makeQueue()) {
  const worker = new LegacyPathWorker(
    queue,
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
  return { worker, queue };
}

function asInboundEnvelope(envelope: LegacySignatureEnvelope): InboundEnvelope {
  return { ...envelope, envelopeId: "env-1", remoteIp: "203.0.113.9", attempt: 0, notBeforeMs: 0 };
}

function serveDocumentsThroughGuardedFetcher() {
  vi.mocked(fetchRemoteActivityPubDocument).mockImplementation(async (url) => {
    const document = documents.get(url);
    return document ? { document, resolvedUrl: url } : null;
  });
}

describe("InboundWorker legacy path", () => {
  it("fetches key documents through the SSRF-guarded, size-capped fetcher and caches them", async () => {
    serveDocumentsThroughGuardedFetcher();
    const { worker, queue } = makeWorker();

    const result = await worker.verifyForTest(
      asInboundEnvelope(signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey })),
    );

    expect(result).toEqual({ valid: true, actorUri: VICTIM });
    expect(fetchRemoteActivityPubDocument).toHaveBeenCalledWith(
      VICTIM,
      expect.objectContaining({ userAgent: "test-agent", timeoutMs: 5_000, maxResponseBytes: 1024 * 1024 }),
    );
    expect(queue.cacheActorDoc).toHaveBeenCalledWith(VICTIM, expect.objectContaining({ id: VICTIM }), 3600);
    expect(undiciRequest).not.toHaveBeenCalled();
  });

  it("refuses to fetch a keyId that points at a private or metadata address", async () => {
    const actual = await vi.importActual<
      typeof import("../../federation/fep8fcf/RemoteKeyDocumentFetcher.js")
    >("../../federation/fep8fcf/RemoteKeyDocumentFetcher.js");
    vi.mocked(fetchRemoteActivityPubDocument).mockImplementation(actual.fetchRemoteActivityPubDocument);
    const { worker } = makeWorker();

    for (const keyId of [
      "https://169.254.169.254/latest/meta-data#k",
      "https://10.0.0.5/users/x#main-key",
      "https://[::1]/users/x#main-key",
    ]) {
      const result = await worker.verifyForTest(
        asInboundEnvelope(signedEnvelope({ keyId, privateKey: attacker.privateKey })),
      );
      expect(result.valid).toBe(false);
    }
    expect(undiciRequest).not.toHaveBeenCalled();
  });

  it("dead-letters a forged sender (GHSA-q9f8 shape) and never forwards it", async () => {
    documents.set(ATTACKER_STANDALONE_KEY, {
      id: ATTACKER_STANDALONE_KEY,
      owner: VICTIM,
      publicKeyPem: attacker.publicPem,
    });
    serveDocumentsThroughGuardedFetcher();
    const { worker, queue } = makeWorker();

    await worker.run(
      asInboundEnvelope(
        signedEnvelope({ keyId: ATTACKER_STANDALONE_KEY, privateKey: attacker.privateKey }),
      ),
    );

    expect(worker.forwarded).toEqual([]);
    expect(queue.moveToDlq).toHaveBeenCalledWith(
      "inbound",
      expect.anything(),
      expect.stringMatching(/^Signature verification failed: /),
    );
  });

  it("dead-letters a valid attacker signature on an activity that claims the victim as actor", async () => {
    serveDocumentsThroughGuardedFetcher();
    const { worker, queue } = makeWorker();

    await worker.run(
      asInboundEnvelope(
        signedEnvelope({
          keyId: ATTACKER_KEY,
          privateKey: attacker.privateKey,
          body: JSON.stringify(activityFrom(VICTIM)),
        }),
      ),
    );

    expect(worker.forwarded).toEqual([]);
    expect(queue.moveToDlq).toHaveBeenCalledWith(
      "inbound",
      expect.anything(),
      expect.stringMatching(/^Verified actor mismatch/),
    );
  });

  it("forwards a legitimate delivery with the key owner as the verified actor", async () => {
    serveDocumentsThroughGuardedFetcher();
    const { worker, queue } = makeWorker();

    await worker.run(
      asInboundEnvelope(signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey })),
    );

    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(worker.forwarded).toEqual([VICTIM]);
  });
});

// ---------------------------------------------------------------------------
// Shared inbox: /sharedInbox keeps its own signed path, ActivityPods gets /inbox
// ---------------------------------------------------------------------------

class ForwardingWorker extends InboundWorker {
  forward(envelope: InboundEnvelope, activity: unknown, actorUri: string) {
    return this.forwardToActivityPods(envelope, activity, actorUri);
  }
}

describe("shared inbox paths", () => {
  it("verifies a copy signed for /sharedInbox against /sharedInbox, not /inbox", async () => {
    const envelope = signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey, path: "/sharedInbox" });
    expect(await verify(envelope)).toMatchObject({ valid: true, actorUri: VICTIM });
    // What the sidecar used to do: queue it as /inbox, which no longer matches what was signed.
    expect(await verify({ ...envelope, path: "/inbox" })).toMatchObject({ valid: false });
  });

  it("maps both shared inbox paths to ActivityPods' /inbox and leaves personal inboxes alone", () => {
    expect(toActivityPodsInboxPath("/sharedInbox")).toBe("/inbox");
    expect(toActivityPodsInboxPath("/inbox")).toBe("/inbox");
    expect(toActivityPodsInboxPath("/users/bob/inbox")).toBe("/users/bob/inbox");
  });

  it("forwards a /sharedInbox copy to the bridge with ActivityPods' shared inbox as the target", async () => {
    vi.mocked(undiciRequest).mockResolvedValueOnce({
      statusCode: 202,
      body: { text: async () => "{}" },
    } as any);
    const worker = new ForwardingWorker(
      makeQueue(),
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
    const envelope = asInboundEnvelope(
      signedEnvelope({ keyId: VICTIM_KEY, privateKey: victim.privateKey, path: "/sharedInbox" }),
    );
    const result = await worker.forward(envelope, activityFrom(VICTIM), VICTIM);
    expect(result).toEqual({ success: true });
    const [url, options] = vi.mocked(undiciRequest).mock.calls.at(-1)!;
    expect(url).toBe("http://localhost:3000/api/internal/activitypub-bridge/inbox/receive");
    expect(JSON.parse(String((options as any).body)).targetInbox).toBe("http://localhost:3000/inbox");
  });
});
