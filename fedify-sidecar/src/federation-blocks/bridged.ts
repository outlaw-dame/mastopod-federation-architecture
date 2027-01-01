/**
 * The fediverse server behind an account or post that Bridgy Fed copied to ATProto. The copy lives under Bridgy's
 * own name, which is allowed here, so the server it came from is what a server block has to look at.
 */
import { BRIDGY_AT_HANDLE_SUFFIXES, bridgyOriginalUrlOf } from "../search/aliases/BridgedCopy.js";
import { hostOf } from "./FederationBlockSet.js";

/** "someone.bad.example.ap.brid.gy" -> "bad.example"; null for any other handle. */
export function bridgedHandleHost(handle: string | null | undefined): string | null {
  const name = handle?.trim().replace(/^@/u, "").toLowerCase() ?? "";
  const suffix = BRIDGY_AT_HANDLE_SUFFIXES.find((ending) => name.endsWith(ending));
  if (!suffix) return null;
  const inside = name.slice(0, -suffix.length);
  // A bridged site is named by its host alone; an account by its name, whose dots Bridgy turns into hyphens, and its host.
  const host = suffix === ".web.brid.gy" ? inside : inside.slice(inside.indexOf(".") + 1);
  return host.includes(".") ? host : null;
}

/** Where a bridged post says it came from; null for a post that was written on ATProto. */
export function bridgedRecordHost(record: unknown): string | null {
  const url = bridgyOriginalUrlOf(record);
  return url ? hostOf(url) : null;
}
