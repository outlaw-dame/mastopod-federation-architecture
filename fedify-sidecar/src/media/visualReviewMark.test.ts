import { describe, expect, it } from "vitest";
import type { MediaPolicyDecision } from "./MediaSignalPolicy.js";
import { sensitiveKindOf, withVisualReviewMark } from "./visualReviewMark.js";

const review = (nsfw: number, nsfl: number, labels: string[] = []) =>
  [{ source: "local-visual-review-v1", labels, confidence: Math.max(nsfw, nsfl), raw: { nsfw, nsfl } }];
const decision = (patch: Partial<MediaPolicyDecision> = {}): MediaPolicyDecision => ({
  moduleId: "media-policy", traceId: "t1", mode: "dry-run", desiredAction: "accept", appliedAction: "accept",
  matchedLabels: [], matchedSources: [], markSensitive: false, ...patch,
});

describe("the visual review's mark", () => {
  it("marks nudity and gore as sensitive, never more, also while the policy only reports or there is none", () => {
    for (const before of [decision(), null]) {
      expect(withVisualReviewMark(before, review(0.93, 0.1), {})).toMatchObject({
        appliedAction: "label", markSensitive: true, matchedLabels: ["nudity"], matchedSources: ["local-visual-review-v1"], confidence: 0.93,
      });
      expect(withVisualReviewMark(before, review(0.1, 0.99), {})).toMatchObject({ appliedAction: "label", matchedLabels: ["graphic"] });
      expect(withVisualReviewMark(before, review(0.93, 0.1), {})).not.toHaveProperty("contentWarning");
    }
  });

  it("leaves what it finds nothing in, what wasn't reviewed and other signals as they were", () => {
    const before = decision();
    for (const signals of [review(0.79, 0.5), [{ source: "local-visual-review-v1", labels: ["review-unavailable"], raw: { sampled: 0 } }],
      [{ source: "other", labels: ["review-nsfw"], raw: { nsfw: 1, nsfl: 1 } }], [], null, "x", [null]]) {
      expect(withVisualReviewMark(before, signals, {})).toBe(before);
    }
  });

  it("keeps a stronger decision and adds the mark", () => {
    expect(withVisualReviewMark(decision({ mode: "enforce", desiredAction: "reject", appliedAction: "reject", matchedLabels: ["csam"], matchedSources: ["cloudflare-csam"] }), review(0.9, 0), {}))
      .toMatchObject({ appliedAction: "reject", markSensitive: true, matchedLabels: ["csam", "nudity"] });
  });

  it("can be turned off", () => {
    const off = { MEDIA_VISUAL_REVIEW_MARKS_SENSITIVE: "false" };
    expect(withVisualReviewMark(null, review(1, 1), off)).toBeNull();
    expect(sensitiveKindOf({ nsfw: 1, nsfl: 0 }, off)).toBeUndefined();
    expect(sensitiveKindOf({ nsfw: 1, nsfl: 0 }, { MEDIA_VISUAL_REVIEW_MARKS_SENSITIVE: "" })).toBe("nudity");
  });
});
