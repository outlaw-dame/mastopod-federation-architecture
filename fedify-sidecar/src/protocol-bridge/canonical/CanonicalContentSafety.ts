/**
 * Author-stated content safety on both networks, carried through the canonical model:
 *
 *   ActivityPub  `sensitive` (Misskey/Pleroma `nsfw`), `summary` on a Note = content warning
 *   ATProto      `labels` of type com.atproto.label.defs#selfLabels on the post record
 *
 * Neither network has the other's field, so each projector writes the nearest equivalent:
 * an ATProto post gets self-labels plus the warning folded into its text in one fixed form
 * ("CW: <warning>" then a blank line), and an ActivityPub Note gets `sensitive` and a
 * `summary`. The ATProto translator lifts that fixed form back out, so a warning survives
 * a round trip. Labeler labels (third-party moderation) are not part of this: they are read
 * separately (admin/moderation/AppLabelLookup.ts) and never folded into a post.
 *
 * SIDECAR_CONTENT_SAFETY_TRANSLATION=off turns all of this off (escape hatch; on by default).
 */
import { Buffer } from "node:buffer";
import { AT_SELF_APPLICABLE_GLOBAL_LABELS } from "../../at-adapter/lexicon/AtGlobalLabels.js";
import { atContentSafety } from "../../search/models/PublicContentSafety.js";
import { cleanText, decodeHtmlEntities } from "../../utils/textSanitize.js";
import type { CanonicalContentKind, CanonicalContentSafety } from "./CanonicalContent.js";

/**
 * The self-label values the Bluesky app honours on a post when the author applies them
 * (@atproto/api moderation LABELS: porn, sexual, nudity and graphic-media are configurable
 * and self-applicable; "!hide" and "!warn" carry the `no-self` flag and are ignored when
 * self-applied, and a custom value from a non-labeler author has no definition and is
 * ignored too).
 */
export const BSKY_SELF_LABEL_VALUES = Object.freeze(["porn", "sexual", "nudity", "graphic-media"] as const);
const SENSITIVE_SELF_LABELS = new Set<string>(BSKY_SELF_LABEL_VALUES);

/**
 * Self-label values that change how Bluesky shows a post, so a cut to the lexicon's 10 never
 * drops one for an inert custom value: every self-applicable global value (the four above
 * and the "!no-unauthenticated" restriction), taken from the global label definitions.
 */
export const AT_RETAINED_SELF_LABEL_VALUES: readonly string[] = AT_SELF_APPLICABLE_GLOBAL_LABELS;
const RETAINED_SELF_LABELS = new Set<string>(AT_RETAINED_SELF_LABEL_VALUES);

/** Whether a self-label value must survive any cut (see AT_RETAINED_SELF_LABEL_VALUES). */
export function isRetainedAtSelfLabel(value: string): boolean {
  return RETAINED_SELF_LABELS.has(value);
}

/** The fixed form a content warning takes in ATProto post text. */
export const AT_CONTENT_WARNING_PREFIX = "CW: ";
/** Record field that repeats the warning exactly, so our own posts lift back without doubt. */
export const ACTIVITYPODS_CONTENT_WARNING_FIELD = "activitypodsContentWarning";
/** Graphemes of warning kept in ATProto text; the rest of the 300 is the post. */
export const AT_CONTENT_WARNING_MAX_GRAPHEMES = 100;
/**
 * UTF-8 bytes of warning kept in ATProto text. 100 graphemes can be thousands of bytes
 * (a skin-toned family emoji is one grapheme of 25+ bytes), so the line is cut by bytes
 * too: with "CW: " and the blank line the prefix stays near a third of the 3000-byte
 * limit, which always leaves room for the post or at least its "…".
 */
export const AT_CONTENT_WARNING_MAX_BYTES = 1000;
export const AT_POST_MAX_GRAPHEMES = 300;
export const AT_POST_MAX_BYTES = 3000;
const CANONICAL_CONTENT_WARNING_MAX = 2048;
/**
 * Bounds of our own warning field on an ATProto record, in UTF-16 units (what a zod
 * `.max()` counts) and UTF-8 bytes. 2048 graphemes can be far longer than either (a
 * skin-toned family emoji is one grapheme of 19 units), so the stored copy is cut on a
 * grapheme boundary to fit both. Both stay well above the 1000 bytes of the warning line
 * in the text, so a cut copy still matches that line and lifts back.
 */
export const ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_LENGTH = 4096;
export const ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_BYTES = 8192;
/** com.atproto.label.defs#selfLabels allows at most 10 values. */
export const AT_SELF_LABELS_MAX = 10;
const MAX_SELF_LABELS = 32;
const SELF_LABEL_VALUE = /^[a-z0-9!][a-z0-9-]{0,127}$/u;

export function contentSafetyTranslationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(off|false|0|no)$/iu.test((env["SIDECAR_CONTENT_SAFETY_TRANSLATION"] ?? "").trim());
}

/** A canonical safety part, or undefined when the author said nothing. */
export function buildContentSafety(input: {
  sensitive?: boolean | null;
  /** Plain text (an ActivityPub summary goes through apSummaryToPlainText first). */
  contentWarning?: string | null;
  selfLabels?: readonly string[] | null;
}): CanonicalContentSafety | undefined {
  const contentWarning = normalizeContentWarning(input.contentWarning);
  const selfLabels = normalizeSelfLabels(input.selfLabels);
  // Fail closed: a warning the author wrote that normalising leaves empty (nothing but
  // control or direction marks) still folds the post, so it is never published bare.
  const statedWarning = typeof input.contentWarning === "string" && input.contentWarning.trim().length > 0;
  const sensitive = input.sensitive === true
    || (statedWarning && !contentWarning)
    || selfLabels.some((value) => SENSITIVE_SELF_LABELS.has(value));
  if (!sensitive && !contentWarning && selfLabels.length === 0) return undefined;
  return { sensitive, contentWarning, selfLabels };
}

/**
 * A plain-text warning, one line, bounded. The value is text as the author wrote it
 * ("<spoiler>" and "a < b > c" are words, "&lt;" is four characters), so nothing here
 * reads markup: ATProto text and our own warning field are plain text, and an ActivityPub
 * summary is turned into plain text by apSummaryToPlainText before it gets here.
 */
export function normalizeContentWarning(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return cleanText(value, CANONICAL_CONTENT_WARNING_MAX) ?? null;
}

/**
 * HTML elements a server puts in a summary (Mastodon's and Akkoma's sanitised sets plus
 * common inline ones). Only these are read as markup: Mastodon keeps a summary as plain
 * text and sends it unescaped, so "<spoiler>" or "a < b > c" from there are the author's
 * words and stay in the warning.
 */
const AP_SUMMARY_TAG = new RegExp(
  "<\\/?(?:a|abbr|b|bdi|bdo|big|blockquote|br|cite|code|del|dfn|div|em|font|h[1-6]|hr|i|img|ins|kbd|li"
    + "|mark|ol|p|pre|q|rp|rt|ruby|s|samp|small|span|strike|strong|sub|sup|time|tt|u|ul|var|wbr)"
    + "(?=[\\s/>])[^<>]*>",
  "giu",
);

/**
 * An ActivityPub summary as plain text: known HTML tags become spaces and entities are
 * decoded once ("&lt;b&gt;" is the text "<b>"); anything else is kept as written. Not yet
 * trimmed or bounded (buildContentSafety does that), so an emptied warning can fail closed.
 */
export function apSummaryToPlainText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return decodeHtmlEntities(value.replace(/<!--[\s\S]*?-->/gu, " ").replace(AP_SUMMARY_TAG, " "));
}

/**
 * A plain-text warning for an ActivityPub `summary`. Only what an HTML reader would take
 * as markup is escaped: "&" that starts an entity and "<" that starts a tag or comment.
 * Mastodon shows a summary as literal text, so escaping every "&" or "<" would show
 * "&amp;" there; this way "Tom & Jerry" and "a < b > c" go out as written, and
 * "<spoiler>" or "&lt;b&gt;" still read back as the same text (apSummaryToPlainText).
 */
export function escapeApSummaryText(value: string): string {
  return value
    .replace(/&(?=#?[a-z0-9]+;)/giu, "&amp;")
    .replace(/<(?=[a-z/!?])/giu, "&lt;");
}

export function normalizeSelfLabels(values: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const label = value.trim().toLowerCase();
    if (SELF_LABEL_VALUE.test(label) && !out.includes(label)) out.push(label);
    if (out.length >= MAX_SELF_LABELS) break;
  }
  return out;
}

function truthyFlag(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

/**
 * ActivityPub object -> canonical safety. `sensitive` (or the Misskey/Pleroma `nsfw`
 * alias) marks the post; `summary` is the content warning on a Note and stays an
 * article's teaser on an Article (so it is not a warning there unless marked sensitive).
 */
export function contentSafetyFromApObject(
  object: Record<string, unknown>,
  kind: CanonicalContentKind,
): CanonicalContentSafety | undefined {
  if (!contentSafetyTranslationEnabled()) return undefined;
  const sensitive = truthyFlag(object["sensitive"]) ?? truthyFlag(object["nsfw"]) ?? false;
  const summary = typeof object["summary"] === "string" ? object["summary"] : null;
  const contentWarning = kind === "note" || (kind === "article" && sensitive) ? apSummaryToPlainText(summary) : null;
  return buildContentSafety({ sensitive, contentWarning });
}

/** ATProto post record -> self-label values (shared with the search index's reading). */
export function selfLabelsFromAtRecord(record: unknown): string[] {
  return normalizeSelfLabels(atContentSafety(record).selfLabels);
}

/**
 * Our warning field, bounded for an ATProto record: a string cut on a grapheme boundary to
 * at most ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_LENGTH UTF-16 units and _MAX_BYTES UTF-8
 * bytes, or null for anything that is not a non-empty string. The projector writes this,
 * and the translator reads others' records through it, so an oversized field from another
 * server is shortened, never a reason to drop the post.
 */
export function boundAtContentWarningField(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const maxLength = ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_LENGTH;
  const maxBytes = ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_BYTES;
  if (value.length <= maxLength && Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value.trim().length > 0 ? value : null;
  }
  // Only the head can be kept; a little past the limit is enough to find the last whole grapheme.
  const head = value.slice(0, maxLength + 64);
  let out = "";
  let bytes = 0;
  for (const part of graphemes(head)) {
    const size = Buffer.byteLength(part, "utf8");
    if (out.length + part.length > maxLength || bytes + size > maxBytes) break;
    out += part;
    bytes += size;
  }
  out = out.trimEnd();
  return out.trim().length > 0 ? out : null;
}

export interface LiftedAtContentWarning {
  contentWarning: string;
  /** The post text without the warning line. */
  text: string;
  /** UTF-8 bytes removed from the front of the text (to shift facets back). */
  removedBytes: number;
}

/**
 * Takes the warning back out of an ATProto post written in our fixed form:
 * "CW: <one line>" then a blank line, then the post. Only that exact form at the very
 * start is taken; a "CW" anywhere else, or without the blank line, stays text.
 * When the record carries our own warning field, the line must match it.
 */
export function liftAtContentWarning(text: string, recordWarning?: unknown): LiftedAtContentWarning | null {
  if (!text.startsWith(AT_CONTENT_WARNING_PREFIX)) return null;
  const end = text.indexOf("\n\n", AT_CONTENT_WARNING_PREFIX.length);
  if (end < 0) return null;
  const line = text.slice(AT_CONTENT_WARNING_PREFIX.length, end);
  const warning = line.trim();
  if (!warning || line.includes("\n") || warning.length > 1000) return null;
  let contentWarning = warning;
  const fieldWarning = boundAtContentWarningField(recordWarning);
  if (fieldWarning) {
    if (formatAtWarningLine(fieldWarning) !== warning) return null;
    // The text holds at most 100 graphemes of the warning; the field holds it whole.
    contentWarning = normalizeContentWarning(fieldWarning) ?? warning;
  }
  const body = text.slice(end + 2);
  if (body.trim().length === 0) return null;
  return {
    contentWarning,
    text: body,
    removedBytes: Buffer.byteLength(text.slice(0, end + 2), "utf8"),
  };
}

function formatAtWarningLine(warning: string): string {
  const line = cleanText(warning, AT_CONTENT_WARNING_MAX_GRAPHEMES) ?? "";
  if (Buffer.byteLength(line, "utf8") <= AT_CONTENT_WARNING_MAX_BYTES) return line;
  let out = "";
  let bytes = 0;
  for (const part of graphemes(line)) {
    const size = Buffer.byteLength(part, "utf8");
    if (bytes + size > AT_CONTENT_WARNING_MAX_BYTES) break;
    out += part;
    bytes += size;
  }
  return out.trimEnd();
}

/** The prefix written in front of an ATProto post's text, or "" for none. */
export function atContentWarningPrefix(warning: string | null | undefined): string {
  const line = warning ? formatAtWarningLine(warning) : "";
  return line ? `${AT_CONTENT_WARNING_PREFIX}${line}\n\n` : "";
}

/**
 * Self-labels for an ATProto post from the canonical safety part:
 *  - labels the post already carries are written as they are;
 *  - otherwise a sensitive post with media gets "graphic-media": Bluesky honours no
 *    generic self-applied warning ("!warn" is ignored when self-applied), and of the four
 *    values it honours this is the one that claims least about what the media shows
 *    (the others say porn, sexual or nudity). It blurs media only and warns by default;
 *    viewers with adult content off see it hidden, as Bluesky does for its own posts;
 *  - a sensitive post without media gets no label: the warning in its text is the fold,
 *    and a label there would hide the whole text post for adult-off viewers.
 */
export function chooseAtSelfLabels(safety: CanonicalContentSafety | null | undefined, hasMedia: boolean): string[] {
  if (!safety) return [];
  if (safety.selfLabels.length > 0) return capAtSelfLabels(safety.selfLabels);
  if (safety.sensitive && hasMedia) return ["graphic-media"];
  return [];
}

/**
 * At most AT_SELF_LABELS_MAX values, as the selfLabels lexicon allows (a record with more
 * is invalid). The values Bluesky honours (safety labels and "!no-unauthenticated") go first,
 * so a cut never drops them for a custom one.
 */
export function capAtSelfLabels(values: readonly string[]): string[] {
  const unique = [...new Set(values)];
  const honoured = unique.filter((value) => RETAINED_SELF_LABELS.has(value));
  const others = unique.filter((value) => !RETAINED_SELF_LABELS.has(value));
  return [...honoured, ...others].slice(0, AT_SELF_LABELS_MAX);
}

export function atSelfLabelsField(values: readonly string[]): Record<string, unknown> | null {
  const capped = capAtSelfLabels(values);
  if (capped.length === 0) return null;
  return {
    $type: "com.atproto.label.defs#selfLabels",
    values: capped.map((val) => ({ val })),
  };
}

/**
 * Whether ActivityPub should fold the post: the author said so, it has a written warning
 * (Mastodon marks every post with a warning sensitive), or an adult/graphic self-label.
 */
export function apSensitiveFromSafety(safety: CanonicalContentSafety | null | undefined): boolean {
  if (!safety) return false;
  return safety.sensitive || Boolean(safety.contentWarning)
    || safety.selfLabels.some((value) => SENSITIVE_SELF_LABELS.has(value));
}

const LABEL_NAMES: Record<string, string> = {
  porn: "porn",
  sexual: "sexual content",
  nudity: "nudity",
};

/**
 * ActivityPub summary: the written warning (escaped for an HTML reader), or for a post
 * with labels but no written warning, one naming the labels.
 */
export function apSummaryFromSafety(safety: CanonicalContentSafety | null | undefined): string | null {
  if (!safety) return null;
  if (safety.contentWarning) return escapeApSummaryText(safety.contentWarning);
  const adult = safety.selfLabels.filter((value) => value in LABEL_NAMES).map((value) => LABEL_NAMES[value]!);
  const graphic = safety.selfLabels.includes("graphic-media");
  const parts: string[] = [];
  if (adult.length > 0) parts.push(`Adult content (${adult.join(", ")})`);
  if (graphic) parts.push("Graphic media");
  return parts.length > 0 ? parts.join("; ") : null;
}

/** A segmenter for the 300-grapheme post limit. */
const graphemeSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function graphemes(text: string): string[] {
  return graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(text), (part) => part.segment)
    : Array.from(text);
}

export interface AtFacetLike {
  index: { byteStart: number; byteEnd: number };
  features: Array<Record<string, string>>;
}

/**
 * Puts the warning in front of an ATProto post's text and keeps facets on the same words:
 * every facet moves by the prefix's UTF-8 length. The whole text stays within 300 graphemes
 * and 3000 bytes: the post (never the warning line) is cut on a grapheme boundary with "…",
 * and a facet that no longer fits whole is dropped.
 */
export function prependAtContentWarning<F extends AtFacetLike>(
  text: string,
  facets: readonly F[],
  warning: string | null | undefined,
): { text: string; facets: F[]; truncated: boolean } {
  const prefix = atContentWarningPrefix(warning);
  if (!prefix) return { text, facets: [...facets], truncated: false };
  const prefixParts = graphemes(prefix);
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  const bodyParts = graphemes(text);
  let body = text;
  let truncated = false;
  if (
    prefixParts.length + bodyParts.length > AT_POST_MAX_GRAPHEMES
    || prefixBytes + Buffer.byteLength(text, "utf8") > AT_POST_MAX_BYTES
  ) {
    const ellipsis = "…";
    const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
    const maxGraphemes = Math.max(0, AT_POST_MAX_GRAPHEMES - prefixParts.length - 1);
    const maxBytes = Math.max(0, AT_POST_MAX_BYTES - prefixBytes - ellipsisBytes);
    let out = "";
    let bytes = 0;
    for (let i = 0; i < bodyParts.length && i < maxGraphemes; i += 1) {
      const size = Buffer.byteLength(bodyParts[i]!, "utf8");
      if (bytes + size > maxBytes) break;
      out += bodyParts[i]!;
      bytes += size;
    }
    body = `${out.trimEnd()}${ellipsis}`;
    truncated = true;
  }
  const keptBytes = truncated
    ? Buffer.byteLength(body, "utf8") - Buffer.byteLength("…", "utf8")
    : Buffer.byteLength(body, "utf8");
  const shifted = facets
    .filter((facet) => facet.index.byteEnd <= keptBytes)
    .map((facet) => ({
      ...facet,
      index: { byteStart: facet.index.byteStart + prefixBytes, byteEnd: facet.index.byteEnd + prefixBytes },
    }));
  return { text: `${prefix}${body}`, facets: shifted, truncated };
}

/** Shifts facets back after a lifted warning; facets inside the warning line are dropped. */
export function shiftAtFacetsBack(rawFacets: readonly unknown[], removedBytes: number): unknown[] {
  if (removedBytes <= 0) return [...rawFacets];
  const out: unknown[] = [];
  for (const raw of rawFacets) {
    const facet = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const index = facet?.["index"] && typeof facet["index"] === "object"
      ? (facet["index"] as Record<string, unknown>)
      : null;
    const start = index?.["byteStart"];
    const end = index?.["byteEnd"];
    if (typeof start !== "number" || typeof end !== "number" || start < removedBytes) continue;
    out.push({ ...facet, index: { ...index, byteStart: start - removedBytes, byteEnd: end - removedBytes } });
  }
  return out;
}
