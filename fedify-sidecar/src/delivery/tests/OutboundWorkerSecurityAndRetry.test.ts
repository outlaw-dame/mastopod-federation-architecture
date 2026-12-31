vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});
vi.mock("../../security/activitypub-egress-policy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../security/activitypub-egress-policy.js")>();
  return { ...actual, secureActivityPubRequest: vi.fn() };
});

import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { secureActivityPubRequest } from "../../security/activitypub-egress-policy.js";
import { MAX_ACCEPTED_RETRY_AFTER_MS, RETRY_AFTER_EXCEEDS_POLICY_MS } from "../../utils/http-retry-after.js";
import type { OutboundJob } from "../../queue/sidecar-redis-queue.js";
import {
  OutboundWorker,
  isSafeTargetInboxUrl,
  parseRetryAfterMs,
  outboundRetryDelayMs,
  sanitizeErrorText,
  sanitizeResponseBodySnippet,
} from "../outbound-worker.js";

describe("OutboundWorker helper hardening", () => {
  it("accepts https and loopback-only http inbox URLs", () => {
    expect(isSafeTargetInboxUrl("https://remote.example/inbox")).toBe(true);
    expect(isSafeTargetInboxUrl("http://localhost/inbox")).toBe(true);
    expect(isSafeTargetInboxUrl("http://127.0.0.1/inbox")).toBe(true);
    expect(isSafeTargetInboxUrl("http://10.0.0.5/inbox")).toBe(false);
    expect(isSafeTargetInboxUrl("ftp://remote.example/inbox")).toBe(false);
    expect(isSafeTargetInboxUrl("https://user:pass@remote.example/inbox")).toBe(false);
  });

  it("parses strict Retry-After seconds and HTTP-date with bounded excessive sentinel", () => {
    expect(parseRetryAfterMs("120", 0)).toBe(120_000);

    const now = Date.parse("2026-04-10T00:00:00.000Z");
    const fiveSecLater = new Date(now + 5_000).toUTCString();
    const parsedDateDelay = parseRetryAfterMs(fiveSecLater, now);
    expect(parsedDateDelay).toBe(5_000);

    expect(parseRetryAfterMs("7200", now)).toBe(7_200_000);
    expect(parseRetryAfterMs("43200", now)).toBe(MAX_ACCEPTED_RETRY_AFTER_MS);
    expect(parseRetryAfterMs("43201", now)).toBe(RETRY_AFTER_EXCEEDS_POLICY_MS);
    expect(parseRetryAfterMs("9".repeat(400), now)).toBe(RETRY_AFTER_EXCEEDS_POLICY_MS);
    expect(parseRetryAfterMs(new Date(now + MAX_ACCEPTED_RETRY_AFTER_MS).toUTCString(), now)).toBe(MAX_ACCEPTED_RETRY_AFTER_MS);
    expect(parseRetryAfterMs(new Date(now + MAX_ACCEPTED_RETRY_AFTER_MS + 1000).toUTCString(), now)).toBe(RETRY_AFTER_EXCEEDS_POLICY_MS);
    expect(parseRetryAfterMs("not-a-value", now)).toBeUndefined();
    for (const malformed of ["3.5", "120junk", "+12", "-1", "1e3", "01/02/2027", "Fri, 31 Feb 2027 00:00:00 GMT", "   "]) {
      expect(parseRetryAfterMs(malformed, now)).toBeUndefined();
    }
    expect(parseRetryAfterMs(" 0 ", now)).toBe(0);
    expect(parseRetryAfterMs("Friday, 10-Apr-26 00:00:05 GMT", now)).toBe(5_000);
    expect(parseRetryAfterMs("Fri Apr 10 00:00:05 2026", now)).toBe(5_000);
  });

  it("spreads retry tiers without violating origin-delay floors or the retry cap", () => {
    const bounds = [[1, 60_000, 66_000], [3, 300_000, 330_000], [5, 1_800_000, 1_860_000], [7, 7_140_000, 7_200_000]];
    for (const [attempt, floor, ceiling] of bounds) {
      expect(outboundRetryDelayMs(attempt!, 0, () => 0)).toBe(floor);
      expect(outboundRetryDelayMs(attempt!, 0, () => 1)).toBe(ceiling);
      expect(outboundRetryDelayMs(attempt!, 0, () => 0.5)).toBeGreaterThan(floor!);
    }
    expect(outboundRetryDelayMs(1, 120_000, () => 0)).toBe(120_000);
    expect(outboundRetryDelayMs(1, 120_000, () => 1)).toBe(132_000);
    expect(outboundRetryDelayMs(1, 3_600_000, () => 0)).toBe(3_600_000);
    expect(outboundRetryDelayMs(1, 3_600_000, () => 1)).toBe(3_660_000);
    expect(outboundRetryDelayMs(7, 3_600_000, () => 1)).toBe(7_200_000);
    expect(outboundRetryDelayMs(1, 7_200_000, () => 0)).toBe(7_200_000);
    expect(outboundRetryDelayMs(1, 7_200_000, () => 1)).toBe(7_260_000);
    expect(outboundRetryDelayMs(1, MAX_ACCEPTED_RETRY_AFTER_MS, () => 1)).toBe(MAX_ACCEPTED_RETRY_AFTER_MS);
    expect(outboundRetryDelayMs(1, 7_200_000, () => -1)).toBe(7_200_000);
    expect(outboundRetryDelayMs(1, 7_200_000, () => Number.NaN)).toBe(7_200_000);
    expect(() => outboundRetryDelayMs(1, RETRY_AFTER_EXCEEDS_POLICY_MS)).toThrow();
  });

  it("sanitizes sensitive error text and response snippets", () => {
    const raw = "request failed\nAuthorization: Bearer secret-token-value";
    const sanitized = sanitizeErrorText(raw);
    expect(sanitized).not.toContain("secret-token-value");
    expect(sanitized).toContain("Bearer [redacted]");

    expect(sanitizeResponseBodySnippet("\u0000bad\u0008text\n")).toBe("badtext");
    expect(sanitizeResponseBodySnippet(42 as unknown)).toBeUndefined();
  });
});


class NativeWorker extends OutboundWorker {
  runDeliver(job: OutboundJob) { return this.deliver(job); }
}

describe("native outbound HTTP Retry-After contract", () => {
  it.each([
    ["7200", 7_200_000], ["43200", MAX_ACCEPTED_RETRY_AFTER_MS], ["43201", RETRY_AFTER_EXCEEDS_POLICY_MS],
    ["7200junk", undefined], ["3.5", undefined], ["-1", undefined],
  ] as const)("preserves the shared policy for actual native HTTP response %s", async (header, expected) => {
    vi.mocked(secureActivityPubRequest).mockReset().mockResolvedValue({
      statusCode: 429, headers: { "retry-after": header }, body: Readable.from([Buffer.from("slow down")]),
    } as never);
    const signOne = vi.fn().mockResolvedValue({
      ok: true,
      signedHeaders: { date: new Date().toUTCString(), signature: 'keyId="test",signature="abc"', digest: "SHA-256=xyz" },
    });
    const worker = new NativeWorker({} as any, { signOne } as any, {} as any, {
      concurrency: 1, maxConcurrentPerDomain: 1, requestTimeoutMs: 1000, userAgent: "retry-test",
      fedifyRuntimeIntegrationEnabled: false, outboundRfc9421Signatures: false,
    });
    const result = await worker.runDeliver({
      jobId: "origin-floor", activityId: "https://local.example/activity/1", actorUri: "https://local.example/alice",
      activity: JSON.stringify({ type: "Create" }), targetInbox: "https://remote.example/inbox",
      targetDomain: "remote.example", attempt: 0, maxAttempts: 8, notBeforeMs: 0,
      meta: { apdmFirstQueuedAtMs: Date.now() },
    });
    expect(result).toMatchObject({ success: false, statusCode: 429, permanent: false });
    expect(result.retryAfterMs).toBe(expected);
    expect(signOne).toHaveBeenCalledTimes(1);
    expect(secureActivityPubRequest).toHaveBeenCalledTimes(1);
  });
});
