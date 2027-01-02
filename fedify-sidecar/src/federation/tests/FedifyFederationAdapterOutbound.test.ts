vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

vi.mock("undici", async () => {
  const actual = await vi.importActual<typeof import("undici")>("undici");
  return {
    ...actual,
    request: vi.fn(),
  };
});

import { Readable } from "node:stream";
import { MemoryKvStore } from "@fedify/fedify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "undici";
import { createFedifyAdapter } from "../FedifyFederationAdapter.js";
import { MAX_ACCEPTED_RETRY_AFTER_MS, RETRY_AFTER_EXCEEDS_POLICY_MS } from "../../utils/http-retry-after.js";

function makeAdapter(overrides: Record<string, unknown> = {}) {
  return createFedifyAdapter(
    new MemoryKvStore(),
    {
      domain: "example.com",
      activityPodsUrl: "http://activitypods.internal",
      activityPodsToken: "test-token",
      requestTimeoutMs: 5_000,
      userAgent: "Fedify-Test/1.0",
      ...overrides,
    },
  );
}

function makeBody(text: string): Readable {
  return Readable.from(text.length > 0 ? [Buffer.from(text)] : []);
}

function makeDeliveryInput(overrides: Partial<Parameters<ReturnType<typeof makeAdapter>["deliverOutbound"]>[0]> = {}) {
  return {
    jobId: "job-001",
    actorUri: "https://example.com/users/alice",
    activityId: "https://example.com/activities/1",
    activity: JSON.stringify({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://example.com/activities/1",
      type: "Create",
      actor: "https://example.com/users/alice",
      object: {
        id: "https://example.com/notes/1",
        type: "Note",
        content: "Hello",
      },
    }),
    targetInbox: "http://localhost:8080/inbox",
    targetDomain: "localhost",
    attempt: 0,
    maxAttempts: 10,
    requestTimeoutMs: 5_000,
    userAgent: "Fedify-Test/1.0",
    assertExternalPostAllowed: vi.fn(),
    signHttpRequest: vi.fn().mockResolvedValue({
      ok: true,
      signedHeaders: {
        date: "Sun, 05 Apr 2026 12:00:00 GMT",
        signature: "keyId=\"test\",signature=\"abc\"",
        digest: "SHA-256=xyz",
      },
    }),
    ...overrides,
  };
}

describe("FedifyFederationAdapter outbound delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exposes only a stable HTTP facade rather than native queue or direct-send APIs", () => {
    const adapter = makeAdapter();
    const http = adapter.getFederation();
    expect(Object.keys(http)).toEqual(["fetch"]);
    expect(Object.isFrozen(http)).toBe(true);
    expect(adapter.getFederation()).toBe(http);
    expect(http.fetch).toBeTypeOf("function");
  });

  it("returns one transient delivery failure without internal retry orchestration", async () => {
    vi.mocked(request).mockResolvedValue({
      statusCode: 503, headers: { "retry-after": "3" }, body: makeBody("unavailable"),
    } as never);
    const adapter = makeAdapter();
    const input = makeDeliveryInput();
    const result = await adapter.deliverOutbound(input);
    expect(result).toMatchObject({success:false, permanent:false,statusCode:503,retryAfterMs:3000});
    expect(input.signHttpRequest).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("delivers through the Fedify adapter using ActivityPods signing headers", async () => {
    vi.mocked(request).mockResolvedValue({
      statusCode: 202,
      headers: {},
      body: makeBody("accepted"),
    } as never);

    const adapter = makeAdapter();
    const input = makeDeliveryInput();
    const result = await adapter.deliverOutbound(input);

    expect(result).toMatchObject({ jobId: input.jobId, success: true, statusCode: 202 });
    expect(input.signHttpRequest).toHaveBeenCalledWith({
      actorUri: input.actorUri,
      method: "POST",
      targetUrl: input.targetInbox,
      body: input.activity,
    });
    expect(input.assertExternalPostAllowed).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("sends the RFC 9421 Signature-Input and Content-Digest a signing answer carries", async () => {
    vi.mocked(request).mockResolvedValue({ statusCode: 202, headers: {}, body: makeBody("") } as never);
    const adapter = makeAdapter();
    const input = makeDeliveryInput({
      signHttpRequest: vi.fn().mockResolvedValue({
        ok: true,
        signedHeaders: {
          date: "Sun, 05 Apr 2026 12:00:00 GMT",
          signature: "sig1=:abc=:",
          signatureInput: 'sig1=("@method" "@target-uri" "content-digest");created=1;keyid="k"',
          contentDigest: "sha-256=:xyz=:",
          digest: "SHA-256=xyz=",
        },
      }),
    });
    await adapter.deliverOutbound(input);
    const headers = (vi.mocked(request).mock.calls[0]![1] as { headers: Record<string, string> }).headers;
    expect(headers).toMatchObject({
      signature: "sig1=:abc=:",
      "signature-input": 'sig1=("@method" "@target-uri" "content-digest");created=1;keyid="k"',
      "content-digest": "sha-256=:xyz=:",
    });
  });

  it("does not POST if the APDM deadline expires during ActivityPods signing", async () => {
    const adapter = makeAdapter();
    const deadlineError = new Error("APDM outbound residence expired");
    const input = makeDeliveryInput({
      assertExternalPostAllowed: vi.fn(() => {
        throw deadlineError;
      }),
    });

    await expect(adapter.deliverOutbound(input)).rejects.toBe(deadlineError);
    expect(input.signHttpRequest).toHaveBeenCalledTimes(1);
    expect(input.assertExternalPostAllowed).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("rechecks the APDM deadline after DNS validation before external POST", async () => {
    const adapter = makeAdapter();
    const deadlineError = new Error("APDM outbound residence expired after DNS");
    let checks = 0;
    const input = makeDeliveryInput({
      assertExternalPostAllowed: vi.fn(() => {
        checks += 1;
        if (checks === 2) throw deadlineError;
      }),
    });

    const result = await adapter.deliverOutbound(input);
    expect(result).toMatchObject({ jobId: input.jobId, success: false, permanent: false });
    expect(result.error).toContain(deadlineError.message);
    expect(input.assertExternalPostAllowed).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalled();
  });

  it("does not POST a sidecar-owned activity if the deadline expires during local signing", async () => {
    const localSign = vi.fn().mockResolvedValue({
      date: "Sun, 05 Apr 2026 12:00:00 GMT",
      digest: "SHA-256=xyz",
      signature: "keyId=\"relay\",signature=\"abc\"",
    });
    const adapter = makeAdapter({
      localSigningService: { signHttpRequest: localSign },
      sidecarServiceActors: ["relay"],
    });
    const deadlineError = new Error("APDM outbound residence expired");
    const input = makeDeliveryInput({
      actorUri: "https://example.com/users/relay",
      assertExternalPostAllowed: vi.fn(() => {
        throw deadlineError;
      }),
    });

    await expect(adapter.deliverOutbound(input)).rejects.toBe(deadlineError);
    expect(localSign).toHaveBeenCalledTimes(1);
    expect(input.signHttpRequest).not.toHaveBeenCalled();
    expect(input.assertExternalPostAllowed).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it("treats Fedify default permanent failure statuses as permanent", async () => {
    vi.mocked(request).mockResolvedValue({
      statusCode: 410,
      headers: {},
      body: makeBody("gone"),
    } as never);
    const adapter = makeAdapter();
    const input = makeDeliveryInput();
    const result = await adapter.deliverOutbound(input);

    expect(result).toMatchObject({
      jobId: input.jobId,
      success: false,
      statusCode: 410,
      permanent: true,
      responseBody: "gone",
    });
    expect(result.error).toContain("410");
  });

  it("honors Retry-After for transient responses", async () => {
    vi.mocked(request).mockResolvedValue({
      statusCode: 429,
      headers: { "retry-after": "7" },
      body: makeBody("slow down"),
    } as never);
    const adapter = makeAdapter();
    const input = makeDeliveryInput();
    const result = await adapter.deliverOutbound(input);

    expect(result).toMatchObject({
      jobId: input.jobId,
      success: false,
      statusCode: 429,
      permanent: false,
      retryAfterMs: 7_000,
      responseBody: "slow down",
    });
  });

  it.each([
    ["7200", 7_200_000], ["43200", MAX_ACCEPTED_RETRY_AFTER_MS], ["43201", RETRY_AFTER_EXCEEDS_POLICY_MS],
    ["7200junk", undefined], ["3.5", undefined], ["-1", undefined],
  ] as const)("uses the same strict origin floor for actual adapter response %s", async (header, expected) => {
    vi.mocked(request).mockResolvedValue({
      statusCode: 429, headers: { "retry-after": header }, body: makeBody("slow down"),
    } as never);
    const input = makeDeliveryInput();
    const result = await makeAdapter().deliverOutbound(input);
    expect(result).toMatchObject({ success: false, statusCode: 429, permanent: false });
    expect(result.retryAfterMs).toBe(expected);
    expect(input.signHttpRequest).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not schedule a permanent response even if it contains a long Retry-After", async () => {
    vi.mocked(request).mockResolvedValue({
      statusCode: 410, headers: { "retry-after": "7200" }, body: makeBody("gone"),
    } as never);
    const result = await makeAdapter().deliverOutbound(makeDeliveryInput());
    expect(result).toMatchObject({ success: false, statusCode: 410, permanent: true });
    expect(result.retryAfterMs).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("rejects unsafe target inbox URLs before signing or network delivery", async () => {
    const adapter = makeAdapter();
    const input = makeDeliveryInput({
      targetInbox: "http://10.0.0.5/inbox",
      targetDomain: "10.0.0.5",
    });
    const result = await adapter.deliverOutbound(input);

    expect(result).toMatchObject({ jobId: input.jobId, success: false, permanent: true });
    expect(result.error).toContain("safety validation");
    expect(input.signHttpRequest).not.toHaveBeenCalled();
    expect(input.assertExternalPostAllowed).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});