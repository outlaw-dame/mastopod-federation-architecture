/**
 * Content terms: words and hashtags that keep a post out, matched case-insensitively on whole words.
 *
 * Each term matches as words in the text (separators between its words may be spaces, hyphens, dots,
 * underscores or nothing, so "gay sex", "gay-sex" and "gaysex" all match) and as a hashtag of the same
 * letters (#GaySex, #gay_sex). Text is folded first: compatibility forms (fullwidth, ligatures), accents
 * and common digit or symbol stand-ins (c0ck, $cat) are folded to plain letters, and disguises (characters nobody
 * sees, look-alike letters, letters set apart) are undone (Disguise.ts). Whole-word matching keeps "cum" out of
 * "document" and "cock" out of "Hancock".
 *
 * The terms are this instance's own policy, set by its operator (CONTENT_TERMS, CONTENT_TERMS_ALWAYS_REJECT);
 * none ship with the code, so another operator's instance screens nothing until they set their own.
 * Always-reject terms (for us, child-safety terms) are enforced in report mode too. By-use terms
 * (CONTENT_TERMS_BY_USE) are words with an everyday sense as well: they keep a post out only when a model
 * says the post is sexual (TermSense.ts). Every other term is report-only until the mode is "enforce".
 */

import { htmlToText } from "../utils/htmlToText.js";
import { activityTypes, shortNames } from "../utils/activityTypes.js";
import { hasLettersEnough, unmask } from "./Disguise.js";

export { htmlToText };

export type ContentTermMode = "enforce" | "report" | "off";
export type ContentTermTier = "always" | "by-use" | "general";
/** Whether what the model says of by-use terms is enforced (the default), only counted, or not asked for. */
export type ByUseMode = "enforce" | "report" | "off";

export interface ContentTerm {
  /** Letters only, lowercase: the hashtag form ("gaysex"). */
  key: string;
  /** How the operator wrote it first. */
  label: string;
  tier: ContentTermTier;
  pattern: RegExp;
}

export interface ContentTermMatch {
  term: ContentTerm;
  field: "text" | "hashtag";
  /** Whether this match keeps the post out (its tier is enforced in the current mode). */
  enforced: boolean;
}

export interface ContentTermInput { texts: ReadonlyArray<string | null | undefined>; hashtags?: readonly string[] }

export interface ContentTermConfig {
  mode: ContentTermMode;
  /** Terms that keep a post out once the mode is "enforce" (and are counted before that). */
  terms: string[];
  /** Terms that keep a post out whenever the filter is on, report mode included. */
  alwaysReject: string[];
  /** Terms that keep a post out only when it uses them sexually. */
  byUse?: string[];
  byUseMode?: ByUseMode;
}

/** A list in an environment variable: comma or newline separated. */
function termList(value: string | undefined): string[] {
  return (value ?? "").split(/[,\n]/u).map((item) => item.trim()).filter((item) => item.length > 0);
}

export function resolveContentTermConfig(env: NodeJS.ProcessEnv = process.env): ContentTermConfig {
  const raw = (env["CONTENT_TERMS_MODE"] ?? "report").trim().toLowerCase();
  const mode: ContentTermMode = raw === "enforce" || raw === "off" ? raw : "report";
  const use = (env["CONTENT_TERMS_BY_USE_MODE"] ?? "enforce").trim().toLowerCase();
  const byUseMode: ByUseMode = use === "report" || use === "off" ? use : "enforce";
  return {
    mode, terms: termList(env["CONTENT_TERMS"]), alwaysReject: termList(env["CONTENT_TERMS_ALWAYS_REJECT"]),
    byUse: termList(env["CONTENT_TERMS_BY_USE"]), byUseMode,
  };
}

const STAND_INS: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", "$": "s" };

/** Compatibility fold, accents removed, lowercase. */
export function foldText(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** Stand-in characters inside words become letters ("c0ck" -> "cock"); a number or a name like "A55" stays as it is. */
function foldStandIns(folded: string): string {
  return folded.replace(/[\p{L}\p{N}@$]+/gu, (word) =>
    hasLettersEnough(word) ? word.replace(/[013457@$]/g, (ch) => STAND_INS[ch] ?? ch) : word);
}

/** Markdown emphasis, which disappears when a post is shown ("blocked**word**" renders as one word). */
const MARKS = /[*_~`|]+/gu;

/** The spellings of a folded text that terms are looked for in: as it is and without marks, with and without stand-ins. */
function spellings(folded: string): string[] {
  const unmarked = folded.replace(MARKS, "");
  return [...new Set([folded, foldStandIns(folded), unmarked, foldStandIns(unmarked)])];
}

/** The spellings of a text with its disguises undone, each with where its characters stood; none for most texts. */
function unmaskedSpellings(text: string): Array<{ text: string; at: number[] }> {
  return unmask(text, foldText).flatMap(({ text: undone, at }) => {
    const shown = { text: "", at: [] as number[] };
    let from = 0;
    const keep = (end: number) => {
      shown.text += undone.slice(from, end);
      for (let unit = from; unit < end; unit += 1) shown.at.push(at[unit]!);
    };
    for (const marks of undone.matchAll(MARKS)) {
      keep(marks.index);
      from = marks.index + marks[0].length;
    }
    keep(undone.length);
    // Stand-ins are letter for letter, so positions stay.
    return [{ text: undone, at }, { text: foldStandIns(undone), at }, shown, { text: foldStandIns(shown.text), at: shown.at }];
  });
}

/** Where in a text a term first stands, in any of those spellings; -1 when it doesn't. */
export function positionOf(text: string, pattern: RegExp): number {
  const folded = foldText(text);
  for (const spelling of spellings(folded)) {
    const found = spelling.search(pattern);
    if (found < 0) continue;
    // Back to the text's own positions: over the marks taken out, and character by character over what folding
    // made longer (Korean) or shorter (styled letters).
    const unmarked = spelling.length < folded.length;
    const lengths = new Map<string, number>();
    let left = found;
    let at = 0;
    for (const character of text) {
      let length = lengths.get(character);
      if (length === undefined) {
        const alone = foldText(character);
        lengths.set(character, length = unmarked ? alone.replace(MARKS, "").length : alone.length);
      }
      if (length > left) return at;
      left -= length;
      at += character.length;
    }
  }
  for (const spelling of unmaskedSpellings(text)) {
    const found = spelling.text.search(pattern);
    if (found >= 0) return spelling.at[found] ?? -1;
  }
  return -1;
}

/** The letters of a hashtag, for comparison: "#Gay_Sex" -> "gaysex". */
export function hashtagKey(tag: string): string {
  return foldText(tag.replace(/^#+/u, "")).replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Every key a hashtag may stand for: as written, and with its disguises undone as its post has them. */
function hashtagKeys(tag: string, post: string): string[] {
  const bare = tag.replace(/^#+/u, "");
  return [hashtagKey(tag), ...unmask(bare, foldText, post).map(({ text }) => text.replace(/[^\p{L}\p{N}]+/gu, ""))];
}

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** "Gay sex" -> words ["gay","sex"]; "#GirlCock" -> ["girl","cock"]; "#suckmydick" -> ["suckmydick"]. */
function wordsOf(written: string): string[] {
  const bare = written.trim().replace(/^#+/u, "");
  const spaced = written.trim().startsWith("#") ? bare.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2") : bare;
  return foldText(spaced).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0);
}

function compile(written: string, tier: ContentTermTier): ContentTerm | null {
  const words = wordsOf(written);
  if (words.length === 0) return null;
  const key = words.join("");
  const body = words.map((word) => word.replace(ESCAPE, "\\$&")).join("[\\s_.\\-]*");
  return {
    key,
    label: written.trim(),
    tier,
    pattern: new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "u"),
  };
}

/** All of a post is read, long articles included, up to this much text (well past any real post). */
export const MAX_TEXT = 2_000_000;
const MAX_TAGS = 128;

export class ContentTermFilter {
  readonly terms: ContentTerm[];

  constructor(readonly config: ContentTermConfig) {
    const keysOf = (list: readonly string[]) => new Set(list.map((written) => wordsOf(written).join("")));
    const always = keysOf(config.alwaysReject);
    const byUse = keysOf(config.byUse ?? []);
    // Every written form of a term shares its letters ("Gay sex", "#GaySex"); the pattern uses the form with
    // the most words, so "fem boys" still matches as two words, and the label is the first form written.
    const forms = new Map<string, string[]>();
    for (const written of [...config.alwaysReject, ...(config.byUse ?? []), ...config.terms]) {
      const key = wordsOf(written).join("");
      if (!key) continue;
      const list = forms.get(key);
      if (list) list.push(written);
      else forms.set(key, [written]);
    }
    const terms: ContentTerm[] = [];
    for (const [key, written] of forms) {
      const widest = written.reduce((best, form) => (wordsOf(form).length > wordsOf(best).length ? form : best));
      const term = compile(widest, always.has(key) ? "always" : byUse.has(key) ? "by-use" : "general");
      if (term) terms.push({ ...term, label: written[0]!.trim() });
    }
    // Always-reject terms first, so an enforced match is found before a report-only one; within a tier the
    // longer term first, so "furry sex" is counted as itself and not as "furry".
    const ordered = (tier: ContentTermTier) =>
      terms.filter((term) => term.tier === tier).sort((left, right) => right.key.length - left.key.length);
    this.terms = [...ordered("always"), ...ordered("by-use"), ...ordered("general")];
  }

  isEnforced(tier: ContentTermTier): boolean {
    if (this.config.mode === "off") return false;
    // A by-use term alone decides nothing: that takes the model's word (ContentTermScreen).
    return tier === "always" || (tier === "general" && this.config.mode === "enforce");
  }

  /**
   * The first matching term, enforced matches first: hashtags, then text. By-use terms are left to `matchByUse`.
   * Returns null when the mode is off or nothing matches.
   */
  match(input: ContentTermInput): ContentTermMatch | null {
    let report: ContentTermMatch | null = null;
    for (const match of this.matches(input, (term) => term.tier !== "by-use")) {
      if (match.enforced) return match;
      report ??= match;
    }
    return report;
  }

  /** The first by-use term in a post, for the model to judge. */
  matchByUse(input: ContentTermInput): ContentTermMatch | null {
    for (const match of this.matches(input, (term) => term.tier === "by-use")) return match;
    return null;
  }

  private *matches(input: ContentTermInput, wanted: (term: ContentTerm) => boolean): Generator<ContentTermMatch> {
    const terms = this.config.mode === "off" ? [] : this.terms.filter(wanted);
    if (terms.length === 0) return;
    const joined = input.texts.filter((text): text is string => typeof text === "string" && text.length > 0)
      .join("\n").slice(0, MAX_TEXT);
    const tags = (input.hashtags ?? []).slice(0, MAX_TAGS).filter((tag) => typeof tag === "string" && tag.length <= 200);
    const post = [joined, ...tags].join("\n");
    const tagKeys = new Set(tags.flatMap((tag) => hashtagKeys(tag, post)));
    const folded = joined ? foldText(joined) : "";
    const variants = folded ? [...new Set([...spellings(folded), ...unmaskedSpellings(joined).map((spelling) => spelling.text)])] : [];
    for (const term of terms) {
      let field: "text" | "hashtag" | null = null;
      if (tagKeys.has(term.key)) field = "hashtag";
      else if (variants.some((variant) => term.pattern.test(variant))) field = "text";
      if (field) yield { term, field, enforced: this.isEnforced(term.tier) };
    }
  }
}

// ---------------------------------------------------------------------------
// Text the filter reads from a post
// ---------------------------------------------------------------------------

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).filter((item): item is string => typeof item === "string");
  }
  return [];
}

/** Alt and title attributes in HTML (inline images, abbreviations), which readers also see. */
export function htmlAttributeText(html: string): string[] {
  const values: string[] = [];
  for (const match of html.matchAll(/\s(?:alt|title|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    values.push(htmlToText(match[1] ?? match[2] ?? ""));
    if (values.length >= 256) break;
  }
  return values;
}

const NOT_SCREENED = new Set(["Flag", "Delete", "Undo", "Tombstone", "Block", "Reject"]);
const POST_TYPES = new Set(["Note", "Article", "Page", "Question", "Event", "Image", "Video", "Audio"]);
const MAX_LEVELS = 3;
const MAX_POSTS = 20;

/**
 * The posts an activity brings, or the post itself. A community passes on the activity that brought the post (Announce
 * of a Create), so a post can be two levels in. What is inside a post is not looked into.
 */
function postsIn(value: unknown, level = 0, found: Record<string, unknown>[] = []): Record<string, unknown>[] {
  for (const item of [value].flat().slice(0, MAX_POSTS)) {
    if (!item || typeof item !== "object" || found.length >= MAX_POSTS) continue;
    const object = shortNames(item as Record<string, unknown>);
    const types = activityTypes(object);
    const only = (known: ReadonlySet<string>) => types.length > 0 && types.every((type) => known.has(type));
    // Reports quote what they report, and removals carry no post: neither is screened.
    if (only(NOT_SCREENED)) continue;
    // Only posts are screened: a profile update (Person, Service, Group) or a collection is not a post.
    if (types.some((type) => POST_TYPES.has(type))) found.push(object);
    if (level < MAX_LEVELS && !only(POST_TYPES)) postsIn(object["object"], level + 1, found);
  }
  return found;
}

/** Text, content warning, title, alt text and hashtags of an ActivityPub post (the object of the activity, or the object itself). */
export function activityPubTermFields(activity: Record<string, unknown>): { texts: string[]; hashtags: string[] } {
  const fields = postsIn(activity).map(fieldsOfPost);
  return { texts: fields.flatMap(({ texts }) => texts), hashtags: fields.flatMap(({ hashtags }) => hashtags) };
}

function fieldsOfPost(object: Record<string, unknown>): { texts: string[]; hashtags: string[] } {
  const texts: string[] = [];
  // Content that isn't HTML (text/plain, text/markdown) is shown as written, so it is read as written.
  const isHtml = (mediaType: unknown) => {
    const type = typeof mediaType === "string" ? mediaType.toLowerCase() : "text/html";
    return type.startsWith("text/html") || type.includes("xhtml");
  };
  const read = (value: string, html: boolean) => {
    if (html) texts.push(htmlToText(value), ...htmlAttributeText(value));
    else texts.push(value);
  };
  for (const field of ["content", "contentMap", "summary", "summaryMap", "name", "nameMap"]) {
    const html = field === "content" || field === "contentMap" ? isHtml(object["mediaType"]) : true;
    for (const value of strings(object[field])) read(value, html);
  }
  // The author's source (Markdown or plain text), which some readers show when there is no content.
  const source = object["source"];
  if (source && typeof source === "object" && !Array.isArray(source)) {
    const record = source as Record<string, unknown>;
    if (typeof record["content"] === "string") read(record["content"], isHtml(record["mediaType"] ?? "text/plain"));
  }
  // Poll options are read as part of the post.
  for (const field of ["oneOf", "anyOf"]) {
    // A single option may come without its list.
    const options = [object[field]].flat() as unknown[];
    for (const option of options.slice(0, 64)) {
      if (!option || typeof option !== "object" || Array.isArray(option)) continue;
      for (const key of ["name", "nameMap"]) texts.push(...strings((option as Record<string, unknown>)[key]).map(htmlToText));
    }
  }
  const attachments = Array.isArray(object["attachment"]) ? object["attachment"] : [object["attachment"]];
  for (const attachment of attachments.slice(0, 32)) {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) continue;
    const record = attachment as Record<string, unknown>;
    for (const field of ["name", "summary", "nameMap"]) texts.push(...strings(record[field]));
  }
  const hashtags: string[] = [];
  const tags = Array.isArray(object["tag"]) ? object["tag"] : [object["tag"]];
  for (const tag of tags.slice(0, MAX_TAGS)) {
    if (!tag || typeof tag !== "object" || Array.isArray(tag)) continue;
    const record = tag as Record<string, unknown>;
    if (activityTypes(record).includes("Hashtag") && typeof record["name"] === "string") {
      hashtags.push(record["name"]);
    }
  }
  return { texts, hashtags };
}

// Every text a reader sees: body, blocks, titles, link cards, image and video alt text, captions.
const TEXT_KEYS = new Set([
  "text", "plaintext", "textContent", "bodyPlain", "content", "title", "subtitle", "description", "summary", "alt", "caption",
]);

/** What the author of an ATProto post marked it with (self-labels). */
export function selfLabels(record: Record<string, unknown> | null): string[] {
  const labels = record?.["labels"];
  const values = labels && typeof labels === "object" ? (labels as Record<string, unknown>)["values"] : null;
  return (Array.isArray(values) ? values : []).flatMap((label) => {
    const value = label && typeof label === "object" ? (label as Record<string, unknown>)["val"] : null;
    return typeof value === "string" ? [value] : [];
  });
}

/** Whether the author marked an ATProto post as adult. */
export function selfLabelledAdult(record: Record<string, unknown> | null): boolean {
  return selfLabels(record).some((value) => value === "porn" || value === "sexual");
}

/** Text, alt text, link card and hashtags of an ATProto record (posts and long-form documents). */
export function atprotoTermFields(record: Record<string, unknown>, envelopeText: string | null, envelopeTags: readonly string[]):
  { texts: string[]; hashtags: string[] } {
  const texts: string[] = envelopeText ? [envelopeText] : [];
  const hashtags = [...envelopeTags];
  if (Array.isArray(record["tags"])) {
    for (const tag of (record["tags"] as unknown[]).slice(0, MAX_TAGS)) if (typeof tag === "string") hashtags.push(tag);
  }
  // The whole record's own text: a long-form document's full body (not the shortened moderation preview),
  // its title, standfirst, every block's plain text and image alt text, and the post's embeds.
  let length = 0;
  let nodes = 0;
  const walk = (node: unknown, depth: number) => {
    if (length >= MAX_TEXT || nodes >= 50_000 || depth > 16 || !node || typeof node !== "object") return;
    nodes += 1;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "facets" || key.startsWith("_") || key.startsWith("$")) continue;
      if (typeof value === "string") {
        if (TEXT_KEYS.has(key)) {
          texts.push(value);
          length += value.length;
        }
      } else if (value && typeof value === "object") {
        walk(value, depth + 1);
      }
    }
  };
  walk(record, 0);
  return { texts, hashtags };
}
