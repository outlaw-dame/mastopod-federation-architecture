import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface OpaqueCursorLimits {
  ttlMs: number;
  maxInnerChars: number;
  maxTokenChars: number;
}

export function isOpaqueCursor(value: unknown, maxTokenChars: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxTokenChars &&
    /^[A-Za-z0-9_-]+$/u.test(value);
}

function validClock(now: number, limits: OpaqueCursorLimits): boolean {
  return Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(limits.ttlMs) &&
    limits.ttlMs > 0 && now <= Number.MAX_SAFE_INTEGER - limits.ttlMs;
}

/** Authenticated encryption prevents a cursor from disclosing rejected
 * candidate identifiers. Callers supply a domain-separated scope. */
export function sealOpaqueCursor(key: Buffer, scope: Buffer, inner: string, now: number,
  limits: OpaqueCursorLimits): string {
  if (key.length !== 32 || !validClock(now, limits) || !inner || inner.length > limits.maxInnerChars)
    throw new Error("Invalid cursor");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(scope);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify({ inner, expires: now + limits.ttlMs }), "utf8"), cipher.final(),
  ]);
  const token = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url");
  if (!isOpaqueCursor(token, limits.maxTokenChars)) throw new Error("Invalid cursor");
  return token;
}

export function openOpaqueCursor(key: Buffer, scope: Buffer, token: string, now: number,
  limits: OpaqueCursorLimits): string {
  if (key.length !== 32 || !validClock(now, limits) || !isOpaqueCursor(token, limits.maxTokenChars))
    throw new Error("Invalid cursor");
  const bytes = Buffer.from(token, "base64url");
  if (bytes.length < 29 || bytes.toString("base64url") !== token) throw new Error("Invalid cursor");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(scope);
  decipher.setAuthTag(bytes.subarray(12, 28));
  const parsed = JSON.parse(Buffer.concat([
    decipher.update(bytes.subarray(28)), decipher.final(),
  ]).toString("utf8")) as { inner?: unknown; expires?: unknown };
  if (!parsed || typeof parsed.inner !== "string" || !parsed.inner ||
      parsed.inner.length > limits.maxInnerChars || typeof parsed.expires !== "number" ||
      !Number.isSafeInteger(parsed.expires) || parsed.expires <= now ||
      parsed.expires > now + limits.ttlMs) throw new Error("Invalid cursor");
  return parsed.inner;
}
