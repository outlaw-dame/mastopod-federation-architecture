/**
 * Which languages a post or topic is in, and putting a reader's own first.
 *
 * What the author declared counts. Only a post that declares nothing is looked
 * at, with ELD (Apache-2.0), in this process; short posts fool every detector,
 * so an answer it isn't sure of is no answer. A post or topic whose language
 * isn't known is treated as readable by everyone, never held back for it.
 */
import { logger } from "../utils/logger.js";

export const MAX_READER_LANGUAGES = 10;
/** Letters a text needs, without links, names and hashtags, before its language is guessed. */
const MIN_LETTERS = 12;
/** A topic is in every language with at least this share of its people. */
const TOPIC_SHARE = 0.2;
/** Older or narrower codes for the same language. */
const SAME: Record<string, string> = { iw: "he", in: "id", nb: "no", nn: "no", ji: "yi" };

/** "pt-BR" to "pt"; null for what is not a language. */
export function languageCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = /^([a-z]{2,3})(?:[-_][a-z0-9]{1,8})*$/iu.exec(value.trim())?.[1]?.toLowerCase();
  return !code || code === "und" || code === "mul" || code === "zxx" ? null : SAME[code] ?? code;
}

export function languageCodes(values: unknown, limit = MAX_READER_LANGUAGES): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.map(languageCode).filter((code): code is string => code !== null))].slice(0, limit);
}

type Detector = { detect(text: string): { language: string; isReliable(): boolean } };
let loading: Promise<Detector | null> | null = null;

/** Loaded at the first post without a declared language: it takes some 170 MB. */
function detector(): Promise<Detector | null> {
  loading ??= import("eld/small").then(({ eld }) => eld as Detector).catch((error: unknown) => {
    logger.warn("discovery: language detection is off", { error: error instanceof Error ? error.message : String(error) });
    return null;
  });
  return loading;
}

/** The language a text is in, or null when that isn't clear. */
export async function detectLanguage(text: string): Promise<string | null> {
  const words = text.replace(/https?:\/\/\S+/giu, " ").replace(/[@#＃][\p{L}\p{M}\p{N}_.@-]+/gu, " ").slice(0, 1000);
  if ((words.match(/\p{L}/gu)?.length ?? 0) < MIN_LETTERS) return null;
  const found = (await detector())?.detect(words);
  return found?.isReliable() ? languageCode(found.language) : null;
}

/** The languages most of a topic's people use it in, from how many use it in each. */
export function mainLanguages(counts: Iterable<readonly [language: string, people: number]>): string[] {
  const merged = new Map<string, number>();
  for (const [language, people] of counts) {
    const code = languageCode(language);
    if (code && people > 0) merged.set(code, (merged.get(code) ?? 0) + people);
  }
  const total = [...merged.values()].reduce((sum, people) => sum + people, 0);
  return [...merged].filter(([, people]) => people >= total * TOPIC_SHARE).sort((a, b) => b[1] - a[1]).map(([code]) => code);
}

/** The same order, with what is in none of the reader's languages after the rest. */
export function readersFirst<T extends { langs: string[] }>(items: T[], reader: readonly string[]): T[] {
  if (!reader.length) return items;
  const readable = (item: T) => !item.langs.length || item.langs.some((code) => reader.includes(code));
  return [...items.filter(readable), ...items.filter((item) => !readable(item))];
}
