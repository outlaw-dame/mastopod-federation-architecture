import { describe, expect, it } from "vitest";
import { isSecureOrTrustedInternalUrl, isTrustedInternalHostname } from "../internalAuthority.js";

describe("internal authority helpers", () => {
  it("allows https for any hostname", () => {
    expect(isSecureOrTrustedInternalUrl(new URL("https://example.com"))).toBe(true);
  });

  it("allows trusted internal http authorities", () => {
    expect(isSecureOrTrustedInternalUrl(new URL("http://localhost:3000"))).toBe(true);
    expect(isSecureOrTrustedInternalUrl(new URL("http://mock-activitypods:8793"))).toBe(true);
    expect(isSecureOrTrustedInternalUrl(new URL("http://10.0.0.15:3000"))).toBe(true);
  });

  it("rejects public http authorities", () => {
    expect(isSecureOrTrustedInternalUrl(new URL("http://example.com"))).toBe(false);
    expect(isSecureOrTrustedInternalUrl(new URL("http://8.8.8.8"))).toBe(false);
  });

  it("classifies single-label service names as internal", () => {
    expect(isTrustedInternalHostname("activitypods")).toBe(true);
    expect(isTrustedInternalHostname("mock-activitypods")).toBe(true);
    expect(isTrustedInternalHostname("api.example.com")).toBe(false);
  });

  it("trusts plain http to hosts under the private-use .internal TLD", () => {
    expect(isTrustedInternalHostname("activitypods.railway.internal")).toBe(true);
    expect(isTrustedInternalHostname("ATPROTO-REPO-0.Railway.Internal")).toBe(true);
    expect(isSecureOrTrustedInternalUrl(new URL("http://activitypods.railway.internal:3000"))).toBe(true);
    // Only the TLD counts, not a label that merely contains the word.
    expect(isTrustedInternalHostname("internal.example.com")).toBe(false);
    expect(isTrustedInternalHostname("example.internalz")).toBe(false);
    expect(isSecureOrTrustedInternalUrl(new URL("http://railway.internal.example.com"))).toBe(false);
  });
});
