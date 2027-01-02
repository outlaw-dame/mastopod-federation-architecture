/**
 * Inbound signature verification signs its key/actor-document GETs through
 * the Pod's signing API, so senders in authorized-fetch / secure mode
 * (Mastodon secure mode, GoToSocial, Bonfire) answer them. Without a signer
 * the fetch stays unsigned, as before.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

vi.mock("../../security/activitypub-egress-policy.js", () => ({
  secureActivityPubRequest: vi.fn(),
}));

import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { secureActivityPubRequest } from "../../security/activitypub-egress-policy.js";
import { InboundWorker } from "../inbound-worker.js";
import { InboundKeyDocumentLoader, type KeyFetchSigner } from "../inbound-key-document-loader.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";

const SENDER = "https://secure.example/users/alice";
const SENDER_KEY = `${SENDER}#main-key`;
const LOCAL_DOMAIN = "local.example";
const INSTANCE_ACTOR = `https://${LOCAL_DOMAIN}/users/relay`;

const requestMock = vi.mocked(secureActivityPubRequest);

let senderKey: { publicPem: string; privateKey: KeyObject };

function response(statusCode: number, payload?: unknown) {
  const text = payload === undefined ? "" : JSON.stringify(payload);
  return {
    statusCode,
    headers: {},
    body: {
      destroy: vi.fn(),
      on: vi.fn(),
      async *[Symbol.asyncIterator]() {
        if (text) yield Buffer.from(text, "utf8");
      },
    },
  } as any;
}

function actorDocument() {
  return {
    "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
    id: SENDER,
    type: "Person",
    preferredUsername: "alice",
    inbox: `${SENDER}/inbox`,
    outbox: `${SENDER}/outbox`,
    publicKey: { id: SENDER_KEY, owner: SENDER, publicKeyPem: senderKey.publicPem },
  };
}

function signedEnvelope(path: string): InboundEnvelope {
  const receivedAt = Date.now();
  const body = JSON.stringify({
    "@context": "https://www.w3.org/ns/activitystreams",
    id: "https://secure.example/activities/1",
    type: "Create",
    actor: SENDER,
    object: { id: "https://secure.example/notes/1", type: "Note", content: "hi" },
  });
  const headers: Record<string, string> = {
    host: LOCAL_DOMAIN,
    date: new Date(receivedAt).toUTCString(),
    digest: `SHA-256=${createHash("sha256").update(body).digest("base64")}`,
    "content-type": "application/activity+json",
  };
  const signed = ["(request-target)", "host", "date", "digest"];
  const signingString = signed
    .map((name) => (name === "(request-target)" ? `(request-target): post ${path}` : `${name}: ${headers[name]}`))
    .join("\n");
  const signer = createSign("RSA-SHA256");
  signer.update(signingString);
  headers["signature"] =
    `keyId="${SENDER_KEY}",algorithm="rsa-sha256",headers="${signed.join(" ")}",signature="${signer.sign(senderKey.privateKey, "base64")}"`;
  return {
    envelopeId: "env-1",
    method: "POST",
    path,
    headers,
    body,
    remoteIp: "203.0.113.9",
    receivedAt,
    attempt: 0,
    notBeforeMs: 0,
  };
}

class TestWorker extends InboundWorker {
  verifyForTest(envelope: InboundEnvelope) {
    return this.verifySignature(envelope);
  }
}

function makeWorker(extra: { keyFetchSigner?: KeyFetchSigner; keyFetchInstanceActorUri?: string } = {}) {
  const queue = {
    getCachedActorDoc: vi.fn().mockResolvedValue(null),
    cacheActorDoc: vi.fn().mockResolvedValue(undefined),
  } as any;
  const worker = new TestWorker(
    queue,
    { publishToStream1: vi.fn(), publishToStream2: vi.fn() } as any,
    {
      concurrency: 1,
      activityPodsUrl: "http://localhost:3000",
      activityPodsToken: "token",
      requestTimeoutMs: 5_000,
      userAgent: "test-agent",
      fedifyRuntimeIntegrationEnabled: false,
      domain: LOCAL_DOMAIN,
      ...extra,
    },
  );
  return { worker, queue };
}

function fakeSigner(): KeyFetchSigner & ReturnType<typeof vi.fn> {
  return vi.fn(async (actorUri: string, url: string) => ({
    date: "Sat, 19 Dec 2026 16:00:00 GMT",
    signature: `keyId="${actorUri}#main-key",algorithm="rsa-sha256",headers="(request-target) host date",signature="sig-for-${url}"`,
  })) as any;
}

beforeAll(() => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  senderKey = { publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
});

beforeEach(() => {
  requestMock.mockReset();
});

describe("inbound key fetch signing", () => {
  it("signs the key fetch as the local recipient and the signed headers go out on the GET", async () => {
    const signer = fakeSigner();
    requestMock.mockResolvedValue(response(200, actorDocument()));
    const { worker } = makeWorker({ keyFetchSigner: signer, keyFetchInstanceActorUri: INSTANCE_ACTOR });

    const result = await worker.verifyForTest(signedEnvelope("/users/bob/inbox"));

    expect(result).toEqual({ valid: true, actorUri: SENDER });
    expect(signer).toHaveBeenCalledWith(`https://${LOCAL_DOMAIN}/users/bob`, SENDER);
    expect(requestMock).toHaveBeenCalledTimes(1);
    const [target, options] = requestMock.mock.calls[0]!;
    expect(String(target)).toBe(SENDER);
    const headers = (options as { headers: Record<string, string> }).headers;
    expect(headers["date"]).toBe("Sat, 19 Dec 2026 16:00:00 GMT");
    expect(headers["signature"]).toContain(`keyId="https://${LOCAL_DOMAIN}/users/bob#main-key"`);
    expect(headers["signature"]).toContain(`sig-for-${SENDER}`);
  });

  it("signs as the instance actor for a shared-inbox delivery", async () => {
    const signer = fakeSigner();
    requestMock.mockResolvedValue(response(200, actorDocument()));
    const { worker } = makeWorker({ keyFetchSigner: signer, keyFetchInstanceActorUri: INSTANCE_ACTOR });

    const result = await worker.verifyForTest(signedEnvelope("/inbox"));

    expect(result.valid).toBe(true);
    expect(signer).toHaveBeenCalledTimes(1);
    expect(signer).toHaveBeenCalledWith(INSTANCE_ACTOR, SENDER);
    const headers = (requestMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers;
    expect(headers["signature"]).toContain(`keyId="${INSTANCE_ACTOR}#main-key"`);
  });

  it("falls back to the instance actor when the recipient cannot sign", async () => {
    const signer = vi.fn(async (actorUri: string) =>
      actorUri === INSTANCE_ACTOR ? { date: "d", signature: "instance-signature" } : null,
    );
    requestMock.mockResolvedValue(response(200, actorDocument()));
    const { worker } = makeWorker({ keyFetchSigner: signer, keyFetchInstanceActorUri: INSTANCE_ACTOR });

    expect((await worker.verifyForTest(signedEnvelope("/users/bob/inbox"))).valid).toBe(true);
    expect(signer.mock.calls.map((call) => call[0])).toEqual([`https://${LOCAL_DOMAIN}/users/bob`, INSTANCE_ACTOR]);
    const headers = (requestMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers;
    expect(headers["signature"]).toBe("instance-signature");
  });

  it("still verifies with no signer configured: the GET goes out unsigned", async () => {
    requestMock.mockResolvedValue(response(200, actorDocument()));
    const { worker, queue } = makeWorker();

    const result = await worker.verifyForTest(signedEnvelope("/users/bob/inbox"));

    expect(result).toEqual({ valid: true, actorUri: SENDER });
    const headers = (requestMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers;
    expect(headers["signature"]).toBeUndefined();
    expect(headers["date"]).toBeUndefined();
    expect(headers["accept"]).toContain("application/activity+json");
    expect(queue.cacheActorDoc).toHaveBeenCalledWith(SENDER, expect.objectContaining({ id: SENDER }), 3600);
  });

  it("sends the read unsigned when the signer throws", async () => {
    const signer = vi.fn(async () => {
      throw new Error("signing API down");
    });
    requestMock.mockResolvedValue(response(200, actorDocument()));
    const { worker } = makeWorker({ keyFetchSigner: signer, keyFetchInstanceActorUri: INSTANCE_ACTOR });

    expect((await worker.verifyForTest(signedEnvelope("/users/bob/inbox"))).valid).toBe(true);
    const headers = (requestMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers;
    expect(headers["signature"]).toBeUndefined();
  });

  it("retries once unsigned when the remote refuses our signed read with 401", async () => {
    const signer = fakeSigner();
    requestMock
      .mockResolvedValueOnce(response(401))
      .mockResolvedValueOnce(response(200, actorDocument()));
    const { worker } = makeWorker({ keyFetchSigner: signer, keyFetchInstanceActorUri: INSTANCE_ACTOR });

    expect((await worker.verifyForTest(signedEnvelope("/users/bob/inbox"))).valid).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(2);
    const first = (requestMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers;
    const second = (requestMock.mock.calls[1]![1] as { headers: Record<string, string> }).headers;
    expect(first["signature"]).toBeDefined();
    expect(second["signature"]).toBeUndefined();
  });

  it("uses the cached document without fetching or signing again", async () => {
    const signer = fakeSigner();
    const { worker, queue } = makeWorker({ keyFetchSigner: signer, keyFetchInstanceActorUri: INSTANCE_ACTOR });
    queue.getCachedActorDoc.mockResolvedValue(actorDocument());

    expect((await worker.verifyForTest(signedEnvelope("/users/bob/inbox"))).valid).toBe(true);
    expect(requestMock).not.toHaveBeenCalled();
    expect(signer).not.toHaveBeenCalled();
  });
});

describe("InboundKeyDocumentLoader outcomes", () => {
  function loader(signer?: KeyFetchSigner) {
    return new InboundKeyDocumentLoader({
      cache: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(undefined) },
      userAgent: "test-agent",
      timeoutMs: 1_000,
      maxResponseBytes: 1024 * 1024,
      ...(signer ? { signer, instanceActorUri: INSTANCE_ACTOR } : {}),
    });
  }

  it("shares one network read between concurrent requests for the same document", async () => {
    let resolve!: (value: unknown) => void;
    requestMock.mockReturnValueOnce(new Promise((r) => { resolve = r; }) as any);
    const l = loader();
    const a = l.fetchDetailed(SENDER);
    const b = l.fetchDetailed(SENDER);
    resolve(response(200, actorDocument()));
    expect((await a).ok).toBe(true);
    expect((await b).ok).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it("calls a 5xx or a network error temporary, a 404 or 410 not", async () => {
    requestMock
      .mockResolvedValueOnce(response(503))
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValueOnce(response(404))
      .mockResolvedValueOnce(response(410));
    const l = loader();
    expect(await l.fetchDetailed(SENDER)).toMatchObject({ ok: false, temporary: true });
    expect(await l.fetchDetailed(SENDER)).toMatchObject({ ok: false, temporary: true });
    expect(await l.fetchDetailed(SENDER)).toMatchObject({ ok: false, temporary: false });
    expect(await l.fetchDetailed(SENDER)).toMatchObject({ ok: false, temporary: false });
  });

  it("calls a 401 to a read we could not sign temporary (our signer was down), not a bad signature", async () => {
    requestMock.mockResolvedValue(response(401));
    const failing = vi.fn(async () => null);
    expect(await loader(failing).fetchDetailed(SENDER)).toMatchObject({
      ok: false,
      temporary: true,
      reason: "signer-unavailable",
    });
    // With no signer configured at all, a 401 is the remote's final word.
    expect(await loader().fetchDetailed(SENDER)).toMatchObject({ ok: false, temporary: false });
  });

  it("verificationFetcher throws TemporaryKeyFetchError for temporary failures and returns null otherwise", async () => {
    requestMock.mockResolvedValueOnce(response(502)).mockResolvedValueOnce(response(404));
    const fetcher = loader().verificationFetcher(null);
    await expect(fetcher(SENDER, { bypassCache: false })).rejects.toMatchObject({ name: "TemporaryKeyFetchError" });
    await expect(fetcher(SENDER, { bypassCache: false })).resolves.toBeNull();
  });
});
