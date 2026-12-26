/**
 * Runs the content-term filter on inbound posts (ActivityPub and ATProto) and on our own users' posts
 * before they federate, and keeps a count of what each term caught (or would catch), per source
 * (ap, at, local) and field. Counts only: no post text, author or link is stored.
 *
 * A word with an everyday sense too (CONTENT_TERMS_BY_USE) keeps a post out only when the post is sexual: the
 * author marked it so, or the sense model says so. When the model can't answer, the post goes through and is
 * counted as unjudged.
 *
 * Counts go to one Redis hash every minute and are logged every hour, so a report-only run can be judged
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
  resolveContentTermConfig,
  type ContentTermInput,
  type ContentTermMatch,
} from "./ContentTermFilter.js";
import { contextOf, TermSense } from "./TermSense.js";

export const CONTENT_TERM_HITS_KEY = "content-terms:v1:hits";
const FLUSH_MS = 60_000;
const REPORT_MS = 60 * 60_000;

/** other-use: a by-use term in a post that isn't sexual. unjudged: the model couldn't be asked. */
const OUTCOMES = ["rejected", "would-reject", "other-use", "unjudged"] as const;
export type ContentTermOutcome = (typeof OUTCOMES)[number];
type Source = "ap" | "at" | "local";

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

export class ContentTermScreen {
  private readonly pending = new Map<string, number>();
  private flushTimer: NodeJS.Timeout | null = null;
  private reportTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly filter: ContentTermFilter,
    private readonly redis: Pick<Redis, "hincrby" | "hgetall"> | null = null,
    private readonly sense: Pick<TermSense, "isSexual"> | null = null,
  ) {}

  static fromEnv(redis: Redis | null, env: NodeJS.ProcessEnv = process.env): ContentTermScreen {
    const filter = new ContentTermFilter(resolveContentTermConfig(env));
    const byUse = filter.config.byUseMode !== "off" && filter.terms.some((term) => term.tier === "by-use");
    return new ContentTermScreen(filter, redis, byUse ? new TermSense({ logger }) : null);
  }

  start(): void {
    if (this.filter.config.mode === "off" || this.filter.terms.length === 0) {
      logger.info("Content term filter off", { reason: this.filter.config.mode === "off" ? "CONTENT_TERMS_MODE=off" : "no terms set" });
      return;
    }
    logger.info("Content term filter active", {
      mode: this.filter.config.mode,
      terms: this.filter.terms.length,
      alwaysRejectTerms: this.filter.terms.filter((term) => term.tier === "always").length,
      byUseTerms: this.filter.terms.filter((term) => term.tier === "by-use").length,
      byUseMode: this.filter.config.byUseMode,
    });
    if (!this.redis) return;
    this.flushTimer = setInterval(() => void this.flush(), FLUSH_MS);
    this.reportTimer = setInterval(() => void this.logReport(), REPORT_MS);
    this.flushTimer.unref?.();
    this.reportTimer.unref?.();
  }

  /** Stops the timers and writes what hasn't been written yet (a restart loses no counts). */
  async stop(): Promise<void> {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.reportTimer) clearInterval(this.reportTimer);
    this.flushTimer = null;
    this.reportTimer = null;
    await this.flush();
  }

  screenActivityPub(activity: Record<string, unknown>, activityId: string): Promise<ContentTermDecision | null> {
    return this.screen(activityPubTermFields(activity), "ap", activityId);
  }

  /** A post by one of our own users through an ATProto client, before it is committed to their repo. */
  screenLocalAtproto(record: Record<string, unknown>, text: string | null, hashtags: readonly string[], activityId: string):
    Promise<ContentTermDecision | null> {
    return this.screen(atprotoTermFields(record, text, hashtags), "local", activityId, selfLabelledAdult(record));
  }

  /** A post by one of our own users, before it federates (to ActivityPub servers and to ATProto). */
  screenLocal(activity: Record<string, unknown>, activityId: string): Promise<ContentTermDecision | null> {
    return this.screen(activityPubTermFields(activity), "local", activityId);
  }

  screenAtproto(record: Record<string, unknown> | null, text: string | null, hashtags: readonly string[], activityId: string):
    Promise<ContentTermDecision | null> {
    return this.screen(atprotoTermFields(record ?? {}, text, hashtags), "at", activityId, selfLabelledAdult(record));
  }

  private async screen(fields: ContentTermInput, source: Source, activityId: string, adult = false): Promise<ContentTermDecision | null> {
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
    const key = `${match.term.key}|${match.term.tier}|${protocol}|${match.field}|${outcome}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    metrics.contentTermDecisions.inc({ tier: match.term.tier, protocol, outcome });
    return {
      moduleId: "content-terms",
      traceId: activityId,
      appliedAction: outcome === "rejected" ? "reject" : "accept",
      reason: `Content term "${match.term.label}" matched in ${match.field}${match.term.tier === "by-use" ? ` (${outcome})` : ""}`,
    };
  }

  async flush(): Promise<void> {
    if (!this.redis || this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    for (const [field, count] of batch) {
      try {
        await this.redis.hincrby(CONTENT_TERM_HITS_KEY, field, count);
      } catch {
        // Kept for the next flush, so a Redis outage doesn't lose counts.
        this.pending.set(field, (this.pending.get(field) ?? 0) + count);
      }
    }
  }

  /** Every count since the filter first ran (in Redis), plus what this process hasn't written yet. */
  async report(): Promise<{ mode: string; terms: number; hits: ContentTermHit[] }> {
    const totals = new Map<string, number>();
    const stored = this.redis ? await this.redis.hgetall(CONTENT_TERM_HITS_KEY).catch(() => ({})) : {};
    for (const [field, value] of Object.entries(stored ?? {})) totals.set(field, Number(value) || 0);
    for (const [field, count] of this.pending) totals.set(field, (totals.get(field) ?? 0) + count);
    const labels = new Map(this.filter.terms.map((term) => [term.key, term.label]));
    const hits: ContentTermHit[] = [];
    for (const [field, count] of totals) {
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
  }
}
