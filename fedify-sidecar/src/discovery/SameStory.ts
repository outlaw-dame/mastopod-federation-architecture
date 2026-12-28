/**
 * Which web pages are about the same event: articles of different sites, by their headlines.
 *
 * Two headlines belong together when all of this is so:
 *   - they are in the same language, one of those this was tried on;
 *   - EmbeddingGemma 2 (ModelProcess) puts them at least ALIKE close;
 *   - they share at least SHARED telling words (long ones, numbers, abbreviations), and those are at least SHARED_PART of
 *     all their telling words. Without the second, headlines about one war, race or club were joined on its name alone.
 * On 1,421 headlines of 27 December 2026 in these languages, with Google News's grouping as the answer, that was right for
 * 98% of the pairs (91% without SHARED_PART) and found 20% of those there were (32%). SHARED_PART was chosen on the same
 * headlines; rules this strict were right for about 98% on stories they weren't chosen on. A wrong pair misleads and a
 * missing one doesn't, so the line is drawn high. Two larger open language models, asked about the pairs just below it, only confirmed some and are not used.
 *
 * Headlines in two of these languages share few words, so what they name decides instead: the people, places and other
 * things Memory linked to Wikidata (`about`). They belong together when they name two of the same, not countries alone,
 * and are at least ALIKE_NAMED close, or name one of the same and are at least ALIKE_ACROSS close. Chosen on headlines of
 * 27 December 2026; on 1,320 of 16 to 19 December, read by hand, 14 of the 15 pairs it joined were one event.
 *
 * A page joins a story only when it matches every page in it, so a chain of neighbours can't tie two events together.
 *
 * Nothing waits for the model: an answer holds the stories that can be told now, and headlines not read yet are read
 * behind it, once each (kept in Valkey). Only headlines of public pages are read, and nothing leaves this server.
 */
import { createHash } from "node:crypto";
import type { DiscoveryCache } from "./AccountConsent.js";
import { detectLanguage, languageCode } from "./Languages.js";
import type { ModelProcess } from "./ModelProcess.js";

export const MAX_STORY_PAGES = 60;
export const MAX_HEADLINE = 300;
const ALIKE = 0.94;
const ALIKE_NAMED = 0.88;
const ALIKE_ACROSS = 0.92;
const SHARED = 2;
const SHARED_PART = 0.2;
const LANGUAGES: ReadonlySet<string> = new Set(["de", "en", "es", "fr", "ja", "pt"]);
/** Longer than a page stays in a list. */
const KEEP_SECONDS = 2 * 24 * 60 * 60;
const BATCH = 8;
/** For a batch, the start of the model included. */
const ANSWER_MS = 90 * 1000;
/** How long the model is left alone after a failure. */
const REST_MS = 15 * 60 * 1000;
const MAX_WAITING = 300;
const DIMENSIONS = 768;

/** Something a headline names, by its Wikidata item. */
export interface Subject { item: string; country: boolean }
export const MAX_SUBJECTS = 20;
export interface Headline { url: string; title: string; language?: string | null; about?: readonly Subject[] }

type Logger = { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };

interface Page { index: number; site: string; language: string; /** Read from the headline itself, not only what the page declares. */ detected: boolean; words: ReadonlySet<string>; about: readonly Subject[]; vector: Float32Array }

export class SameStory {
  private readonly waiting = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  private restUntil = 0;

  constructor(private readonly deps: {
    cache: DiscoveryCache;
    process: Pick<ModelProcess, "ask">;
    language?: (text: string) => Promise<string | null>;
    now?: () => number;
    logger?: Logger;
  }) {}

  /** The stories several of these pages tell, each as places in the list in its order. `complete` is false while some headlines are still to be read. */
  async group(items: readonly Headline[]): Promise<{ stories: number[][]; complete: boolean }> {
    const headlines = await Promise.all(items.slice(0, MAX_STORY_PAGES).map(async (item, index) => {
      const site = siteOf(item.url);
      const title = headlineOf(item.title, site);
      const detected = await (this.deps.language ?? detectLanguage)(title).catch(() => null);
      const language = detected ?? languageCode(item.language);
      if (!site || !title || !language || !LANGUAGES.has(language)) return null;
      return { index, site, title, language, detected: detected !== null, words: tellingWords(title, language), about: distinct(item.about ?? []), kept: await this.kept(title) };
    }));
    const readable = headlines.filter((headline) => headline !== null);
    const unread = [...new Set(readable.filter(({ kept }) => !kept).map(({ title }) => title))];
    this.read(unread);
    const pages = readable.flatMap(({ kept, title: _title, ...page }): Page[] => (kept ? [{ ...page, vector: kept }] : []));
    return { stories: storiesOf(pages), complete: unread.length === 0 };
  }

  /** Has the model read these behind whoever asked. Never throws. */
  private read(titles: readonly string[]): void {
    if (this.now() < this.restUntil) return;
    const open = titles.filter((title) => !this.waiting.has(title)).slice(0, Math.max(0, MAX_WAITING - this.waiting.size));
    if (!open.length) return;
    for (const title of open) this.waiting.add(title);
    this.work = this.work.then(() => this.readNow(open)).finally(() => { for (const title of open) this.waiting.delete(title); });
  }

  private async readNow(titles: readonly string[]): Promise<void> {
    if (this.now() < this.restUntil) return;
    const started = this.now();
    let cpuMs = 0;
    try {
      for (let i = 0; i < titles.length; i += BATCH) {
        const batch = titles.slice(i, i + BATCH);
        const message = await this.deps.process.ask({ texts: batch, about: "event" }, ANSWER_MS);
        const answers = Array.isArray(message["answers"]) ? message["answers"] : [];
        const vectors = answers.map(unitVector);
        if (vectors.length !== batch.length || vectors.some((vector) => !vector)) throw new Error("the model answered something else");
        await Promise.all(batch.map((title, index) => {
          const { buffer } = vectors[index]!;
          return this.deps.cache.set(cacheKey(title), Buffer.from(buffer).toString("base64"), "EX", KEEP_SECONDS).catch(() => undefined);
        }));
        cpuMs += Number(message["cpuMs"]) || 0;
      }
      this.deps.logger?.info?.("discovery: headlines read for their story", { headlines: titles.length, cpuMs, tookMs: this.now() - started });
    } catch (error) {
      this.restUntil = this.now() + REST_MS;
      this.deps.logger?.warn("discovery: headlines could not be read for their story", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async kept(title: string): Promise<Float32Array | null> {
    const value = await this.deps.cache.get(cacheKey(title)).catch(() => null);
    if (!value) return null;
    const bytes = Uint8Array.from(Buffer.from(value, "base64"));
    return bytes.byteLength === DIMENSIONS * 4 ? new Float32Array(bytes.buffer) : null;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/**
 * Each page goes to the first story in its language whose every page it matches, or begins one. Then stories of
 * different languages are put together the same way, so a page in another language never keeps two apart that match.
 */
function storiesOf(pages: readonly Page[]): number[][] {
  const matching = (a: readonly Page[]) => (b: readonly Page[]) => b.every((other) => a.every((page) => sameEvent(page, other)));
  const own: Page[][] = [];
  for (const page of pages) {
    const story = own.filter(([first]) => first!.language === page.language).find(matching([page]));
    if (story) story.push(page);
    else own.push([page]);
  }
  const stories: Page[][] = [];
  for (const story of own) {
    // Two of one language were already found not to be one event.
    const other = stories.find(matching(story));
    if (other) other.push(...story);
    else stories.push([...story]);
  }
  return stories.filter(({ length }) => length > 1).map((story) => story.map(({ index }) => index).sort((a, b) => a - b));
}

const distinct = (about: readonly Subject[]): Subject[] => [...new Map(about.map((subject) => [subject.item, subject])).values()];

function sameEvent(a: Page, b: Page): boolean {
  if (sameSite(a.site, b.site)) return false;
  if (a.language !== b.language) {
    // A wrongly declared language would let two headlines of one language past the rule for them, and a publisher's
    // translations of its own article are not two sites telling a story.
    if (!a.detected || !b.detected || publisherOf(a.site) === publisherOf(b.site)) return false;
    const both = a.about.filter(({ item }) => b.about.some((other) => other.item === item));
    if (!both.length) return false;
    return alikeness(a, b) >= (both.length > 1 && both.some(({ country }) => !country) ? ALIKE_NAMED : ALIKE_ACROSS);
  }
  let shared = 0;
  for (const word of a.words) if (b.words.has(word)) shared += 1;
  if (shared < SHARED || shared < SHARED_PART * (a.words.size + b.words.size - shared)) return false;
  return alikeness(a, b) >= ALIKE;
}

function alikeness(a: Page, b: Page): number {
  let alike = 0;
  for (let i = 0; i < DIMENSIONS; i += 1) alike += a.vector[i]! * b.vector[i]!;
  return alike;
}

const sameSite = (a: string, b: string): boolean => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

/**
 * What a publisher's language editions share: "euronews.com" of "de.euronews.com", "example.co.uk" of "cy.example.co.uk".
 * Hosts of many publishers (wordpress.com) count as one, which at worst leaves two of their pages apart.
 */
function publisherOf(site: string): string {
  const labels = site.split(".");
  const ending = labels.length > 2 && labels.at(-1)!.length === 2 && /^(?:ac|co|com|edu|gob|gouv|gov|go|ne|net|or|org)$/u.test(labels.at(-2)!) ? 3 : 2;
  return labels.slice(-ending).join(".");
}

function siteOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./u, "") || null;
  } catch {
    return null;
  }
}

/** A page's title without its site's name at the end ("… | BBC News"), which says nothing about the event. Exported for tests. */
export function headlineOf(title: string, site: string | null): string {
  const plain = title.replace(/\s+/gu, " ").trim().slice(0, MAX_HEADLINE);
  const end = /^(.+)\s[|–—-]\s([^|–—]{2,40})$/u.exec(plain);
  if (!end || !site) return plain;
  const name = end[2]!.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const labels = site.split(".").slice(0, -1).map((label) => label.replace(/-/gu, "")).filter(({ length }) => length > 2);
  return name && labels.some((label) => label.includes(name) || name.includes(label)) ? end[1]!.trim() : plain;
}

/** What tells one event from another, as it was in the trial: long words, numbers and abbreviations; pairs of letters in Japanese, which has no spaces. Exported for tests. */
export function tellingWords(title: string, language: string): ReadonlySet<string> {
  if (language === "ja") {
    const letters = [...title.replace(/[^\p{L}\p{N}_]/gu, "")];
    return new Set(letters.slice(1).map((letter, index) => letters[index]! + letter));
  }
  return new Set((title.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [])
    .filter((word) => [...word].length > 3 || /^\p{N}+$/u.test(word) || (word === word.toUpperCase() && word !== word.toLowerCase()))
    .map((word) => word.toLowerCase()));
}

function unitVector(answer: unknown): Float32Array | null {
  const values = (answer as { vector?: unknown } | null)?.vector;
  if (!Array.isArray(values) || values.length !== DIMENSIONS || !values.every((value) => Number.isFinite(value))) return null;
  const length = Math.hypot(...values as number[]);
  return length > 0 ? Float32Array.from(values as number[], (value) => value / length) : null;
}

const cacheKey = (title: string): string => `discovery:headline:v1:${createHash("sha256").update(title).digest("base64url")}`;
