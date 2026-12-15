/** Conservative review-only bootstrap profile. Inspired by published
 * Bluesky and Blacksky moderation categories, not their classifiers.
 * Literal phrases are review candidates, not evidence of violations.
 * No slur dictionary, identity inference, remote self-label authority,
 * automatic account rejection or semantic-model download.
 */
export const COMMUNITY_SAFETY_PROFILE = "community-safety-v1";

export function resolveMrfBootstrapProfile(value: string | undefined): "standard" | typeof COMMUNITY_SAFETY_PROFILE {
  if (value === undefined || value === "standard") return "standard";
  if (value === COMMUNITY_SAFETY_PROFILE) return value;
  throw Error("Invalid MRF_BOOTSTRAP_PROFILE");
}

export function communitySafetyKeywordDefaults() {
  const concepts = [
    "anti-black harassment", "antiblack harassment", "white supremacy",
    "misogynoir", "targeted harassment", "death threat",
    "doxxing", "non-consensual intimate imagery", "sexual exploitation",
    "normalization of sexual violence", "ableism", "fatphobia",
    "impersonation", "financial scam", "synthetic media", "deepfake",
  ];
  return {
    rules: concepts.map(pattern => ({
      pattern, protocol: "ap", semantic: false, wholeWord: true,
      caseSensitive: false, similarityThreshold: 0.75,
    })),
    minContentLength: 0, action: "label", traceReasons: true,
  };
}
