/**
 * Runs the content-term filter on inbound posts (ActivityPub and ATProto) and on our own users' posts
 * before they federate, and keeps a count of what each term caught (or would catch), per source
 * (ap, at, local) and field. Counts only: no post text, author or link is stored.
 *
 * A word with an everyday sense too (CONTENT_TERMS_BY_USE) keeps a post out only when the post is sexual: the
 * author marked it so, or the sense model says so. When the model can't answer, the post goes through and is
 * counted as unjudged.
 *
 * Public posts are also counted by kind of harm, when an OpenAI key is set (HarmCheck.ts). That check takes a post
 * only once it is let in by every rule, not by the words alone: see `admittedActivityPub` and `admittedAtproto`.
 *
 * Counts go to Redis every minute and are logged every hour, so a report-only run can be judged
 * on real numbers before enforcement is switched on.
 */
import type { Redis } from "ioredis";
import { logger } from "../utils/logger.js";
import { metrics } from "../metrics/index.js";
import {
  ContentTermFilter,
  activityPubTermFields,
  atprotoTermFields,
  selfLabelledAdult,
  selfLabels,
  resolveContentTermConfig,
  type ContentTermInput,
  type ContentTermMatch,
  type ContentTermTier,
} from "./ContentTermFilter.js";
import { hasPublicSearchOptOut, isPublicPost } from "../utils/searchConsent.js";
import type { AuthorChoice } from "./AuthorChoice.js";
import { HarmCheck } from "./HarmCheck.js";
import { OpenAiModeration } from "./OpenAiModeration.js";
import { RedisCounts } from "./RedisCounts.js";
import { contextOf, TermSense } from "./TermSense.js";

export const CONTENT_TERM_HITS_KEY = "content-terms:v1:hits";
/** How many words of each kind this server last had, so that a list that is suddenly empty is noticed. */
export const CONTENT_TERM_SIZES_KEY = "content-terms:v1:sizes";
const FLUSH_MS = 60_000;
const REPORT_MS = 60 * 60_000;

/** other-use: a by-use term in a post that isn't sexual. unjudged: the model couldn't be asked. */
const OUTCOMES = ["rejected", "would-reject", "other-use", "unjudged"] as const;
export type ContentTermOutcome = (typeof OUTCOMES)[number];
/** read: a post this server fetched by its address (an opened link, a boost, a thread, an old post). */
type Source = "ap" | "at" | "local" | "read";

const TIER_NAMES: Record<ContentTermTier, string> = {
  always: "words always kept out", "by-use": "words kept out by their use", general: "counted words",
};

export interface ContentTermDecision {
  moduleId: "content-terms";
  traceId: string;
  appliedAction: "accept" | "reject";
  reason: string;
}

export interface ContentTermHit {
  term: string;
  label: string;
  tier: string;
  protocol: string;
  field: string;
  outcome: ContentTermOutcome;
  count: number;
}

/**
 * The public post an activity brings, when the one who sent it wrote it: null for a boost or a like of someone else's.
 * Without an author when the post itself asks to be left out (#NoAI, noindex).
 */
function publicPostBy(activity: Record<string, unknown>, sender: string): { author: string | null } | null {
  if ((activity["type"] !== "Create" && activity["type"] !== "Update") || !isPublicPost(activity)) return null;
  const post = activity["object"];
  const stated = (post as Record<string, unknown> | undefined)?.["attributedTo"];
  const authors = (Array.isArray(stated) ? stated : stated == null ? [] : [stated])
    .map((author) => (author && typeof author === "object" ? (author as Record<string, unknown>)["id"] : author));
  if (!authors.every((author) => author === sender)) return null;
  return { author: hasPublicSearchOptOut(post, { ignoreIndexable: true }) ? null : sender };
}

/** The author of a post in a public repo, null when they show it only to people who are signed in. */
const shownTo = (record: Record<string, unknown> | null, did: string | null) => (selfLabels(record).includes("!no-unauthenticated") ? null : did);

export class ContentTermScreen {
  private readonly counts: RedisCounts;
  private flushTimer: NodeJS.Timeout | null = null;
  private reportTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly filter: ContentTermFilter,
    private readonly redis: Pick<Redis, "hincrby" | "hgetall" | "hset"> | null = null,
    private readonly sense: (Pick<TermSense, "isSexual"> & Partial<Pick<TermSense, "problem">>) | null = null,
    private readonly harm: HarmCheck | null = null,
    private readonly emptyMeant = process.env["CONTENT_TERMS_ALLOW_EMPTY"] === "true",
  ) {
    this.counts = new RedisCounts(redis, CONTENT_TERM_HITS_KEY);
  }

  /** `choice`: reads what authors allow, without which nothing is ever sent to an outside service. */
  static fromEnv(redis: Redis | null, env: NodeJS.ProcessEnv = process.env, choice: AuthorChoice | null = null): ContentTermScreen {
    const filter = new ContentTermFilter(resolveContentTermConfig(env));
    const byUse = filter.config.byUseMode !== "off" && filter.terms.some((term) => term.tier === "by-use");
    const key = env["OPENAI_API_KEY"]?.trim();
    const off = (env["CONTENT_HARM_MODE"] ?? "").trim().toLowerCase() === "off";
    const harm = key && choice && !off ? new HarmCheck({ moderation: new OpenAiModeration(key), choice, redis }) : null;
    return new ContentTermScreen(filter, redis, byUse ? new TermSense({ logger }) : null, harm);
  }

  start(): void {
    const terms = this.filter.config.mode !== "off" && this.filter.terms.length > 0;
    if (terms) {
      logger.info("Content term filter active", {
        mode: this.filter.config.mode,
        terms: this.filter.terms.length,
        alwaysRejectTerms: this.filter.terms.filter((term) => term.tier === "always").length,
        byUseTerms: this.filter.terms.filter((term) => term.tier === "by-use").length,
        byUseMode: this.filter.config.byUseMode,
      });
    } else {
      logger.info("Content term filter off", { reason: this.filter.config.mode === "off" ? "CONTENT_TERMS_MODE=off" : "no terms set" });
    }
    logger.info(this.harm
      ? "Content harm check active: public posts are counted by kind, the words of suspect ones read by OpenAI's moderation tool"
      : "Content harm check off");
    if (!this.redis || (!terms && !this.harm)) return;
    this.flushTimer = setInterval(() => void this.flush(), FLUSH_MS);
    this.reportTimer = setInterval(() => void this.logReport(), REPORT_MS);
    this.flushTimer.unref?.();
    this.reportTimer.unref?.();
  }

  /** How many words keep a post out on their own, how many by their use, and how many are only counted. */
  inForce(): { enforced: number; byUse: number; counted: number } {
    const { filter } = this;
    const of = (tier: ContentTermTier) => filter.config.mode === "off" ? 0 : filter.terms.filter((term) => term.tier === tier).length;
    const general = of("general");
    const enforced = filter.config.mode === "enforce";
    return {
      enforced: of("always") + (enforced ? general : 0),
      byUse: filter.config.byUseMode === "enforce" ? of("by-use") : 0,
      counted: enforced ? 0 : general,
    };
  }

  /**
   * What stands in the way of the listed words, in words. An operator without a list has no problem; one whose list
   * was there before and is gone does, until they set it again or say that it is meant: CONTENT_TERMS_ALLOW_EMPTY=true,
   * or CONTENT_TERMS_MODE=off for no words at all.
   */
  async problems(): Promise<string[]> {
    if (this.filter.config.mode === "off") return [];
    const found = new Set<string>();
    const now: Record<ContentTermTier, number> = { always: 0, "by-use": 0, general: 0 };
    for (const { tier } of this.filter.terms) now[tier] += 1;
    const tiers = Object.keys(now) as ContentTermTier[];
    if (this.redis) {
      const before = await this.redis.hgetall(CONTENT_TERM_SIZES_KEY);
      const had = (tier: ContentTermTier) => Number(before[tier]) || 0;
      // Words moved from one kind to another leave the total as it was.
      const fewer = this.filter.terms.length < tiers.reduce((sum, tier) => sum + had(tier), 0);
      for (const tier of tiers) {
        if (!this.emptyMeant && fewer && now[tier] === 0 && had(tier) > 0) found.add(`the list of ${TIER_NAMES[tier]} is empty and held ${had(tier)} before`);
      }
      if (found.size === 0) await this.redis.hset(CONTENT_TERM_SIZES_KEY, ...tiers.flatMap((tier) => [tier, String(now[tier])]));
    }
    // One listed word is looked up the way a post is read, plain and disguised.
    const sample = this.filter.terms.find((term) => this.filter.isEnforced(term.tier));
    if (sample) {
      for (const text of [sample.key, `${sample.key.slice(0, 1)}\u200b${sample.key.slice(1)}`]) {
        if (!this.filter.match({ texts: [text] })?.enforced) found.add("a listed word is not kept out");
      }
    }
    if (this.filter.config.byUseMode === "enforce" && now["by-use"] > 0) {
      const wrong = this.sense ? await this.sense.problem?.() : "there is none";
      if (wrong) found.add(`the model that reads posts with one of ${now["by-use"]} words doesn't answer, so those posts come in unread (${wrong})`);
    }
    return [...found];
  }

  /** Stops the timers and writes what hasn't been written yet (a restart loses no counts). */
  async stop(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.flushTimer = null;
    this.reportTimer = null;
    await this.harm?.stop();
    await this.flush();
  }

  screenActivityPub(activity: Record<string, unknown>, activityId: string): Promise<ContentTermDecision | null> {
    return this.screen(activityPubTermFields(activity), "ap", activityId, false);
  }

  /** An activity that every rule has let in. `sender`: the verified one, with their profile where it could be read. */
  admittedActivityPub(activity: Record<string, unknown>, sender: { id: string; actor: Record<string, unknown> | null }): void {
    const post = this.harm && publicPostBy(activity, sender.id);
    if (post) this.harm?.note({ ...activityPubTermFields(activity), ...post, actor: sender.actor, source: "ap" });
  }

  /**
   * A record by one of our own users through an ATProto client, before it is committed: a post, or a record of a space,
   * which only its members see. A post is given to `committedAtproto` once it is public.
   */
  screenLocalAtproto(record: Record<string, unknown>, text: string | null, hashtags: readonly string[], activityId: string):
    Promise<ContentTermDecision | null> {
    return this.screen(atprotoTermFields(record, text, hashtags), "local", activityId, selfLabelledAdult(record));
  }

  /** A post by one of our own users that is in their public repo now. */
  committedAtproto(record: Record<string, unknown>, text: string | null, hashtags: readonly string[], did: string): void {
    const author = shownTo(record, did);
    if (author) this.harm?.note({ ...atprotoTermFields(record, text, hashtags), author, source: "local" });
  }

  /** A post by one of our own users, before it federates (to ActivityPub servers and to ATProto). */
  async screenLocal(activity: Record<string, unknown>, activityId: string, actorUri: string | null = null): Promise<ContentTermDecision | null> {
    const fields = activityPubTermFields(activity);
    const decision = await this.screen(fields, "local", activityId, false);
    const post = this.harm && actorUri && decision?.appliedAction !== "reject" ? publicPostBy(activity, actorUri) : null;
    if (post) this.harm?.note({ ...fields, ...post, source: "local" });
    return decision;
  }

  /** Whether a fediverse post read by its address is kept out. */
  async refusesRead(post: Record<string, unknown>): Promise<boolean> {
    const id = typeof post["id"] === "string" ? post["id"] : "";
    return (await this.screen(activityPubTermFields(post), "read", id, false))?.appliedAction === "reject";
  }

  /** A post from someone's public ATProto repo. */
  screenAtproto(record: Record<string, unknown> | null, text: string | null, hashtags: readonly string[], activityId: string):
    Promise<ContentTermDecision | null> {
    return this.screen(atprotoTermFields(record ?? {}, text, hashtags), "at", activityId, selfLabelledAdult(record));
  }

  /** A post from someone's public ATProto repo that every rule has let in. */
  admittedAtproto(record: Record<string, unknown> | null, text: string | null, hashtags: readonly string[], did: string | null): void {
    const author = shownTo(record, did);
    if (author) this.harm?.note({ ...atprotoTermFields(record ?? {}, text, hashtags), author, source: "at" });
  }

  private async screen(fields: ContentTermInput, source: Source, activityId: string, adult: boolean): Promise<ContentTermDecision | null> {
    const match = this.filter.match(fields);
    if (match?.enforced) return this.decide(match, "rejected", source, activityId);
    const byUse = this.filter.matchByUse(fields);
    const judged = byUse ? this.decide(byUse, await this.judge(byUse, fields, adult), source, activityId) : null;
    if (judged?.appliedAction === "reject" || !match) return judged;
    return this.decide(match, "would-reject", source, activityId);
  }

  private async judge(match: ContentTermMatch, fields: ContentTermInput, adult: boolean): Promise<ContentTermOutcome> {
    const { byUseMode } = this.filter.config;
    if (byUseMode === "off") return "unjudged";
    const sexual = adult || await this.sense?.isSexual(contextOf(fields, match.term));
    if (typeof sexual !== "boolean") return "unjudged";
    if (!sexual) return "other-use";
    return byUseMode === "report" ? "would-reject" : "rejected";
  }

  private decide(match: ContentTermMatch, outcome: ContentTermOutcome, protocol: Source, activityId: string): ContentTermDecision {
    this.counts.add(`${match.term.key}|${match.term.tier}|${protocol}|${match.field}|${outcome}`);
    metrics.contentTermDecisions.inc({ tier: match.term.tier, protocol, outcome });
    return {
      moduleId: "content-terms",
      traceId: activityId,
      appliedAction: outcome === "rejected" ? "reject" : "accept",
      reason: `Content term "${match.term.label}" matched in ${match.field}${match.term.tier === "by-use" ? ` (${outcome})` : ""}`,
    };
  }

  async flush(): Promise<void> {
    await this.counts.flush();
    await this.harm?.flush();
  }

  /** What the harm check counted, per source; null when it is off. */
  async harmReport(): Promise<Awaited<ReturnType<HarmCheck["report"]>> | null> {
    return await this.harm?.report() ?? null;
  }

  /** Every count since the filter first ran (in Redis), plus what this process hasn't written yet. */
  async report(): Promise<{ mode: string; terms: number; hits: ContentTermHit[] }> {
    const labels = new Map(this.filter.terms.map((term) => [term.key, term.label]));
    const hits: ContentTermHit[] = [];
    for (const [field, count] of await this.counts.totals()) {
      const [term = "", tier = "", protocol = "", where = "", outcome = "would-reject"] = field.split("|");
      hits.push({
        term, label: labels.get(term) ?? term, tier, protocol, field: where,
        outcome: OUTCOMES.find((name) => name === outcome) ?? "would-reject", count,
      });
    }
    hits.sort((left, right) => right.count - left.count || left.term.localeCompare(right.term));
    return { mode: this.filter.config.mode, terms: this.filter.terms.length, hits };
  }

  /** One log line with the counts per term (both protocols, every field), so they can be read from the logs. */
  async logReport(): Promise<void> {
    await this.flush();
    const { mode, hits } = await this.report();
    const perTerm: Record<string, number> = {};
    /** Per by-use term: posts kept out (or that would be), let through as another use, and not judged. */
    const byUse: Record<string, { sexual: number; other: number; unjudged: number }> = {};
    for (const hit of hits) {
      perTerm[hit.term] = (perTerm[hit.term] ?? 0) + hit.count;
      if (hit.tier !== "by-use") continue;
      const counts = (byUse[hit.term] ??= { sexual: 0, other: 0, unjudged: 0 });
      counts[hit.outcome === "other-use" ? "other" : hit.outcome === "unjudged" ? "unjudged" : "sexual"] += hit.count;
    }
    logger.info("Content term filter report", {
      mode,
      total: hits.reduce((sum, hit) => sum + hit.count, 0),
      rejected: hits.filter((hit) => hit.outcome === "rejected").reduce((sum, hit) => sum + hit.count, 0),
      perTerm: JSON.stringify(perTerm),
      byUse: JSON.stringify(byUse),
    });
    const harm = await this.harmReport();
    if (harm) logger.info("Content harm report", { bySource: JSON.stringify(harm) });
  }
}
