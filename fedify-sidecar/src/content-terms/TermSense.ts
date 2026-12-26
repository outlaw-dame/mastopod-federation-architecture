import type { ContentTerm } from "./ContentTermFilter.js";
import { foldText } from "./ContentTermFilter.js";

/** Characters of a post the model reads: all of an ordinary post, the part around the word of a long one. */
const MAX_CONTEXT = 1000;

/** What the model reads of a post: its words around the term, without links and names, and its hashtags. */
export function contextOf(fields: { texts: ReadonlyArray<string | null | undefined>; hashtags?: readonly string[] }, term: Pick<ContentTerm, "pattern">): string {
  const text = fields.texts.filter((part): part is string => typeof part === "string" && part.length > 0).join("\n")
    .replace(/https?:\/\/\S+/giu, " ").replace(/[@＠][\p{L}\p{N}_.-]+(?:@[\p{L}\p{N}.-]+)?/gu, " ").replace(/\s+/gu, " ").trim();
  let words = text;
  if (text.length > MAX_CONTEXT) {
    // Folding can change the length a little (ligatures), which doesn't matter for a window this wide.
    const at = Math.max(0, foldText(text).search(term.pattern));
    const start = Math.max(0, Math.min(at - MAX_CONTEXT / 2, text.length - MAX_CONTEXT));
    words = text.slice(start, start + MAX_CONTEXT).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
  }
  // Hashtags the text doesn't show already (ActivityPub and ATProto both allow them outside it).
  const shown = foldText(text);
  const tags = (fields.hashtags ?? []).map((tag) => tag.replace(/^#+/u, "")).filter((tag) => tag && tag.length <= 100 && !shown.includes(`#${foldText(tag)}`)).slice(0, 30);
  return [words, ...new Set(tags.map((tag) => `#${tag}`))].join(" ").trim();
}
