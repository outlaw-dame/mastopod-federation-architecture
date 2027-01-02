/**
 * The host of the key that signed an inbound delivery, read from the headers alone (no body parse, no key
 * fetch): draft-cavage `Signature: keyId="…"` or RFC 9421 `Signature-Input: sig1=(…);keyid="…"`.
 * Returns null when no key id is present or it isn't an http(s) URL.
 */
import { hostOf } from "./FederationBlockSet.js";

type Headers = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(",") : value ?? "";
}

export function inboundSignerHost(headers: Headers): string | null {
  const raw =
    /keyId="([^"]{1,2048})"/i.exec(first(headers["signature"]))?.[1] ??
    /keyid="([^"]{1,2048})"/i.exec(first(headers["signature-input"]))?.[1] ??
    null;
  if (!raw || !/^https?:\/\//i.test(raw)) return null;
  return hostOf(raw);
}
