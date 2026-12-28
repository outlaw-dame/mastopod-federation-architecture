/**
 * What the app.bsky.feed.generator lexicon asks of a feed's record. The reference PDS checks it when an app writes
 * one; without the check a feed with, say, too long a name is saved here and then never shown by any AppView.
 */
export const FEED_COLLECTION = "app.bsky.feed.generator";

const DID = /^did:[a-z]+:[a-zA-Z0-9._:%-]*[a-zA-Z0-9._-]$/u;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const AVATAR_TYPES = new Set(["image/png", "image/jpeg"]);
const AVATAR_BYTES = 1_000_000;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const tooLong = (value: string, bytes: number, characters: number): boolean =>
  Buffer.byteLength(value) > bytes || [...graphemes.segment(value)].length > characters;

/** What is wrong with a feed's record, or null. */
export function feedRecordProblem(record: Record<string, unknown>): string | null {
  const { did, displayName, createdAt, description, avatar, acceptsInteractions, contentMode } = record;
  if (typeof did !== "string" || did.length > 2048 || !DID.test(did)) return "did must be the DID of the feed's server";
  if (typeof displayName !== "string") return "displayName is required";
  if (tooLong(displayName, 240, 24)) return "displayName must be at most 24 characters";
  if (typeof createdAt !== "string" || !DATETIME.test(createdAt) || Number.isNaN(Date.parse(createdAt))) return "createdAt must be a date and time";
  if (description !== undefined && (typeof description !== "string" || tooLong(description, 3000, 300))) return "description must be text of at most 300 characters";
  if (acceptsInteractions !== undefined && typeof acceptsInteractions !== "boolean") return "acceptsInteractions must be true or false";
  if (contentMode !== undefined && typeof contentMode !== "string") return "contentMode must be text";
  if (avatar !== undefined) {
    const { $type, mimeType, size } = (avatar ?? {}) as Record<string, unknown>;
    if ($type !== "blob" || typeof mimeType !== "string" || !AVATAR_TYPES.has(mimeType)) return "avatar must be a PNG or JPEG blob";
    if (typeof size !== "number" || size > AVATAR_BYTES) return "avatar must be at most 1 MB";
  }
  return null;
}
