/**
 * What public posts mean, as numbers that can be compared: Paper orders For You on the phone by how close a post is to
 * those the reader wants more or less like.
 *
 * EmbeddingGemma 2 (ModelProcess) reads each post once. Its first 256 numbers are kept, a byte each, which is how the
 * model is made to be shortened, with the post's category where it is sure of one.
 *
 * Nothing waits for the model: an answer holds what is known now, and the rest is read behind it. Nothing leaves this
 * server, and nobody says here whom a post is for or what they think of it. A post whose author asks to be left alone by
 * AI (AuthorChoice.ts, or a tag such as #NoAI on the post) isn't read. Kept in Valkey by a hash of the words and their
 * author, never the words; an edited post has other words, and what nobody asks for any more goes after KEEP_SECONDS,
 * which is also how long someone's later no can take to count.
 */
import { createHash } from "node:crypto";
import type { AuthorChoice } from "../content-terms/AuthorChoice.js";
import { extractHashtagsFromText } from "../utils/hashtags.js";
import { hasSearchOptOutTag } from "../utils/searchConsent.js";
import type { DiscoveryCache } from "./AccountConsent.js";
import { type Category, isCategory } from "./Categories.js";
import type { ModelProcess } from "./ModelProcess.js";

export const MAX_MEANINGS = 100;
export const MAX_MEANING_TEXT = 2000;
const DIMENSIONS = 768;
export const KEPT_DIMENSIONS = 256;
const KEEP_SECONDS = 2 * 24 * 60 * 60;
const BATCH = 4;
/** For a batch, the start of the model included. */
const ANSWER_MS = 90 * 1000;
const REST_MS = 5 * 60 * 1000;
const MAX_WAITING = 1000;
const MIN_LETTERS = 3;
/** As in TopicModel: below this the category is left out. */
const SURE = 0.7;
/** Read, and there is nothing to say of it. */
const NONE = "-";
/** Whether the author allows it couldn't be read: asked again after this long. */
const UNSURE_SECONDS = 10 * 60;

export interface PostWords { text: string; /** Actor URI or DID. */ author: string }
/** `numbers`: KEPT_DIMENSIONS signed bytes in base64, to be brought to one length before comparing. */
export interface Meaning { numbers: string; category: Category | null }

type Logger = { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
interface Open { key: string; words: string; author: string }

export class PostMeanings {
  private readonly waiting = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  private restUntil = 0;

  constructor(private readonly deps: {
    cache: DiscoveryCache;
    process: Pick<ModelProcess, "ask">;
    choice: Pick<AuthorChoice, "allows">;
    now?: () => number;
    logger?: Logger;
  }) {}

  /** In the order asked; null for a post not read yet or not to be read. `complete` is false while some are being read. */
  async of(posts: readonly PostWords[]): Promise<{ meanings: (Meaning | null)[]; complete: boolean }> {
    const open = new Map<string, Open>();
    const meanings = await Promise.all(posts.slice(0, MAX_MEANINGS).map(async ({ text, author }) => {
      const words = wordsOf(text);
      if (!words) return null;
      const key = cacheKey(words, author);
      const kept = await this.deps.cache.get(key).catch(() => null);
      if (kept === null) open.set(key, { key, words, author });
      return kept === null ? null : meaningOf(kept);
    }));
    this.read([...open.values()]);
    return { meanings, complete: open.size === 0 };
  }

  private read(posts: readonly Open[]): void {
    if (this.now() < this.restUntil) return;
    const open = posts.filter(({ key }) => !this.waiting.has(key)).slice(0, Math.max(0, MAX_WAITING - this.waiting.size));
    if (!open.length) return;
    for (const { key } of open) this.waiting.add(key);
    this.work = this.work.then(() => this.readNow(open)).finally(() => { for (const { key } of open) this.waiting.delete(key); });
  }

  private async readNow(posts: readonly Open[]): Promise<void> {
    if (this.now() < this.restUntil) return;
    const started = this.now();
    let read = 0;
    let cpuMs = 0;
    try {
      for (let i = 0; i < posts.length; i += BATCH) {
        const batch = posts.slice(i, i + BATCH);
        const allowed = await Promise.all(batch.map(({ author }) => this.deps.choice.allows(author).catch(() => null)));
        // A profile that can't be read now is no yes.
        await Promise.all(batch.map(({ key }, index) => (allowed[index] === true ? null : this.keep(key, NONE, allowed[index] === null ? UNSURE_SECONDS : KEEP_SECONDS))));
        const wanted = batch.filter((_, index) => allowed[index] === true);
        if (!wanted.length) continue;
        const message = await this.deps.process.ask({ texts: wanted.map(({ words }) => words), about: "meaning" }, ANSWER_MS);
        const answers = Array.isArray(message["answers"]) ? message["answers"].map(shortened) : [];
        if (answers.length !== wanted.length || answers.some((answer) => !answer)) throw new Error("the model answered something else");
        await Promise.all(wanted.map(({ key }, index) => this.keep(key, answers[index]!)));
        read += wanted.length;
        cpuMs += Number(message["cpuMs"]) || 0;
      }
      if (read) this.deps.logger?.info?.("discovery: posts read for their meaning", { posts: read, cpuMs, tookMs: this.now() - started });
    } catch (error) {
      this.restUntil = this.now() + REST_MS;
      this.deps.logger?.warn("discovery: posts could not be read for their meaning", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async keep(key: string, value: string, seconds = KEEP_SECONDS): Promise<void> {
    await this.deps.cache.set(key, value, "EX", seconds).catch(() => undefined);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

/** What the model reads: the words without links and names, hashtags as words. Null when there is too little, or the post asks not to be read. */
function wordsOf(text: string): string | null {
  if (hasSearchOptOutTag(extractHashtagsFromText(text))) return null;
  const words = text.slice(0, MAX_MEANING_TEXT).replace(/https?:\/\/\S+/giu, " ").replace(/@[\p{L}\p{N}_.@-]+/gu, " ").replace(/[#＃]/gu, " ").replace(/\s+/gu, " ").trim();
  return (words.match(/\p{L}/gu)?.length ?? 0) < MIN_LETTERS ? null : words.slice(0, 1000);
}

/** "category|numbers", as it is kept. */
function shortened(answer: unknown): string | null {
  const { vector, category, sure } = (answer ?? {}) as { vector?: unknown; category?: unknown; sure?: unknown };
  if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((value) => Number.isFinite(value))) return null;
  const first = vector.slice(0, KEPT_DIMENSIONS) as number[];
  const largest = Math.max(...first.map(Math.abs));
  if (!(largest > 0)) return null;
  const numbers = Buffer.from(Int8Array.from(first, (value) => Math.round((value / largest) * 127)).buffer).toString("base64");
  return `${isCategory(category) && Number(sure) >= SURE ? category : ""}|${numbers}`;
}

function meaningOf(kept: string): Meaning | null {
  const at = kept.indexOf("|");
  if (at < 0) return null;
  const category = kept.slice(0, at);
  return { numbers: kept.slice(at + 1), category: isCategory(category) ? category : null };
}

const cacheKey = (words: string, author: string): string => `discovery:meaning:v1:${createHash("sha256").update(`${author}\n${words}`).digest("base64url")}`;
