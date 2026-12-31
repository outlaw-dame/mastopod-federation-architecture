/**
 * Resumable discovery for explicitly public, origin-owned post collections.
 * This is not a managed membership receipt: a list never authorizes a post,
 * absence never means deletion, and each member still needs its own origin.
 */
import { createHash } from "node:crypto";

export const FRONTIER_TTL_SECONDS = 6 * 3600;
export const MAX_FRONTIER_PAGES = 200;
const MAX_FRONTIER_BYTES = 20_000;

export interface PublicContextFrontier {
  v: 1;
  scope: string;
  /** Detect an insertion/reordering at the start of the current page chain. */
  headDigest: string;
  /** Most recently settled page and digest (or validated but partial first page). */
  anchorPage: string;
  anchorDigest: string;
  nextPage: string;
  /** Hashes only, to detect cycles across passes without storing member data. */
  visited: string[];
  /** Only a first page which was validated and partly processed, never skipped. */
  pendingFirst?: true;
}

export const frontierHash = (value: string): string => createHash("sha256").update(value).digest("hex");

function safeHttps(url: string): URL | null {
  if (url.length > 2048) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password && !parsed.hash ? parsed : null;
  } catch {
    return null;
  }
}

export function samePublicOrigin(a: string, b: string): boolean {
  const aa = safeHttps(a), bb = safeHttps(b);
  return aa !== null && bb !== null && aa.origin === bb.origin;
}

function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function ref(x: unknown): string | null {
  return typeof x === "string" ? x : record(x) && typeof x["id"] === "string" ? x["id"] : null;
}
function digest(x: unknown): x is string { return typeof x === "string" && /^[0-9a-f]{64}$/u.test(x); }

export function parsePublicContextFrontier(raw: string | null): PublicContextFrontier | null {
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_FRONTIER_BYTES) return null;
  try {
    const x: unknown = JSON.parse(raw);
    if (!record(x) || x["v"] !== 1 || !digest(x["scope"]) || !digest(x["headDigest"]) || !digest(x["anchorDigest"])
      || typeof x["anchorPage"] !== "string" || typeof x["nextPage"] !== "string"
      || !samePublicOrigin(x["anchorPage"], x["nextPage"])
      || !Array.isArray(x["visited"]) || x["visited"].length > MAX_FRONTIER_PAGES
      || !x["visited"].every(digest) || new Set(x["visited"]).size !== x["visited"].length
      || (x["pendingFirst"] !== undefined && x["pendingFirst"] !== true)) return null;
    const pendingFirst = x["pendingFirst"] === true;
    if (pendingFirst) {
      if (x["visited"].length !== 0 || x["anchorPage"] !== x["nextPage"] || x["headDigest"] !== x["anchorDigest"]) return null;
    } else if (x["visited"].length < 1 || x["visited"].at(-1) !== frontierHash(x["anchorPage"])
      || x["visited"].includes(frontierHash(x["nextPage"]))) return null;
    return { v: 1, scope: x["scope"], headDigest: x["headDigest"], anchorPage: x["anchorPage"], anchorDigest: x["anchorDigest"],
      nextPage: x["nextPage"], visited: x["visited"], ...(pendingFirst ? { pendingFirst: true as const } : {}) };
  } catch { return null; }
}

/** Require a plain paginated post collection, not an activity history. */
export function publicContextFirstPage(context: string, doc: Record<string, unknown>, author: string): string | null {
  if (doc["id"] !== context || !["Collection", "OrderedCollection"].includes(String(doc["type"]))
    || ["history", "as:history", "https://w3id.org/fep/bad1#history", "contextHistory", "as:contextHistory", "collectionOf", "as:collectionOf"].some(key => doc[key] !== undefined)
    || (doc["attributedTo"] !== undefined && ref(doc["attributedTo"]) !== author)
    || doc["next"] !== undefined) return null;
  const items = doc["orderedItems"] ?? doc["items"];
  if (items !== undefined && (!Array.isArray(items) || items.length !== 0)) return null;
  // Embedded pages remain on the legacy compatibility path.
  if (typeof doc["first"] !== "string") return null;
  return samePublicOrigin(context, doc["first"]) && doc["first"] !== context ? doc["first"] : null;
}

export interface PublicContextPage { ids: string[]; next: string | null; digest: string }
const POSTS = new Set(["Note", "Article", "Page", "Question", "Video", "Audio"]);
export function readPublicContextPage(
  context: string, url: string, doc: Record<string, unknown>,
): PublicContextPage | null {
  if (!samePublicOrigin(context, url) || doc["id"] !== url
    || !["CollectionPage", "OrderedCollectionPage"].includes(String(doc["type"]))
    || (doc["partOf"] !== undefined && ref(doc["partOf"]) !== context)) return null;
  const items = doc["orderedItems"] ?? doc["items"];
  if (!Array.isArray(items) || items.length > 500) return null;
  const ids: string[] = [];
  for (const item of items) {
    if (record(item) && item["type"] !== undefined && !POSTS.has(String(item["type"]))) return null;
    const id = ref(item);
    if (!id || !safeHttps(id)) return null;
    ids.push(id);
  }
  const next = doc["next"] === undefined ? null : ref(doc["next"]);
  if (doc["next"] !== undefined && (!next || next === url || next === context || !samePublicOrigin(context, next))) return null;
  return { ids, next, digest: frontierHash(JSON.stringify([url, context, ids, next])) };
}
