/**
 * Shared pieces of the two MLS collections the sidecar serves for each actor
 * (keyPackages and messages), as the W3C SocialCG "MLS in ActivityPub" spec
 * describes them: https://swicg.github.io/activitypub-e2ee/mls.html
 *
 * The Pod keeps both collections. Its internal API returns one page at a time
 * as { actorUri, items, next }, newest first, where `next` is an opaque cursor.
 * The sidecar turns that into AS2 paging:
 *
 *   GET <collection>                 OrderedCollection whose `first` page is
 *                                    embedded, so a client needs one request
 *   GET <collection>?cursor=<c>      the OrderedCollectionPage after <c>
 *
 * `limit` (1..50) sets the page size on either form.
 */

import type { FastifyRequest } from "fastify";

export const MLS_CONTEXT_URL = "https://purl.archive.org/socialweb/mls";
export const AS_CONTEXT_URL = "https://www.w3.org/ns/activitystreams";

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 50;

const MLS_NS = "https://purl.archive.org/socialweb/mls#";
const AS_NS = "https://www.w3.org/ns/activitystreams#";

/** The Pod's cursors are base64url JSON; anything else is refused before it reaches the Pod. */
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,1024}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const MLS_MESSAGE_TYPES = new Set(["PublicMessage", "PrivateMessage", "Welcome", "GroupInfo"]);

export interface PageQuery {
  limit: number;
  cursor: string | null;
}

export type PageQueryResult = { ok: true; query: PageQuery } | { ok: false; error: string };

export function parsePageQuery(req: FastifyRequest): PageQueryResult {
  const raw = (req.query ?? {}) as Record<string, unknown>;

  let limit = DEFAULT_PAGE_SIZE;
  if (raw["limit"] !== undefined) {
    const text = typeof raw["limit"] === "string" ? raw["limit"] : "";
    if (!/^\d{1,3}$/.test(text)) return { ok: false, error: "limit must be a whole number" };
    limit = Math.min(Math.max(Number.parseInt(text, 10), 1), MAX_PAGE_SIZE);
  }

  let cursor: string | null = null;
  if (raw["cursor"] !== undefined) {
    const text = typeof raw["cursor"] === "string" ? raw["cursor"] : "";
    if (!CURSOR_PATTERN.test(text)) return { ok: false, error: "Invalid cursor" };
    cursor = text;
  }

  return { ok: true, query: { limit, cursor } };
}

/** The Pod's internal list URL for one page. */
export function internalPageUrl(base: string, path: string, identifier: string, query: PageQuery): string {
  const params = new URLSearchParams({ actorIdentifier: identifier, limit: String(query.limit) });
  if (query.cursor) params.set("cursor", query.cursor);
  return `${base}${path}?${params.toString()}`;
}

function pageUri(collectionUri: string, limit: number, cursor: string | null): string {
  const params = new URLSearchParams();
  if (cursor) params.set("cursor", cursor);
  if (limit !== DEFAULT_PAGE_SIZE) params.set("limit", String(limit));
  const qs = params.toString();
  return qs ? `${collectionUri}?${qs}` : `${collectionUri}?page=true`;
}

/**
 * The collection (no cursor: `first` page embedded) or one page of it.
 * `next` is the Pod's cursor for the following page, or null at the end.
 */
export function buildPagedCollection(input: {
  collectionUri: string;
  actorUri: string;
  query: PageQuery;
  items: Record<string, unknown>[];
  next: string | null;
}): Record<string, unknown> {
  const { collectionUri, actorUri, query, items, next } = input;
  const page: Record<string, unknown> = {
    type: "OrderedCollectionPage",
    id: pageUri(collectionUri, query.limit, query.cursor),
    partOf: collectionUri,
    orderedItems: items,
  };
  if (next) page["next"] = pageUri(collectionUri, query.limit, next);

  if (query.cursor) {
    return { "@context": [AS_CONTEXT_URL, MLS_CONTEXT_URL], ...page };
  }

  return {
    "@context": [AS_CONTEXT_URL, MLS_CONTEXT_URL],
    type: "OrderedCollection",
    id: collectionUri,
    attributedTo: actorUri,
    first: page,
  };
}

function shortName(value: string): string {
  if (value.startsWith(MLS_NS)) return value.slice(MLS_NS.length);
  if (value.startsWith(AS_NS)) return value.slice(AS_NS.length);
  if (value.startsWith("mls:") || value.startsWith("as:")) return value.slice(value.indexOf(":") + 1);
  return value;
}

/** The object's types as the spec's short names (KeyPackage, PrivateMessage, Create...). */
export function typesOf(value: Record<string, unknown>): string[] {
  const raw = value["type"] ?? value["@type"];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.filter((t): t is string => typeof t === "string" && t.length > 0).map(shortName);
}

export function isHttpsUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

function idOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as Record<string, unknown>)["id"] === "string") {
    return (value as Record<string, unknown>)["id"] as string;
  }
  return null;
}

/**
 * One MLS object (KeyPackage or a message) as the spec names its fields, or
 * null when it lacks what a client needs. Unknown fields are kept; the Pod's
 * own @context is dropped because the collection carries the spec's context.
 */
export function normalizeMlsObject(
  value: unknown,
  allowedTypes: ReadonlySet<string>,
): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { "@context": _context, ...raw } = value as Record<string, unknown>;

  const mlsType = typesOf(raw).find((t) => allowedTypes.has(t));
  if (!mlsType) return null;
  if (!isHttpsUri(raw["id"])) return null;

  const content = raw["content"];
  if (typeof content !== "string" || content.length === 0 || !BASE64_PATTERN.test(content)) return null;

  const mediaType = raw["mediaType"] ?? "message/mls";
  const encoding = raw["encoding"] ?? raw["mls:encoding"] ?? "base64";
  if (mediaType !== "message/mls" || encoding !== "base64") return null;

  const out: Record<string, unknown> = { ...raw, type: mlsType, mediaType, encoding };
  delete out["mls:encoding"];

  // Older stores spelled it cipherSuite; the spec's term is ciphersuite.
  const ciphersuite = raw["ciphersuite"] ?? raw["cipherSuite"] ?? raw["mls:ciphersuite"];
  delete out["cipherSuite"];
  delete out["mls:ciphersuite"];
  if (ciphersuite !== undefined) out["ciphersuite"] = ciphersuite;

  const attributedTo = idOf(raw["attributedTo"]);
  if (attributedTo !== null) out["attributedTo"] = attributedTo;

  return out;
}
