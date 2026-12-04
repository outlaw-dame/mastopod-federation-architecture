import { describe, expect, it } from "vitest";
import { bearerTokenMatches } from "../bearer-token.js";

describe("bearerTokenMatches", () => {
  const token = "a".repeat(48);

  it("accepts the exact bearer token", () => {
    expect(bearerTokenMatches(`Bearer ${token}`, token)).toBe(true);
  });

  it("never matches when no token is configured", () => {
    // The gap this closes: with SIDECAR_TOKEN unset, `Bearer  x` (two spaces)
    // split(" ") to ["Bearer", "", "x"], and "" === "" let the request in.
    expect(bearerTokenMatches("Bearer  x", "")).toBe(false);
    expect(bearerTokenMatches("Bearer ", "")).toBe(false);
    expect(bearerTokenMatches("Bearer", "")).toBe(false);
    expect(bearerTokenMatches(undefined, "")).toBe(false);
    expect(bearerTokenMatches("Bearer x", undefined)).toBe(false);
  });

  it("rejects wrong, missing and malformed credentials", () => {
    expect(bearerTokenMatches(`Bearer ${token}x`, token)).toBe(false);
    expect(bearerTokenMatches(`bearer ${token}`, token)).toBe(false);
    expect(bearerTokenMatches(`Basic ${token}`, token)).toBe(false);
    expect(bearerTokenMatches(`Bearer ${token} extra`, token)).toBe(false);
    expect(bearerTokenMatches(`Bearer  ${token}`, token)).toBe(false);
    expect(bearerTokenMatches(token, token)).toBe(false);
    expect(bearerTokenMatches(["Bearer", token], token)).toBe(false);
  });
});
