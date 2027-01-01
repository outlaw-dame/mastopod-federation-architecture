/**
 * SpamEvaluator
 *
 * Unified spam evaluation orchestrator for both ActivityPub and ATProto paths.
 *
 * For ActivityPub activities (evaluateAp):
 *   1. Actor reputation  — new accounts, link density, hashtag flood, etc.
 *   2. Content fingerprint — copy-paste spam across distinct actors.
 *   3. Keyword filter — administrator-configured keyword/phrase rules.
 *   4. Domain reputation — blocked domains in content URLs.
 *
 * For ATProto posts (evaluateAt):
 *   1. Content fingerprint — same hash algorithm, synthetic activity wrapper.
 *   2. Keyword filter — same rules applied to plain-text post body.
 *   3. Domain reputation — URLs extracted from ATProto facets.
 *   (Actor reputation is skipped — actor metadata requires expensive external fetches.)
 *
 * Returns the first blocking decision (filter or reject) and stops.
 * Returns null when all checks pass or all checks are disabled.
 *
 * Callers are responsible for building the envelope (buildEnvelopeFromAT) before
 * calling evaluateAt. For evaluateAp, the envelope is built internally from the
 * original activity and actorDocument to avoid double-parsing.
 */

import type { MRFAdminStore } from "../admin/mrf/store.js";
import type { ContentFingerprintStore } from "../delivery/ContentFingerprintGuard.js";
import type { DomainReputationStore } from "../delivery/DomainReputationStore.js";
import type { MRFActivityEnvelope } from "./MRFActivityEnvelope.js";
import { buildEnvelopeFromAP } from "./MRFActivityEnvelope.js";
import { evaluateActorReputation } from "./ActorReputationPolicy.js";
import { evaluateContentFingerprint } from "./ContentFingerprintPolicy.js";
import { evaluateKeywordFilter } from "./KeywordFilterPolicy.js";
import { evaluateDomainReputation } from "./DomainReputationPolicy.js";
import type { ContentTermScreen } from "../content-terms/ContentTermScreen.js";

// ---------------------------------------------------------------------------
// Public result type
// ---------------------------------------------------------------------------

interface ApInput {
  activityId: string;
  actorUri: string;
  actorDocument: Record<string, unknown> | null;
  activity: Record<string, unknown>;
  originHost?: string;
  visibility?: "public" | "unlisted" | "followers" | "direct" | "unknown";
  requestId?: string;
  now?: () => string;
}

export interface SpamDecision {
  moduleId: string;
  traceId: string;
  appliedAction: "accept" | "label" | "filter" | "reject";
  reason?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isBlocking(action: string): boolean {
  return action === "filter" || action === "reject";
}

function toSpamDecision(d: {
  moduleId: string;
  traceId: string;
  appliedAction: "accept" | "label" | "filter" | "reject";
  reason?: string;
}): SpamDecision {
  return { moduleId: d.moduleId, traceId: d.traceId, appliedAction: d.appliedAction, reason: d.reason };
}

// Build a minimal synthetic activity so evaluateContentFingerprint can extract
// the content body via extractActivityContent (checks object.content / object.text).
function buildSyntheticActivityForCfp(
  text: string | null,
): Record<string, unknown> {
  if (!text) return {};
  return { object: { content: text } };
}

// ---------------------------------------------------------------------------
// SpamEvaluator
// ---------------------------------------------------------------------------

export class SpamEvaluator {
  constructor(
    private readonly getMrfAdminStore: () => MRFAdminStore | null,
    private readonly contentFingerprintStore: ContentFingerprintStore | null,
    private readonly domainReputationStore: DomainReputationStore | null,
    private readonly contentTerms: ContentTermScreen | null = null,
  ) {}

  /**
   * Evaluate an ActivityPub inbound activity.
   * Calls all four evaluators in priority order and returns the first blocking
   * decision, or null if clean. The AP envelope is built once and shared between
   * the keyword-filter (text) and domain-reputation (domains) steps.
   */
  async evaluateAp(opts: ApInput): Promise<SpamDecision | null> {
    const refusal = await this.refusalOfAp(opts);
    // Only what every rule lets in goes on to the check that counts harmful posts.
    if (!refusal) this.contentTerms?.admittedActivityPub(opts.activity, { id: opts.actorUri, actor: opts.actorDocument });
    return refusal;
  }

  private async refusalOfAp(opts: ApInput): Promise<SpamDecision | null> {
    const {
      activityId,
      actorUri,
      actorDocument,
      activity,
      originHost,
      visibility,
      requestId,
      now,
    } = opts;

    // 0. Content terms (words and hashtags that keep a post out). Runs without the MRF store.
    const termDecision = await this.contentTerms?.screenActivityPub(activity, activityId) ?? null;
    if (termDecision && isBlocking(termDecision.appliedAction)) return termDecision;

    let mrfStore: ReturnType<typeof this.getMrfAdminStore>;
    try {
      mrfStore = this.getMrfAdminStore();
    } catch {
      // Fail-open: store unavailable must not block content.
      return null;
    }
    const sharedOpts = { requestId, now };
    const inputMeta = { originHost, visibility };

    // 1. Actor reputation
    const arDecision = await evaluateActorReputation(
      mrfStore,
      { activityId, actorUri, actorDocument, activity, ...inputMeta },
      sharedOpts,
    );
    if (arDecision && isBlocking(arDecision.appliedAction)) {
      return toSpamDecision(arDecision);
    }

    // 2. Content fingerprint
    if (this.contentFingerprintStore) {
      const cfpDecision = await evaluateContentFingerprint(
        mrfStore,
        this.contentFingerprintStore,
        { activityId, actorUri, activity, ...inputMeta },
        sharedOpts,
      );
      if (cfpDecision && isBlocking(cfpDecision.appliedAction)) {
        return toSpamDecision(cfpDecision);
      }
    }

    // Build the envelope once — shared by keyword-filter (text) and domain-reputation (domains).
    const envelope = buildEnvelopeFromAP({ activityId, actorUri, actorDocument, activity, visibility, requestId });

    // 3. Keyword filter
    const kwDecision = await evaluateKeywordFilter(
      mrfStore,
      { activityId, actorUri, protocol: "ap", text: envelope.content.text, hashtags: envelope.content.hashtags, ...inputMeta },
      sharedOpts,
    );
    if (kwDecision && isBlocking(kwDecision.appliedAction)) {
      return toSpamDecision(kwDecision);
    }

    // 4. Domain reputation
    if (this.domainReputationStore) {
      const domDecision = await evaluateDomainReputation(
        mrfStore,
        this.domainReputationStore,
        {
          activityId,
          actorUri,
          domains: envelope.content.domains,
          ...inputMeta,
        },
        sharedOpts,
      );
      if (domDecision && isBlocking(domDecision.appliedAction)) {
        return toSpamDecision(domDecision);
      }
    }

    return null;
  }

  /** Content terms alone, for ATProto post edits (the other checks run on creates only). */
  async screenAtContentTerms(envelope: MRFActivityEnvelope, record?: Record<string, unknown>): Promise<SpamDecision | null> {
    const decision = await this.contentTerms?.screenAtproto(
      record ?? null, envelope.content.text, envelope.content.hashtags, envelope.activityId,
    ) ?? null;
    if (decision && isBlocking(decision.appliedAction)) return decision;
    this.admitAt(envelope, record);
    return null;
  }

  private admitAt(envelope: MRFActivityEnvelope, record?: Record<string, unknown>): void {
    this.contentTerms?.admittedAtproto(record ?? null, envelope.content.text, envelope.content.hashtags, envelope.actorId);
  }

  /**
   * Evaluate an ATProto post from a pre-built envelope (see buildEnvelopeFromAT).
   * Actor reputation is skipped because AT actor metadata requires external fetches.
   */
  async evaluateAt(
    envelope: MRFActivityEnvelope,
    opts?: { now?: () => string; record?: Record<string, unknown> },
  ): Promise<SpamDecision | null> {
    const refusal = await this.refusalOfAt(envelope, opts);
    if (!refusal) this.admitAt(envelope, opts?.record);
    return refusal;
  }

  private async refusalOfAt(
    envelope: MRFActivityEnvelope,
    opts?: { now?: () => string; record?: Record<string, unknown> },
  ): Promise<SpamDecision | null> {
    // 0. Content terms, on the post's text, alt text, link card and tags.
    const termDecision = await this.contentTerms?.screenAtproto(
      opts?.record ?? null, envelope.content.text, envelope.content.hashtags, envelope.activityId,
    ) ?? null;
    if (termDecision && isBlocking(termDecision.appliedAction)) return termDecision;

    let mrfStore: ReturnType<typeof this.getMrfAdminStore>;
    try {
      mrfStore = this.getMrfAdminStore();
    } catch {
      return null;
    }
    const sharedOpts = { requestId: envelope.requestId, now: opts?.now };
    const inputMeta = {
      originHost: envelope.originHost ?? undefined,
      visibility: envelope.visibility === "unknown" ? undefined : envelope.visibility,
    } as const;

    // 1. Content fingerprint — wrap plain text as synthetic AP object
    if (this.contentFingerprintStore) {
      const syntheticActivity = buildSyntheticActivityForCfp(envelope.content.text);
      const cfpDecision = await evaluateContentFingerprint(
        mrfStore,
        this.contentFingerprintStore,
        {
          activityId: envelope.activityId,
          actorUri: envelope.actorId,
          activity: syntheticActivity,
          ...inputMeta,
        },
        sharedOpts,
      );
      if (cfpDecision && isBlocking(cfpDecision.appliedAction)) {
        return toSpamDecision(cfpDecision);
      }
    }

    // 2. Keyword filter
    const kwDecision = await evaluateKeywordFilter(
      mrfStore,
      {
        activityId: envelope.activityId,
        actorUri: envelope.actorId,
        protocol: "at",
        text: envelope.content.text,
        hashtags: envelope.content.hashtags,
        ...inputMeta,
      },
      sharedOpts,
    );
    if (kwDecision && isBlocking(kwDecision.appliedAction)) {
      return toSpamDecision(kwDecision);
    }

    // 3. Domain reputation
    if (this.domainReputationStore) {
      const domDecision = await evaluateDomainReputation(
        mrfStore,
        this.domainReputationStore,
        {
          activityId: envelope.activityId,
          actorUri: envelope.actorId,
          domains: envelope.content.domains,
          ...inputMeta,
        },
        sharedOpts,
      );
      if (domDecision && isBlocking(domDecision.appliedAction)) {
        return toSpamDecision(domDecision);
      }
    }

    return null;
  }
}
