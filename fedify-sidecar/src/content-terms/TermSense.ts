import { createHash } from "node:crypto";
import { type ModelProcess, sharedModelProcess } from "../discovery/ModelProcess.js";
import type { ContentTerm } from "./ContentTermFilter.js";
import { foldText, MAX_TEXT, positionOf } from "./ContentTermFilter.js";

/** Characters of a post the model reads: all of an ordinary post, the part around the word of a long one. */
const MAX_CONTEXT = 1000;

/** What the model reads of a post: its words around the term, without links and names, and its hashtags. */
export function contextOf(fields: { texts: ReadonlyArray<string | null | undefined>; hashtags?: readonly string[] }, term: Pick<ContentTerm, "pattern">): string {
  // Each text once: a post often brings the same one twice (ActivityPub's content and contentMap, an ATProto record and its envelope).
  const text = [...new Set(fields.texts)].filter((part): part is string => typeof part === "string" && part.length > 0).join("\n").slice(0, MAX_TEXT)
    .replace(/https?:\/\/\S+/giu, " ").replace(/(?<![\p{L}\p{N}])[@＠][\p{L}\p{N}_.-]+(?:@[\p{L}\p{N}.-]+)?/gu, " ").replace(/\s+/gu, " ").trim();
  let words = text;
  if (text.length > MAX_CONTEXT) {
    const at = Math.max(0, positionOf(text, term.pattern));
    const start = Math.max(0, Math.min(at - MAX_CONTEXT / 2, text.length - MAX_CONTEXT));
    words = text.slice(start, start + MAX_CONTEXT).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
  }
  // Hashtags the text doesn't show already (ActivityPub and ATProto both allow them outside it).
  const shown = foldText(text);
  const tags = (fields.hashtags ?? []).map((tag) => tag.replace(/^#+/u, "")).filter((tag) => tag && tag.length <= 100 && !shown.includes(`#${foldText(tag)}`)).slice(0, 30);
  return [words, ...new Set(tags.map((tag) => `#${tag}`))].join(" ").trim();
}

/** The start of the model included. A post waits no longer than this and then goes through. */
const ANSWER_MS = 20 * 1000;
/** How long the model is left alone after a failure, so posts don't each wait for one that can't answer. */
const REST_MS = 2 * 60 * 1000;
/** What the model is asked to see whether it answers: a word with two senses in an everyday sentence. */
const SAMPLE = "She graduated magna cum laude";
/** More posts than this waiting means something is wrong; the rest goes through unjudged. */
const MAX_WAITING = 100;
/** The same post often comes more than once (relays, both networks, edits). */
const KEPT_ANSWERS = 2000;

type Logger = { info?(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };

/**
 * Whether a post that holds a word with several senses is sexual: EmbeddingGemma 2 with a classifier taught for this
 * (topic-model/sense-classifier.json, README.md there). The word itself doesn't decide; the whole post does.
 */
export class TermSense {
  private readonly answers = new Map<string, boolean>();
  private readonly asked = new Map<string, Promise<boolean | null>>();
  private restUntil = 0;
  /** Whether the model answered the last time it was asked; null before the first time. */
  private answered: boolean | null = null;
  private probing: Promise<string | null> | null = null;

  constructor(private readonly deps: { process?: Pick<ModelProcess, "ask">; answerMs?: number; now?: () => number; logger?: Logger } = {}) {}

  /** True or false; null when the model can't be asked. Never throws. */
  async isSexual(text: string): Promise<boolean | null> {
    const key = createHash("sha256").update(text).digest("base64");
    const known = this.answers.get(key);
    if (known !== undefined) return known;
    const waiting = this.asked.get(key);
    if (waiting) return waiting;
    if (this.asked.size >= MAX_WAITING || this.now() < this.restUntil) return null;
    const answer = this.ask(text, key).finally(() => this.asked.delete(key));
    this.asked.set(key, answer);
    return answer;
  }

  /**
   * Why the model can't be asked, or null when it can. It is tried here only when nothing was asked yet or the last
   * answer failed to come, so a model that works isn't kept in memory by being looked after.
   */
  problem(): Promise<string | null> {
    if (this.answered) return Promise.resolve(null);
    return this.probing ??= this.read(SAMPLE).then(() => null, (error: unknown) => error instanceof Error ? error.message : String(error))
      .finally(() => { this.probing = null; });
  }

  /** The model's answer; throws when there is none. */
  private async read(text: string): Promise<boolean> {
    try {
      const { answers } = await (this.deps.process ?? sharedModelProcess()).ask({ texts: [text], about: "sense" }, this.deps.answerMs ?? ANSWER_MS);
      const sexual = Array.isArray(answers) ? (answers[0] as { sexual?: unknown } | null)?.sexual : null;
      if (typeof sexual !== "boolean") throw new Error("the model answered something else");
      this.answered = true;
      this.restUntil = 0;
      return sexual;
    } catch (error) {
      this.answered = false;
      throw error;
    }
  }

  private async ask(text: string, key: string): Promise<boolean | null> {
    try {
      const sexual = await this.read(text);
      if (this.answers.size >= KEPT_ANSWERS) this.answers.delete(this.answers.keys().next().value!);
      this.answers.set(key, sexual);
      return sexual;
    } catch (error) {
      if (this.now() >= this.restUntil) {
        this.deps.logger?.warn("Content terms: the sense model did not answer; matching posts go through", { error: error instanceof Error ? error.message : String(error) });
      }
      this.restUntil = this.now() + REST_MS;
      return null;
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }
}
