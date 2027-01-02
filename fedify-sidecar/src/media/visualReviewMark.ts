import { randomUUID } from "node:crypto";
import type { MediaPolicyDecision } from "./MediaSignalPolicy.js";

/**
 * What the local visual review found, as a mark: pictures and videos that look like nudity or gore are marked
 * sensitive, and nothing more. They are never blocked for it, because the review can be wrong: a tap shows them, and
 * each reader's sensitive-media setting decides. It holds whatever the media-policy module's mode is, which decides
 * over the trusted safety services. MEDIA_VISUAL_REVIEW_MARKS_SENSITIVE=false turns it off.
 */
export type SensitiveKind = "nudity" | "graphic";

const SOURCE = "local-visual-review-v1";
/** The score from which the media pipeline names it (localVisualReview.ts). */
const MIN_SCORE = 0.8;

const marksOn = (env: NodeJS.ProcessEnv): boolean =>
  !/^(false|0|off|no)$/i.test((env["MEDIA_VISUAL_REVIEW_MARKS_SENSITIVE"] ?? "").trim());

/** The kind these scores ({nsfw, nsfl}) are marked as: gore before nudity, as it is the harder one to have seen. */
export function sensitiveKindOf(scores: unknown, env: NodeJS.ProcessEnv = process.env): SensitiveKind | undefined {
  if (!scores || typeof scores !== "object" || !marksOn(env)) return undefined;
  const { nsfw, nsfl } = scores as { nsfw?: unknown; nsfl?: unknown };
  const high = (score: unknown) => typeof score === "number" && score >= MIN_SCORE && score <= 1;
  return high(nsfl) ? "graphic" : high(nsfw) ? "nudity" : undefined;
}

/** The decision on one of our own users' files, marked sensitive when the visual review says so. */
export function withVisualReviewMark(
  decision: MediaPolicyDecision | null,
  signals: unknown,
  env: NodeJS.ProcessEnv = process.env,
): MediaPolicyDecision | null {
  const review = (Array.isArray(signals) ? signals : []).find((signal: unknown) =>
    (signal as { source?: unknown } | null)?.source === SOURCE) as { raw?: unknown; confidence?: unknown } | undefined;
  const kind = sensitiveKindOf(review?.raw, env);
  if (!review || !kind) return decision;
  if (decision && decision.appliedAction !== "accept") {
    return {
      ...decision,
      markSensitive: true,
      matchedLabels: [...new Set([...decision.matchedLabels, kind])],
      matchedSources: [...new Set([...decision.matchedSources, SOURCE])],
    };
  }
  return {
    moduleId: "media-policy",
    traceId: decision?.traceId ?? randomUUID(),
    mode: "enforce",
    desiredAction: "label",
    appliedAction: "label",
    matchedLabels: [kind],
    matchedSources: [SOURCE],
    ...(typeof review.confidence === "number" ? { confidence: review.confidence } : {}),
    reason: kind === "graphic" ? "The picture or video may show gore" : "The picture or video may show nudity",
    markSensitive: true,
  };
}
