/**
 * Sorts posts whose hashtags don't say their category, by what they are about
 * (EmbeddingGemma 2, words only; see topic-model/).
 *
 * The model runs in a process of its own: it would hold this one up for about
 * a tenth of a second per post, and it takes several hundred megabytes. It is
 * started when there is something to sort and ended after IDLE_MS without, so
 * the memory is only used while people look at Explore. It gets no secrets.
 *
 * Nothing waits for it: lists are answered with the categories already known,
 * and the rest is sorted behind them, once per post (kept in Valkey). When the
 * model can't run, posts are left without a category, as before.
 *
 * Off unless DISCOVERY_TOPIC_MODEL is "true". Only public posts already on their
 * way into a list are sorted, and nothing leaves this server.
 */
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { DiscoveryCache } from "./AccountConsent.js";
import { type Category, isCategory } from "./Categories.js";

/** Below this the model stays silent; above it, it is right about nine times in ten. */
const SURE = 0.7;
const IDLE_MS = 5 * 60 * 1000;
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
const NONE = "-";

export interface TopicProcess {
  send(message: { id: number; texts: string[] }): void;
  onMessage(listener: (message: unknown) => void): void;
  onEnd(listener: (reason: string) => void): void;
  stop(): void;
}

export interface Unsorted { key: string; text: string }

type Logger = { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };

/** What the model reads: the words without links, mentions and hashtags, as it learned them. Null when too little is left. */
export function wordsOf(text: string): string | null {
  const words = text.replace(/https?:\/\/\S+/giu, " ").replace(/[#＃@][\p{L}\p{M}\p{N}_.@-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return (words.match(/\p{L}/gu)?.length ?? 0) < MIN_LETTERS ? null : words.slice(0, MAX_TEXT);
}

function startProcess(): TopicProcess {
  // From src and from dist alike, the folder is two levels up.
  const child = fork(fileURLToPath(new URL("../../topic-model/worker.mjs", import.meta.url)), [], {
    execArgv: [],
    env: { PATH: process.env["PATH"], NODE_ENV: process.env["NODE_ENV"], HF_CACHE_DIR: process.env["HF_CACHE_DIR"] || "models" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  return {
    send: (message) => { child.send(message, () => undefined); },
    onMessage: (listener) => { child.on("message", listener); },
    onEnd: (listener) => {
      child.on("error", (error) => listener(error.message));
      child.on("exit", (code, signal) => listener(`ended with ${signal ?? code}`));
    },
    stop: () => { child.kill(); },
  };
}

interface Running {
  process: TopicProcess;
  waiting: Map<number, { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }>;
}

export class TopicModel {
  private running: Running | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private work: Promise<unknown> = Promise.resolve();
  /** Being sorted now, so two lists with the same post ask once. */
  private readonly asked = new Map<string, Promise<Category | null>>();
  private restUntil = 0;
  private nextId = 0;

  constructor(private readonly deps: {
    cache: DiscoveryCache;
    start?: () => TopicProcess;
    idleMs?: number;
    answerMs?: number;
    now?: () => number;
    logger?: Logger;
  }) {}

  /** The categories known for these keys, now; null for what isn't sorted or can't be told. */
  async known(keys: string[]): Promise<(Category | null)[]> {
    return (await Promise.all(keys.map((key) => this.kept(key)))).map((value) => (isCategory(value) ? value : null));
  }

  /** Sorts what isn't yet. Never throws; a post the model couldn't be asked about is asked about again later. */
  async sort(items: Unsorted[]): Promise<(Category | null)[]> {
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
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const running = this.running;
    this.running = null;
    running?.process.stop();
  }

  private async sortNow(open: { item: Unsorted; words: string; resolve: (category: Category | null) => void }[]): Promise<void> {
    const started = this.now();
    const total = { posts: 0, named: 0, cpuMs: 0, memoryMb: 0 };
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    try {
      // Queued before the model failed: left for after the rest, like what comes in during it.
      if (started < this.restUntil) return;
      for (let i = 0; i < open.length; i += BATCH) {
        const batch = open.slice(i, i + BATCH);
        const message = await this.ask(batch.map(({ words }) => words));
        const answers = Array.isArray(message["answers"]) ? message["answers"] : [];
        if (answers.length !== batch.length) throw new Error("the topic model answered for other posts");
        await Promise.all(batch.map(async ({ item, resolve }, index) => {
          const { category, sure } = (answers[index] ?? {}) as { category?: unknown; sure?: unknown };
          const named = typeof sure === "number" && sure >= SURE && isCategory(category) ? category : null;
          if (named) total.named += 1;
          await this.keep(item.key, named);
          resolve(named);
        }));
        total.posts += batch.length;
        total.cpuMs += Number(message["cpuMs"]) || 0;
        total.memoryMb = Math.max(total.memoryMb, Number(message["memoryMb"]) || 0);
      }
      this.deps.logger?.info?.("discovery: posts sorted by topic", { ...total, tookMs: this.now() - started });
    } catch (error) {
      this.restUntil = this.now() + REST_MS;
      this.stop();
      this.deps.logger?.warn("discovery: the topic model did not answer", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      for (const { item, resolve } of open) {
        this.asked.delete(item.key);
        resolve(null);
      }
      if (this.running) {
        this.idle = setTimeout(() => this.stop(), this.deps.idleMs ?? IDLE_MS);
        this.idle.unref?.();
      }
    }
  }

  private ask(texts: string[]): Promise<Record<string, unknown>> {
    const { process: child, waiting } = this.running ??= this.start();
    const id = ++this.nextId;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer in time")), this.deps.answerMs ?? ANSWER_MS);
      timer.unref?.();
      const settle = <T>(done: (value: T) => void) => (value: T) => { clearTimeout(timer); waiting.delete(id); done(value); };
      waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
      child.send({ id, texts });
    });
  }

  private start(): Running {
    const running: Running = { process: (this.deps.start ?? startProcess)(), waiting: new Map() };
    const fail = (reason: string) => {
      if (this.running === running) this.running = null;
      for (const { reject } of [...running.waiting.values()]) reject(new Error(reason));
    };
    running.process.onEnd(fail);
    running.process.onMessage((raw) => {
      const message = (raw ?? {}) as Record<string, unknown>;
      if (typeof message["id"] !== "number") return fail(String(message["failed"] ?? "the topic model sent something else"));
      const asked = running.waiting.get(message["id"]);
      if (typeof message["failed"] === "string") asked?.reject(new Error(message["failed"]));
      else asked?.resolve(message);
    });
    return running;
  }

  private kept(key: string): Promise<string | null> {
    return this.deps.cache.get(cacheKey(key)).catch(() => null);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

const cacheKey = (key: string): string => `discovery:topic:v1:${createHash("sha256").update(key).digest("base64url")}`;
