/**
 * One cleaner for text from other servers and web pages (card titles and
 * descriptions, alt text, author names) before we store, index or project it.
 *
 *  - Unicode NFC, so the same text compares and indexes the same way;
 *  - control characters removed (C0 and C1, DEL), line breaks kept or folded;
 *  - bidirectional overrides, embeddings and isolates removed (U+202A-202E,
 *    U+2066-2069): they reorder what a reader sees, e.g. to disguise a domain;
 *  - cut to at most `max` characters on a grapheme boundary, so an emoji or
 *    accented letter is never split.
 */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const BIDI = /[‪-‮⁦-⁩]/g;

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

export interface CleanTextOptions {
  /** Keep line breaks (descriptions, alt text); otherwise all whitespace runs become one space. */
  multiline?: boolean;
}

export function cleanText(value: unknown, max: number, options: CleanTextOptions = {}): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.normalize("NFC").replace(BIDI, "");
  text = options.multiline
    ? text.replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(/[ \t ]+/g, " ").replace(/\n{3,}/g, "\n\n")
    : text.replace(/[\r\n\t]+/g, " ").replace(CONTROL, "").replace(/\s+/g, " ");
  text = truncateGraphemes(text.trim(), max).trim();
  return text.length > 0 ? text : undefined;
}

export function truncateGraphemes(text: string, max: number): string {
  if (max <= 0) return "";
  // Cheap path: nothing to cut (a grapheme is at least one UTF-16 unit).
  if (text.length <= max) return text;
  if (!segmenter) {
    return Array.from(text).slice(0, max).join("");
  }
  let out = "";
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    if (count >= max) break;
    out += segment;
    count += 1;
  }
  return out;
}

/** Decodes the HTML character references that appear in <meta> and <title>. Bad references become U+FFFD. */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]{1,8}|#[0-9]{1,10}|amp|lt|gt|quot|apos|nbsp);/gi, (_match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#")) {
      const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : "�";
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[lower] ?? "";
  });
}
