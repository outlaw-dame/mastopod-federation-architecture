import { describe, expect, it } from "vitest";
import {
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

  it("parses Retry-After seconds and HTTP-date with cap", () => {
    expect(parseRetryAfterMs("120", 0)).toBe(120_000);

    const now = Date.parse("2026-04-10T00:00:00.000Z");
    const fiveSecLater = new Date(now + 5_000).toUTCString();
    const parsedDateDelay = parseRetryAfterMs(fiveSecLater, now);
    expect(parsedDateDelay).toBe(5_000);

    expect(parseRetryAfterMs("99999999", now)).toBe(3_600_000);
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
