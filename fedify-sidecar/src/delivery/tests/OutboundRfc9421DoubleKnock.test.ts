/**
 * Outbound deliveries and signed reads go out RFC 9421 first, through the
 * real SigningClient wire contract, against a stand-in for the Pod signing
 * API that signs the way pod-provider/backend/services/signing.service.mts
 * does. What reaches the remote verifies with the sidecar's own RFC 9421
 * verifier; a refusal is knocked once more with draft-cavage and remembered.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

vi.mock("undici", async () => {
  const actual = await vi.importActual<typeof import("undici")>("undici");
  return { ...actual, request: vi.fn() };
});

vi.mock("../../security/activitypub-egress-policy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../security/activitypub-egress-policy.js")>();
  return { ...actual, secureActivityPubRequest: vi.fn() };
});

import { createHash, createSign, generateKeyPairSync, sign as cryptoSign, constants, type KeyObject } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "undici";
import { secureActivityPubRequest } from "../../security/activitypub-egress-policy.js";
import { OutboundWorker } from "../outbound-worker.js";
import { SigningClient } from "../../signing/signing-client.js";
import { SignatureFormatMemory } from "../../signing/signature-format-memory.js";
import { verifyRfc9421HttpSignature } from "../rfc9421-http-signature-verifier.js";
import { RemoteFetchService } from "../../remote-fetch/RemoteFetchService.js";
import type { OutboundJob } from "../../queue/sidecar-redis-queue.js";

const ACTOR = "https://pods.example/alice";
const KEY_ID = `${ACTOR}#main-key`;
const INBOX = "https://remote.example/users/bob/inbox";
const BODY = JSON.stringify({ type: "Create", actor: ACTOR, id: `${ACTOR}/a/1` });

let rsa: { publicPem: string; privateKey: KeyObject };
beforeAll(() => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  rsa = { publicPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey: pair.privateKey };
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64");

/** The Pod signing API, as signing.service.mts answers one batch item. */
function podSign(item: any) {
  const date = new Date().toUTCString();
  const { host, path, query, scheme } = item.target;
  const digestB64 = item.body ? sha256(item.body.bytes) : null;
  if (item.signatureFormat === "rfc9421") {
    const targetUri = new URL(`${scheme ?? "https"}://${host}${path}${query ?? ""}`).href;
    const contentDigest = digestB64 ? `sha-256=:${digestB64}:` : null;
    const components = ["@method", "@target-uri", ...(contentDigest ? ["content-digest"] : [])];
    const params =
      `(${components.map((c) => `"${c}"`).join(" ")})` +
      `;created=${Math.floor(Date.parse(date) / 1000)};keyid="${KEY_ID}";alg="rsa-v1_5-sha256"`;
    const lines = [`"@method": ${item.method}`, `"@target-uri": ${targetUri}`];
    if (contentDigest) lines.push(`"content-digest": ${contentDigest}`);
    lines.push(`"@signature-params": ${params}`);
    const sig = cryptoSign("sha256", Buffer.from(lines.join("\n")), {
      key: rsa.privateKey,
      padding: constants.RSA_PKCS1_PADDING,
    }).toString("base64");
    return {
      requestId: item.requestId,
      ok: true,
      signatureFormat: "rfc9421",
      outHeaders: {
        Date: date,
        "Signature-Input": `sig1=${params}`,
        Signature: `sig1=:${sig}:`,
        ...(contentDigest ? { "Content-Digest": contentDigest, Digest: `SHA-256=${digestB64}` } : {}),
      },
      meta: { keyId: KEY_ID, algorithm: "rsa-v1_5-sha256", signedHeaders: components.join(" ") },
    };
  }
  const headers = digestB64 ? "(request-target) host date digest" : "(request-target) host date";
  const signingString = [
    `(request-target): ${item.method.toLowerCase()} ${path}${query ?? ""}`,
    `host: ${host}`,
    `date: ${date}`,
    ...(digestB64 ? [`digest: SHA-256=${digestB64}`] : []),
  ].join("\n");
  const signer = createSign("RSA-SHA256");
  signer.update(signingString);
  const sig = signer.sign(rsa.privateKey, "base64");
  return {
    requestId: item.requestId,
    ok: true,
    signatureFormat: "cavage",
    outHeaders: {
      Date: date,
      Signature: `keyId="${KEY_ID}",algorithm="rsa-sha256",headers="${headers}",signature="${sig}"`,
      ...(digestB64 ? { Digest: `SHA-256=${digestB64}` } : {}),
    },
    meta: { keyId: KEY_ID, algorithm: "rsa-sha256", signedHeaders: headers },
  };
}

const signingItems: any[] = [];
function installPodSigningApi() {
  vi.mocked(request).mockImplementation((async (url: string, options: any) => {
    expect(String(url)).toBe("http://pod.internal/api/internal/signatures/batch");
    const { requests } = JSON.parse(options.body);
    signingItems.push(...requests);
    return {
      statusCode: 200,
      headers: {},
      body: { json: async () => ({ results: requests.map(podSign) }), text: async () => "" },
    };
  }) as never);
}

function signingClient() {
  return new SigningClient({
    baseUrl: "http://pod.internal",
    token: "t",
    maxBatchSize: 10,
    maxBodyBytes: 512 * 1024,
    timeoutMs: 1_000,
    maxRetries: 1,
    retryDelayMs: 1,
  });
}

/** The remote inbox: records each request, answers by whether it carried Signature-Input. */
const posts: { headers: Record<string, string> }[] = [];
function installRemote(answer: { rfc9421: number; cavage: number }) {
  vi.mocked(secureActivityPubRequest).mockImplementation((async (_url: string, options: any) => {
    posts.push({ headers: options.headers });
    const statusCode = options.headers["signature-input"] ? answer.rfc9421 : answer.cavage;
    return { statusCode, headers: {}, body: Readable.from([Buffer.from("ok")]) };
  }) as never);
}

class TestWorker extends OutboundWorker {
  run(job: OutboundJob) {
    return this.deliver(job);
  }
}

function worker(memory: SignatureFormatMemory, enabled = true) {
  return new TestWorker({} as any, signingClient(), {} as any, {
    concurrency: 1,
    maxConcurrentPerDomain: 1,
    requestTimeoutMs: 5_000,
    userAgent: "Test/1.0",
    fedifyRuntimeIntegrationEnabled: false,
    outboundRfc9421Signatures: enabled,
    signatureFormatMemory: memory,
  });
}

function job(): OutboundJob {
  return {
    jobId: `${ACTOR}/a/1::${INBOX}`,
    activityId: `${ACTOR}/a/1`,
    actorUri: ACTOR,
    activity: BODY,
    targetInbox: INBOX,
    targetDomain: "remote.example",
    attempt: 0,
    maxAttempts: 8,
    notBeforeMs: 0,
    meta: { visibility: "public" },
  } as OutboundJob;
}

const fetchDocument = async (url: string) =>
  url === ACTOR || url === KEY_ID
    ? { id: ACTOR, type: "Person", inbox: `${ACTOR}/inbox`, publicKey: { id: KEY_ID, owner: ACTOR, publicKeyPem: rsa.publicPem } }
    : null;

function verifyAtRemote(headers: Record<string, string>, method: string, path: string, body = "") {
  return verifyRfc9421HttpSignature(
    { method, path, headers: { host: "remote.example", ...headers }, body, receivedAt: Date.now() },
    { fetchDocument },
  );
}

describe("outbound RFC 9421 double-knock", () => {
  // These knock RFC 9421 first on unknown hosts, as OUTBOUND_RFC9421_UNKNOWN_HOSTS=true does.
  const savedUnknownHosts = process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"];
  beforeAll(() => {
    process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"] = "true";
  });
  afterAll(() => {
    if (savedUnknownHosts === undefined) delete process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"];
    else process.env["OUTBOUND_RFC9421_UNKNOWN_HOSTS"] = savedUnknownHosts;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    posts.length = 0;
    signingItems.length = 0;
    installPodSigningApi();
  });

  it("delivers RFC 9421 to a host that takes it: one request, verifiable, digest bound", async () => {
    installRemote({ rfc9421: 202, cavage: 202 });
    const memory = new SignatureFormatMemory();
    const result = await worker(memory).run(job());
    expect(result).toMatchObject({ success: true, statusCode: 202 });
    expect(posts).toHaveLength(1);
    expect(signingItems[0]).toMatchObject({
      signatureFormat: "rfc9421",
      target: { host: "remote.example", path: "/users/bob/inbox", scheme: "https" },
    });
    const headers = posts[0]!.headers;
    expect(headers["signature-input"]).toMatch(/^sig1=\("@method" "@target-uri" "content-digest"\);created=\d+;keyid=/u);
    expect(headers["content-digest"]).toBe(`sha-256=:${sha256(BODY)}:`);
    expect(await verifyAtRemote(headers, "POST", "/users/bob/inbox", BODY)).toMatchObject({ valid: true, actorUri: ACTOR });
    expect((await verifyAtRemote(headers, "POST", "/users/bob/inbox", `${BODY} `)).valid).toBe(false);
    expect(await memory.get("remote.example")).toBe("rfc9421");
  });

  it("retries a 401 once with draft-cavage in the same delivery, then sends cavage only", async () => {
    installRemote({ rfc9421: 401, cavage: 202 });
    const memory = new SignatureFormatMemory();
    const w = worker(memory);
    expect(await w.run(job())).toMatchObject({ success: true, statusCode: 202 });
    expect(posts.map((p) => Boolean(p.headers["signature-input"]))).toEqual([true, false]);
    expect(posts[1]!.headers["signature"]).toMatch(/^keyId="/u);
    expect(posts[1]!.headers["content-digest"]).toBeUndefined();
    expect(signingItems[1].signatureFormat).toBeUndefined();
    expect(signingItems[1].target.scheme).toBeUndefined();

    posts.length = 0;
    expect(await w.run(job())).toMatchObject({ success: true });
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers["signature-input"]).toBeUndefined();
  });

  it("a delivery refused both ways is one failed attempt with the second answer", async () => {
    installRemote({ rfc9421: 403, cavage: 403 });
    const result = await worker(new SignatureFormatMemory()).run(job());
    expect(result).toMatchObject({ success: false, statusCode: 403, permanent: true });
    expect(posts).toHaveLength(2);
  });

  it("does not knock twice on a 404, 410 or 5xx", async () => {
    for (const status of [404, 410, 500]) {
      posts.length = 0;
      installRemote({ rfc9421: status, cavage: 202 });
      const result = await worker(new SignatureFormatMemory()).run(job());
      expect(result).toMatchObject({ success: false, statusCode: status });
      expect(posts).toHaveLength(1);
    }
  });

  it("with OUTBOUND_RFC9421_SIGNATURES off, asks for and sends draft-cavage only", async () => {
    installRemote({ rfc9421: 202, cavage: 202 });
    await worker(new SignatureFormatMemory(), false).run(job());
    expect(posts).toHaveLength(1);
    expect(posts[0]!.headers["signature-input"]).toBeUndefined();
    expect(signingItems[0].signatureFormat).toBeUndefined();
  });

  it("the Fedify runtime adapter path knocks the same way, its signer told the format per knock", async () => {
    const memory = new SignatureFormatMemory();
    const seen: Record<string, unknown>[] = [];
    const adapter = {
      enabled: true,
      deliverOutbound: vi.fn(async (input: any) => {
        const signed = await input.signHttpRequest({
          actorUri: input.actorUri,
          method: "POST",
          targetUrl: input.targetInbox,
          body: input.activity,
        });
        seen.push(signed.signedHeaders);
        const statusCode = signed.signedHeaders.signatureInput ? 401 : 202;
        return { jobId: input.jobId, success: statusCode === 202, statusCode };
      }),
    };
    const w = new TestWorker({} as any, signingClient(), {} as any, {
      concurrency: 1,
      maxConcurrentPerDomain: 1,
      requestTimeoutMs: 5_000,
      userAgent: "Test/1.0",
      fedifyRuntimeIntegrationEnabled: true,
      adapter: adapter as any,
      outboundRfc9421Signatures: true,
      signatureFormatMemory: memory,
    });
    expect(await w.run(job())).toMatchObject({ success: true, statusCode: 202 });
    expect(adapter.deliverOutbound).toHaveBeenCalledTimes(2);
    expect(seen[0]).toMatchObject({ signatureInput: expect.stringMatching(/^sig1=/u), contentDigest: expect.any(String) });
    expect(seen[1]).not.toHaveProperty("signatureInput");
    expect(await memory.get("remote.example")).toBe("cavage");
  });

  it("signed reads knock the same way, and an RFC 9421 GET verifies at the remote", async () => {
    const client = signingClient();
    const memory = new SignatureFormatMemory();
    const gets: Record<string, string>[] = [];
    let rfc9421Status = 401;
    const service = new RemoteFetchService({
      sign: async (actorUri, url, format) => {
        const result = await client.signOne({
          actorUri,
          method: "GET",
          targetUrl: url,
          ...(format === "rfc9421" ? { signatureFormat: "rfc9421" as const } : {}),
        });
        if (!result.ok) return null;
        return {
          date: result.signedHeaders.date,
          signature: result.signedHeaders.signature,
          ...(result.signedHeaders.signatureInput ? { signatureInput: result.signedHeaders.signatureInput } : {}),
        };
      },
      signatureFormats: { memory, enabled: true },
      isDomainBlocked: async () => false,
      checkDomainRateLimit: async () => true,
      instanceActorUri: "https://sidecar.example/users/relay",
      userAgent: "Test/1.0",
      request: (async (_url: string, options: any) => {
        gets.push(options.headers);
        const status = options.headers["signature-input"] ? rfc9421Status : 200;
        return {
          statusCode: status,
          headers: { "content-type": "application/activity+json" },
          body: Object.assign(
            Readable.from([Buffer.from(JSON.stringify({ id: "https://remote.example/users/bob", type: "Person" }))]),
            { dump: async () => undefined },
          ),
        };
      }) as never,
    });

    const first = await service.fetch({ url: "https://remote.example/users/bob", signAs: ACTOR });
    expect(first).toMatchObject({ ok: true });
    expect(gets.map((h) => Boolean(h["signature-input"]))).toEqual([true, false]);
    expect(await memory.get("remote.example")).toBe("cavage");

    // A host that takes RFC 9421: the GET verifies over @method and @target-uri.
    rfc9421Status = 200;
    gets.length = 0;
    const other = new SignatureFormatMemory();
    (service as any).deps.signatureFormats = { memory: other, enabled: true };
    expect(await service.fetch({ url: "https://remote.example/users/bob", signAs: ACTOR })).toMatchObject({
      ok: true,
    });
    expect(gets).toHaveLength(1);
    expect(gets[0]!["signature-input"]).toMatch(/^sig1=\("@method" "@target-uri"\);created=/u);
    expect(await verifyAtRemote(gets[0]!, "GET", "/users/bob")).toMatchObject({ valid: true, actorUri: ACTOR });
  });
});
