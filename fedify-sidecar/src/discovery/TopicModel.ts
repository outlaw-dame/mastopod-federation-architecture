/**
 * Sorts posts whose hashtags don't say their category, by what they are about
 * (EmbeddingGemma 2; see topic-model/).
 *
 * The model runs in a process of its own (ModelProcess.ts), started when there
 * is something to sort and ended when nothing follows.
 *
 * Nothing waits for it: lists are answered with the categories already known,
 * and the rest is sorted behind them, once per post (kept in Valkey). When the
 * model can't run, posts are left without a category, as before.
 *
 * A post with few words that the model can't place by them may be asked about
 * again with its first picture (DISCOVERY_TOPIC_PICTURES): "true" uses the
 * answers; "measure" does the same work and logs what it costs, and shows none
 * of it. Reading a picture takes some twenty times as long as reading words.
 *
 * Off unless DISCOVERY_TOPIC_MODEL is "true". Only public posts already on their
 * way into a list are sorted, and nothing leaves this server.
 */
import { createHash } from "node:crypto";
import type { DiscoveryCache } from "./AccountConsent.js";
import { type Category, isCategory } from "./Categories.js";
import { ModelProcess, type TopicProcess } from "./ModelProcess.js";

/** Below this the model stays silent; above it, it is right about nine times in ten. */
const SURE = 0.7;
/** Longer than any list stays, so a post is sorted once. */
const KEEP_SECONDS = 2 * 24 * 60 * 60;
const BATCH = 8;
/** For a batch, the start of the model included. */
const ANSWER_MS = 90 * 1000;
/** How long the model is left alone after a failure. */
const REST_MS = 15 * 60 * 1000;
/** Enough for what Explore lists in a refresh; more than this waiting means something is wrong. */
const MAX_WAITING = 1000;
/** Fewer letters say too little. */
const MIN_LETTERS = 20;
const MAX_TEXT = 1000;
/** With fewer letters than this, the picture says more than the words. */
const FEW_LETTERS = 40;
const MAX_DESCRIPTION = 500;
/** Pictures waiting at once; the rest is asked about at the next refresh. */
const MAX_PICTURES = 60;
const NONE = "-";

/** A post's first picture, or a still of its video, small if there is a choice. */
export interface Picture { url: string; description: string }

export interface Unsorted { key: string; text: string; picture?: Picture | null }

export type PictureMode = "off" | "measure" | "on";

export const pictureMode = (value: string | undefined): PictureMode => (value === "true" ? "on" : value === "measure" ? "measure" : "off");

type Logger = { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };

/** What the model reads: the words without links, mentions and hashtags, as it learned them. Null when too little is left. */
export function wordsOf(text: string): string | null {
  const words = plain(text);
  return letters(words) < MIN_LETTERS ? null : words.slice(0, MAX_TEXT);
}

const plain = (text: string): string =>
  text.replace(/https?:\/\/\S+/giu, " ").replace(/[#＃@][\p{L}\p{M}\p{N}_.@-]+/gu, " ").replace(/\s+/gu, " ").trim();
const letters = (words: string): number => words.match(/\p{L}/gu)?.length ?? 0;

/** The words that go with a picture, its description included; null when there are enough to do without it. */
function wordsWithPicture({ text, picture }: Unsorted): string | null {
  const words = [plain(text), plain(picture?.description ?? "").slice(0, MAX_DESCRIPTION)].filter(Boolean).join(" ");
  return letters(words) < FEW_LETTERS ? words : null;
}

export class TopicModel {
  private readonly model: ModelProcess;
  private work: Promise<unknown> = Promise.resolve();
  /** Being sorted now, so two lists with the same post ask once. */
  private readonly asked = new Map<string, Promise<Category | null>>();
  private readonly pictured = new Set<string>();
  private restUntil = 0;

  constructor(private readonly deps: {
    cache: DiscoveryCache;
    /** The process to ask; one of its own when left out. */
    process?: ModelProcess;
    start?: () => TopicProcess;
    pictures?: PictureMode;
    /** Gets a picture's file from a public address; null when it can't be had. */
    getPicture?: (url: string) => Promise<Buffer | null>;
    idleMs?: number;
    answerMs?: number;
    now?: () => number;
    logger?: Logger;
  }) {
    this.model = deps.process ?? new ModelProcess({
      ...(deps.start ? { start: deps.start } : {}), ...(deps.idleMs ? { idleMs: deps.idleMs } : {}), pictures: (deps.pictures ?? "off") !== "off",
    });
  }

  /** The categories known for these keys, now; null for what isn't sorted or can't be told. */
  async known(keys: string[]): Promise<(Category | null)[]> {
    return Promise.all(keys.map(async (key) => {
      const value = await this.kept(key);
      if (isCategory(value)) return value;
      const seen = this.deps.pictures === "on" ? await this.kept(pictureKey(key)) : null;
      return isCategory(seen) ? seen : null;
    }));
  }

  /** Sorts what isn't yet. Never throws; a post the model couldn't be asked about is asked about again later. */
  async sort(items: Unsorted[]): Promise<(Category | null)[]> {
    const answers = await this.sortWords(items);
    if ((this.deps.pictures ?? "off") === "off" || !this.deps.getPicture) return answers;
    await this.sortPictures(items.filter((item, index) => !answers[index] && item.picture));
    return this.deps.pictures === "on" ? this.known(items.map(({ key }) => key)) : answers;
  }

  private async sortWords(items: Unsorted[]): Promise<(Category | null)[]> {
    const kept = await Promise.all(items.map(({ key }) => this.kept(key)));
    const open: { item: Unsorted; words: string; resolve: (category: Category | null) => void }[] = [];
    const answers = items.map((item, index) => {
      const value = kept[index];
      if (value) return isCategory(value) ? value : null;
      const words = wordsOf(item.text);
      if (!words) return null;
      const known = this.asked.get(item.key);
      if (known) return known;
      if (this.asked.size >= MAX_WAITING || this.now() < this.restUntil) return null;
      const answer = new Promise<Category | null>((resolve) => { open.push({ item, words, resolve }); });
      this.asked.set(item.key, answer);
      return answer;
    });
    if (open.length) {
      const run = this.work.then(() => this.sortNow(open));
      this.work = run.catch(() => undefined);
    }
    return Promise.all(answers);
  }

  /** Keeps a category worked out from several posts. */
  async keep(key: string, category: Category | null): Promise<void> {
    await this.deps.cache.set(cacheKey(key), category ?? NONE, "EX", KEEP_SECONDS).catch(() => undefined);
  }

  stop(): void {
    this.model.stop();
  }

  private async sortNow(open: { item: Unsorted; words: string; resolve: (category: Category | null) => void }[]): Promise<void> {
    await this.withModel("discovery: posts sorted by topic", async (total) => {
      for (let i = 0; i < open.length; i += BATCH) {
        const batch = open.slice(i, i + BATCH);
        const message = await this.ask(batch.map(({ words }) => words));
        const answers = asList(message["answers"]);
        if (answers.length !== batch.length) throw new Error("the topic model answered for other posts");
        await Promise.all(batch.map(async ({ item, resolve }, index) => {
          const named = nameIn(answers[index]);
          if (named) total.named += 1;
          await this.keep(item.key, named);
          resolve(named);
        }));
        total.posts += batch.length;
        add(total, message);
      }
    });
    for (const { item, resolve } of open) {
      this.asked.delete(item.key);
      resolve(null);
    }
  }

  /** One at a time, each picture dropped before the next is fetched. */
  private async sortPictures(items: Unsorted[]): Promise<void> {
    const open: { key: string; url: string; words: string }[] = [];
    for (const item of items) {
      const words = wordsWithPicture(item);
      if (words === null || this.pictured.has(item.key) || this.pictured.size >= MAX_PICTURES || this.now() < this.restUntil) continue;
      this.pictured.add(item.key);
      if (await this.kept(pictureKey(item.key))) this.pictured.delete(item.key);
      else open.push({ key: item.key, url: item.picture!.url, words });
    }
    if (!open.length) return;
    const run = this.work.then(() => this.withModel("discovery: posts sorted by picture", async (total) => {
      for (const { key, url, words } of open) {
        const file = await this.deps.getPicture!(url).catch(() => null);
        // Asked for again at a later refresh: the server may only be busy.
        if (!file) continue;
        const message = await this.ask([words], file.toString("base64"));
        const named = nameIn(asList(message["answers"])[0]);
        if (named) total.named += 1;
        await this.keep(pictureKey(key), named);
        total.posts += 1;
        add(total, message);
      }
    }));
    this.work = run.catch(() => undefined);
    await run.finally(() => { for (const { key } of open) this.pictured.delete(key); });
  }

  /** Runs some sorting, logs what it cost, never throws. */
  private async withModel(done: string, sort: (total: Total) => Promise<void>): Promise<void> {
    const started = this.now();
    const total: Total = { posts: 0, named: 0, cpuMs: 0, memoryMb: 0 };
    try {
      // Queued before the model failed: left for after the rest, like what comes in during it.
      if (started < this.restUntil) return;
      await sort(total);
      if (total.posts) this.deps.logger?.info?.(done, { ...total, tookMs: this.now() - started });
    } catch (error) {
      this.restUntil = this.now() + REST_MS;
      this.stop();
      this.deps.logger?.warn("discovery: the topic model did not answer", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private ask(texts: string[], picture?: string): Promise<Record<string, unknown>> {
    return this.model.ask({ texts, ...(picture ? { picture } : {}) }, this.deps.answerMs ?? ANSWER_MS);
  }

  private kept(key: string): Promise<string | null> {
    return this.deps.cache.get(cacheKey(key)).catch(() => null);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

interface Total { posts: number; named: number; cpuMs: number; memoryMb: number }

function add(total: Total, message: Record<string, unknown>): void {
  total.cpuMs += Number(message["cpuMs"]) || 0;
  total.memoryMb = Math.max(total.memoryMb, Number(message["memoryMb"]) || 0);
}

/** The category an answer names, when the model is sure of it. */
function nameIn(answer: unknown): Category | null {
  const { category, sure } = (answer ?? {}) as { category?: unknown; sure?: unknown };
  return typeof sure === "number" && sure >= SURE && isCategory(category) ? category : null;
}

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** What a picture said is kept apart, so a measurement changes nothing people see. */
const pictureKey = (key: string): string => `picture ${key}`;
const cacheKey = (key: string): string => `discovery:topic:v1:${createHash("sha256").update(key).digest("base64url")}`;
