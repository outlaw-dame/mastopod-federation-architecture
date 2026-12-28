/**
 * Counts public posts that are hateful, threatening, about self-harm or abusive, in two steps:
 *
 *  1. EmbeddingGemma 2, on this server, reads every post that comes in or goes out publicly and picks out the suspect
 *     ones, about 1 in 20 (topic-model/harm-classifier.json).
 *  2. OpenAI's moderation tool reads the words of those (OpenAiModeration.ts) and says how much of each kind they hold.
 *
 * It only counts: no post waits for it, and none is kept out by it. Counts only: no post text, author or address is
 * stored or logged. What isn't public (followers-only, direct, a space's records) never gets here, and what an author
 * asks to keep from AI (AuthorChoice.ts, or a tag such as #NoAI on the post) is read here but never sent.
 *
 * Posts are taken one at a time, so filtered words, whose posts do wait for the same model (TermSense.ts), wait for
 * one post at most.
 */
import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { type ModelProcess, sharedModelProcess } from "../discovery/ModelProcess.js";
import { metrics } from "../metrics/index.js";
import { logger as sidecarLogger } from "../utils/logger.js";
import { hasSearchOptOutTag } from "../utils/searchConsent.js";
import { extractHashtagsFromText } from "../utils/hashtags.js";
import { actorAllows, type AuthorChoice } from "./AuthorChoice.js";
import type { ContentTermInput } from "./ContentTermFilter.js";
import { spellOutHashtags } from "./HashtagWords.js";
import { HARM_KINDS, ModerationError, type HarmKind, type OpenAiModeration } from "./OpenAiModeration.js";
import { RedisCounts } from "./RedisCounts.js";
import { contextOf } from "./TermSense.js";

export const HARM_COUNTS_KEY = "content-harm:v1:counts";

/** From how much of a kind a post counts, measured on 8,000 new posts (topic-model/README.md says what each finds). */
const LINES: Record<HarmKind, number> = { hate: 0.4, threat: 0.55, "self-harm": 0.12, rude: 0.85 };

export type PostSource = "ap" | "at" | "local";
/**
 * read: EmbeddingGemma answered. suspect: it picked the post out. Of those: asked (OpenAI answered), left-out (the
 * author keeps it from AI, or their profile can't be read) or unanswered. harmful: over the line of a kind or more.
 * unread: EmbeddingGemma couldn't be asked. skipped: too many were waiting.
 */
export const HARM_COUNTS = ["read", "suspect", "asked", "harmful", ...HARM_KINDS, "left-out", "unanswered", "unread", "skipped"] as const;
export type HarmCount = (typeof HARM_COUNTS)[number];

export interface HarmPost extends ContentTermInput {
  source: PostSource;
  /** Actor URI or DID; null for a post that says itself that it isn't for this. */
  author: string | null;
  /** The author's ActivityPub profile, where it was read already. */
  actor?: Record<string, unknown> | null;
}

/** Posts waiting; the model reads about ten a second, so more than this means it can't keep up. */
const MAX_WAITING = 500;
/** The same post comes more than once: relays, both networks, a boost. */
const KEPT_POSTS = 5000;
/** As long as the topics wait: an answer given up on ends the model's process, with whatever else waits for it. */
const ANSWER_MS = 90_000;
/** Characters looked at; the model reads the first thousand of what is left without links. */
const MAX_READ = 5000;
/** How long a shutdown waits for the post being read. */
const STOP_MS = 3000;
const REST_MS = 2 * 60 * 1000;
/** An account or key that isn't accepted won't be a few minutes later. */
const REFUSED_REST_MS = 60 * 60 * 1000;

/** What both steps read: the words, hashtags as words, without links, names and mail addresses. */
export function harmText(fields: ContentTermInput): string {
  let left = MAX_READ;
  const texts = fields.texts.flatMap((text) => {
    const part = (text ?? "").slice(0, left);
    left -= part.length;
    return part ? [part] : [];
  });
  return spellOutHashtags(contextOf({ ...fields, texts }, { pattern: /(?!)/u })).replace(/[^\s@]{1,64}@[^\s@]+/gu, " ").replace(/\s+/gu, " ").trim();
}

type Logger = { warn(message: string, meta?: Record<string, unknown>): void };

export class HarmCheck {
  private readonly counts: RedisCounts;
  private readonly seen = new Set<string>();
  /** `allowed`: what the post and the profile that came with it say of sending it; null when none came. */
  private readonly waiting: Array<{ source: PostSource; author: string | null; text: string; allowed: boolean | null }> = [];
  private busy = false;
  private working: Promise<void> = Promise.resolve();
  private stopped = false;
  private modelRestsUntil = 0;
  private serviceRestsUntil = 0;

  constructor(private readonly deps: {
    moderation: Pick<OpenAiModeration, "score">;
    choice: Pick<AuthorChoice, "allows">;
    redis?: Pick<Redis, "hincrby" | "hgetall"> | null;
    process?: Pick<ModelProcess, "ask">;
    now?: () => number;
    logger?: Logger;
  }) {
    this.counts = new RedisCounts(deps.redis ?? null, HARM_COUNTS_KEY);
  }

  /** Takes a public post to be counted. Returns at once and never throws, so a post goes its way whatever happens here. */
  note(post: HarmPost): void {
    try {
      if (!this.stopped) this.take(post);
    } catch (error) {
      this.warn("Content harm: a post could not be taken", error);
    }
  }

  private take(post: HarmPost): void {
    const text = harmText(post);
    if ((text.match(/\p{L}/gu)?.length ?? 0) < 3) return;
    const key = createHash("sha256").update(text).digest("base64");
    if (this.seen.has(key)) return;
    if (this.waiting.length >= MAX_WAITING) return this.count(post.source, "skipped");
    if (this.seen.size >= KEPT_POSTS) this.seen.delete(this.seen.values().next().value!);
    this.seen.add(key);
    const { source, author } = post;
    const tagged = hasSearchOptOutTag(post.hashtags ?? []) || post.texts.some((words) => hasSearchOptOutTag(extractHashtagsFromText(words ?? "")));
    this.waiting.push({ source, author, text, allowed: tagged || !author ? false : actorAllows(post.actor, author) });
    if (this.busy) return;
    this.busy = true;
    this.working = this.work().catch((error: unknown) => this.warn("Content harm: a post could not be counted", error));
  }

  /** Resolves when nothing waits any more. */
  async idle(): Promise<void> {
    while (this.busy) await this.working;
  }

  /** Lets go of what waits, gives the post being read a moment to be counted, and writes the counts. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.waiting.length = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.idle(), new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_MS); })]);
    clearTimeout(timer);
    await this.flush();
  }

  flush(): Promise<void> {
    return this.counts.flush();
  }

  /** Per source, every count since the check first ran. */
  async report(): Promise<Partial<Record<PostSource, Partial<Record<HarmCount, number>>>>> {
    const report: Partial<Record<PostSource, Partial<Record<HarmCount, number>>>> = {};
    for (const [field, count] of await this.counts.totals()) {
      const [source, name] = field.split("|") as [PostSource, HarmCount];
      (report[source] ??= {})[name] = count;
    }
    return report;
  }

  private count(source: PostSource, name: HarmCount): void {
    this.counts.add(`${source}|${name}`);
    metrics.contentHarmPosts.inc({ protocol: source, outcome: name });
  }

  private async work(): Promise<void> {
    try {
      for (let next = this.waiting.shift(); next; next = this.waiting.shift()) await this.read(next);
    } finally {
      // At once with the last look at what waits, so that no post is left behind.
      this.busy = false;
    }
  }

  private async read({ source, author, text, allowed }: HarmCheck["waiting"][number]): Promise<void> {
    const suspect = await this.isSuspect(text);
    this.count(source, suspect === null ? "unread" : "read");
    if (!suspect) return;
    this.count(source, "suspect");
    if (allowed === false || !author || !await this.deps.choice.allows(author, allowed)) {
      this.count(source, "left-out");
      return;
    }
    const scores = await this.askService(text);
    this.count(source, scores ? "asked" : "unanswered");
    const kinds = scores ? HARM_KINDS.filter((kind) => scores[kind] >= LINES[kind]) : [];
    if (kinds.length > 0) this.count(source, "harmful");
    for (const kind of kinds) this.count(source, kind);
  }

  private async isSuspect(text: string): Promise<boolean | null> {
    if (this.now() < this.modelRestsUntil) return null;
    try {
      const { answers } = await (this.deps.process ?? sharedModelProcess()).ask({ texts: [text], about: "harm" }, ANSWER_MS);
      const suspect = Array.isArray(answers) ? (answers[0] as { suspect?: unknown } | null)?.suspect : null;
      if (typeof suspect !== "boolean") throw new Error("the model answered something else");
      return suspect;
    } catch (error) {
      this.modelRestsUntil = this.now() + REST_MS;
      this.warn("Content harm: the model did not answer; posts go uncounted for a while", error);
      return null;
    }
  }

  private async askService(text: string) {
    if (this.now() < this.serviceRestsUntil) return null;
    try {
      return await this.deps.moderation.score(text);
    } catch (error) {
      const about = error instanceof ModerationError ? error.about : "service";
      if (about === "post") return null;
      this.serviceRestsUntil = this.now() + (about === "account" ? REFUSED_REST_MS : REST_MS);
      this.warn("Content harm: OpenAI's moderation tool did not answer; suspect posts go unasked for a while", error);
      return null;
    }
  }

  private warn(message: string, error: unknown): void {
    (this.deps.logger ?? sidecarLogger).warn(message, { error: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
