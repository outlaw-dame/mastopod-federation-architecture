import { createHash, timingSafeEqual } from "node:crypto";

/**
 * True only when `header` is exactly `Bearer <token>` and `<token>` equals
 * `expected`. An empty or missing `expected` never matches, so an unset
 * SIDECAR_TOKEN closes the internal endpoints instead of opening them: the old
 * `header.split(" ")` check read `Bearer  x` (two spaces) as an empty token,
 * which equalled an unset one. Compared in constant time;
 * hashing first keeps the comparison length-independent.
 */
export function bearerTokenMatches(header: unknown, expected: string | undefined | null): boolean {
  if (typeof expected !== "string" || expected.length === 0) return false;
  if (typeof header !== "string") return false;
  const match = /^Bearer ([^\s]+)$/.exec(header.trim());
  if (!match) return false;
  const supplied = createHash("sha256").update(match[1]!, "utf8").digest();
  const wanted = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(supplied, wanted);
}
