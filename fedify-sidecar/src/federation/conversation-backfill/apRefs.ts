/**
 * Pure helpers for reading ActivityPub conversation references:
 * `replies`, `context`, `contextHistory` (FEP-7888, FEP-f228, FEP-171b),
 * FEP-bad1 `history`, collection pages and authors.
 */

// ============================================================================

/** Extract the `replies` collection URI from an AP object. */
export function extractRepliesUri(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const r = (obj as Record<string, unknown>)["replies"];
  if (typeof r === "string" && r.length > 0) return r;
  // Compact-object form: { "id": "...", "type": "Collection" }
  if (typeof r === "object" && r !== null) {
    const id = (r as Record<string, unknown>)["id"];
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

/** Extract `contextHistory` URI from an AP object/activity (string or object form). */
export function extractContextHistoryUri(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const record = obj as Record<string, unknown>;
  const candidates = [record["contextHistory"], record["as:contextHistory"]];

  for (const candidate of candidates) {
    const uri = extractUriLike(candidate);
    if (uri) return uri;
  }
  return null;
}

/** Extract `context` collection URI from an AP object/activity. */
export function extractContextCollectionUri(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const record = obj as Record<string, unknown>;
  const uri = extractUriLike(record["context"]);
  return uri;
}

/** Extract FEP-bad1 `history` collection URI from a context collection object. */
export function extractHistoryCollectionUri(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const record = obj as Record<string, unknown>;
  const candidates = [
    record["history"],
    record["as:history"],
    record["https://w3id.org/fep/bad1#history"],
  ];

  for (const candidate of candidates) {
    const uri = extractUriLike(candidate);
    if (uri) return uri;
  }

  return null;
}

/** Extract `orderedItems` first, fallback to `items`. Returns URIs only. */
export function extractItems(doc: Record<string, unknown>): string[] {
  const raw = doc["orderedItems"] ?? doc["items"];
  if (!Array.isArray(raw)) return [];

  return raw.reduce<string[]>((acc, item) => {
    if (typeof item === "string" && item.length > 0) {
      acc.push(item);
    } else if (typeof item === "object" && item !== null) {
      const id = (item as Record<string, unknown>)["id"];
      if (typeof id === "string" && id.length > 0) {
        acc.push(id);
      }
    }
    return acc;
  }, []);
}

/**
 * Extract a URI from `first` or `next` property.
 *
 * Both may be a bare string or an object with an `id` field.
 */
export function extractNextUri(
  doc: Record<string, unknown>,
  key: "first" | "next",
): string | null {
  const val = doc[key];
  if (typeof val === "string" && val.length > 0) return val;
  if (typeof val === "object" && val !== null) {
    const id = (val as Record<string, unknown>)["id"];
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

/** Extract the `id` field from an AP object. */
export function extractId(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const id = (obj as Record<string, unknown>)["id"];
  return typeof id === "string" ? id : null;
}

/** Extract the actor URI from `attributedTo`: the first of a list (PeerTube names the account, then its channel). */
export function extractAttributedTo(obj: Record<string, unknown>): string | null {
  const given = obj["attributedTo"];
  const at = Array.isArray(given) ? given[0] : given;
  if (typeof at === "string" && at.length > 0) return at;
  if (typeof at === "object" && at !== null) {
    const id = (at as Record<string, unknown>)["id"];
    if (typeof id === "string" && id.length > 0) return id;
  }
  // Some servers use `actor` on the outer object instead.
  const actor = obj["actor"];
  if (typeof actor === "string" && actor.length > 0) return actor;
  return null;
}

function extractUriLike(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) {
    return isHttpUrl(value) ? value : null;
  }

  if (typeof value === "object" && value !== null) {
    const id = (value as Record<string, unknown>)["id"];
    if (typeof id === "string" && id.length > 0) {
      return isHttpUrl(id) ? id : null;
    }
  }

  return null;
}

function isHttpUrl(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** True when a document is a Collection, a CollectionPage, or carries items or page links. */
export function looksLikeCollection(doc: Record<string, unknown>): boolean {
  const type = doc["type"];
  const typedAsCollection =
    typeof type === "string"
      ? type.includes("Collection")
      : Array.isArray(type)
        ? type.some((entry) => typeof entry === "string" && entry.includes("Collection"))
        : false;

  return (
    typedAsCollection ||
    Array.isArray(doc["orderedItems"]) ||
    Array.isArray(doc["items"]) ||
    doc["first"] !== undefined ||
    doc["next"] !== undefined
  );
}

/** The Note-like object of a post or of a Create/Update/Announce that embeds one. */
export function extractNoteLikeObject(activity: unknown): Record<string, unknown> | null {
  if (typeof activity !== "object" || activity === null) return null;
  const act = activity as Record<string, unknown>;

  const type = act["type"];
  const noteTypes = new Set(["Note", "Article", "Page", "Question", "Video", "Audio"]);
  if (typeof type === "string" && noteTypes.has(type)) {
    return act;
  }

  const wrappingTypes = new Set(["Create", "Update", "Announce"]);
  if (typeof type === "string" && wrappingTypes.has(type)) {
    const obj = act["object"];
    if (typeof obj === "object" && obj !== null) {
      const inner = obj as Record<string, unknown>;
      const innerType = inner["type"];
      if (typeof innerType === "string" && noteTypes.has(innerType)) {
        return inner;
      }
    }
  }

  return null;
}

/** The `inReplyTo` URI of a post (string or `{id}` form), http(s) only. */
export function extractInReplyToUri(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const value = (obj as Record<string, unknown>)["inReplyTo"];
  return extractUriLike(Array.isArray(value) ? value[0] : value);
}

/**
 * The URI of the post a post quotes: FEP-044f `quote`, then the older
 * `quoteUrl` / `quoteUri` / `quoteURI` and Misskey's `_misskey_quote`.
 */
export function extractQuoteUri(obj: unknown): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  const record = obj as Record<string, unknown>;
  for (const key of ["quote", "quoteUrl", "quoteUri", "quoteURI", "_misskey_quote"]) {
    const uri = extractUriLike(record[key]);
    if (uri) return uri;
  }
  return null;
}

export interface OriginEngagementCounts {
  likeCount?: number;
  repostCount?: number;
  replyCount?: number;
}

/**
 * Counts a post's own server states for it: `likes`, `shares` and `replies`
 * collections embedded with `totalItems` (Mastodon, Misskey, NodeBB and
 * others serialize them this way). Only whole, non-negative numbers below a
 * sanity ceiling are taken; anything else is left out rather than guessed.
 */
export function readOriginEngagementCounts(obj: unknown): OriginEngagementCounts | null {
  if (typeof obj !== "object" || obj === null) return null;
  const record = obj as Record<string, unknown>;
  const counts: OriginEngagementCounts = {};
  const likeCount = totalItemsOf(record["likes"]);
  const repostCount = totalItemsOf(record["shares"]);
  const replyCount = totalItemsOf(record["replies"]);
  if (likeCount !== null) counts.likeCount = likeCount;
  if (repostCount !== null) counts.repostCount = repostCount;
  if (replyCount !== null) counts.replyCount = replyCount;
  return Object.keys(counts).length > 0 ? counts : null;
}

const MAX_SANE_COUNT = 1_000_000_000;

function totalItemsOf(value: unknown): number | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const total = (value as Record<string, unknown>)["totalItems"];
  return typeof total === "number" && Number.isInteger(total) && total >= 0 && total < MAX_SANE_COUNT ? total : null;
}
