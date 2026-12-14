import { isValidDid } from "../at-adapter/identity/HandleResolutionReader.js";
import { isValidRkey } from "../at-adapter/blocks/AtBlockListUris.js";
import type { PublicContentDocument } from "../search/models/PublicContentDocument.js";

/** Syntax alone is not origin authority. Keep the native reference separate
 * from canonical identifiers and require independent evidence at public XRPC. */
export function isNativeAtRecordUri(value: unknown, collection: string): value is string {
  if (typeof value !== "string" || value.length > 2048 || !value.startsWith("at://")) return false;
  const parts = value.slice(5).split("/");
  return parts.length === 3 && isValidDid(parts[0]!) && parts[1] === collection && isValidRkey(parts[2]);
}

export function isNativeAtPostUri(value: unknown): value is string {
  return isNativeAtRecordUri(value, "app.bsky.feed.post");
}

/** An indexed native identity is a candidate, never proof of a live record.
 * Do not synthesize AT identifiers from HTTP aliases or bridge-copy claims. */
export function indexedNativeAtPostUri(doc: PublicContentDocument): string | undefined {
  const uri = doc.at?.uri;
  if (!isNativeAtPostUri(uri) || !Array.isArray(doc.protocolPresence) ||
      !doc.protocolPresence.includes("at") || doc.at?.did !== uri.slice(5).split("/")[0]) return undefined;
  return uri;
}

/** Standard.site documents are native AT records, not Bluesky feed posts.
 * Keep this identity separate so native AT feed generators never emit it. */
export function isNativeAtDocumentUri(value: unknown): value is string {
  return isNativeAtRecordUri(value, "site.standard.document");
}

export function indexedNativeAtDocumentUri(doc: PublicContentDocument): string | undefined {
  const uri = doc.at?.uri;
  if (doc.contentKind !== "article" || !isNativeAtDocumentUri(uri) ||
      !Array.isArray(doc.protocolPresence) || !doc.protocolPresence.includes("at") ||
      doc.at?.did !== uri.slice(5).split("/")[0]) return undefined;
  return uri;
}
