/** Ranking the two networks together, and knowing one account or topic on both. */
import { BRIDGY_BSKY_HOST } from "../search/aliases/BridgedCopy.js";
import { DID_PATTERN } from "./AccountConsent.js";

/** Bridgy's actor for an ATProto account to that account's DID; null for any other actor. */
export function didOfBridgedActor(actorUri: string): string | null {
  try {
    const url = new URL(actorUri);
    if (url.protocol !== "https:" || url.host !== BRIDGY_BSKY_HOST || !url.pathname.startsWith("/ap/")) return null;
    const did = decodeURIComponent(url.pathname.slice("/ap/".length));
    return DID_PATTERN.test(did) ? did : null;
  } catch {
    return null;
  }
}

/** Bridgy's copy of an ATProto post: this, and the original's address. */
export const BRIDGED_POST = `https://${BRIDGY_BSKY_HOST}/convert/ap/`;

/** Bridgy's copy of an ATProto post to the original's address; null for any other post. */
export function originalOfBridgedPost(uri: string): string | null {
  if (!uri.startsWith(BRIDGED_POST)) return null;
  try {
    const original = decodeURIComponent(uri.slice(BRIDGED_POST.length));
    return /^at:\/\/did:(?:plc|web):[a-zA-Z0-9.:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._:~-]+$/u.test(original) ? original : null;
  } catch {
    return null;
  }
}

const BRIDGED_HANDLE = /^(.+)\.ap\.brid\.gy$/u;

/**
 * One name for an account and its bridged copy, from what only the bridge can
 * give: actors on its own server, and handles under its own domain. `copy` says
 * which of the two this is.
 */
export function personKey(account: { actorUri: string | null; did: string | null; handle: string | null }): { key: string; copy: boolean } {
  const handle = (account.handle ?? "").replace(/^@/u, "").toLowerCase();
  if (account.actorUri) {
    const did = didOfBridgedActor(account.actorUri);
    if (did) return { key: did, copy: true };
    const [user, host, ...rest] = handle.split("@");
    // Bridgy writes @some_user@host as some-user.host.ap.brid.gy.
    return user && host && !rest.length
      ? { key: `ap:${user.replace(/[_~]/gu, "-")}.${host}`, copy: false }
      : { key: account.actorUri, copy: false };
  }
  const bridged = BRIDGED_HANDLE.exec(handle);
  return bridged ? { key: `ap:${bridged[1]}`, copy: true } : { key: account.did ?? "", copy: false };
}

/** Each person once, in the order given: the account itself in place of its bridged copy, unless that copy was asked for by its address. */
export function onePerPerson<T extends { actorUri: string | null; did: string | null; handle: string | null; exact?: boolean }>(accounts: T[]): T[] {
  const places = new Map<string, { index: number; copy: boolean }>();
  const out: T[] = [];
  for (const account of accounts) {
    const { key, copy } = personKey(account);
    const known = places.get(key);
    if (!known) {
      places.set(key, { index: out.length, copy });
      out.push(account);
    } else if (known.copy && !copy && !out[known.index]!.exact) {
      out[known.index] = account;
      known.copy = false;
    }
  }
  return out;
}

/** What makes two spellings one topic: case, accents on Latin letters, spaces, punctuation and # don't count. */
export function topicKey(name: string): string {
  return name.normalize("NFKD").replace(/(\p{Script=Latin})\p{M}+/gu, "$1").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/** Low, so a place near the top of one network counts for more than a middling place on both. */
const RANK_OFFSET = 10;

/**
 * One order from each network's own (reciprocal rank fusion). Only places
 * count, never sizes: the networks are counted in different ways and one is far
 * larger, so the third topic of one stands beside the third of the other, and
 * what does well on both comes first.
 */
export function rankTogether(...rankings: string[][]): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((key, index) => scores.set(key, (scores.get(key) ?? 0) + 1 / (RANK_OFFSET + index)));
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([key]) => key);
}
