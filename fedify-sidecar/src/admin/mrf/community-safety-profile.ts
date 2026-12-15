/** Conservative review-only bootstrap profile. Inspired by published
 * Bluesky and Blacksky moderation categories, not their classifiers.
 * Literal phrases are review candidates, not evidence of violations.
 * No slur dictionary, identity inference, remote self-label authority,
 * automatic account rejection.
 */
export const COMMUNITY_SAFETY_PROFILE = "community-safety-v1";
export const COMMUNITY_SEMANTIC_PROFILE = "community-safety-v2";

export function resolveMrfBootstrapProfile(value: string | undefined): "standard" | typeof COMMUNITY_SAFETY_PROFILE | typeof COMMUNITY_SEMANTIC_PROFILE {
  if (value === undefined || value === "standard") return "standard";
  if (value === COMMUNITY_SAFETY_PROFILE || value === COMMUNITY_SEMANTIC_PROFILE) return value;
  throw Error("Invalid MRF_BOOTSTRAP_PROFILE");
}

export function communitySafetyKeywordDefaults(semantic = false) {
  const concepts = [
    "anti-black harassment", "antiblack harassment", "white supremacy",
    "misogynoir", "targeted harassment", "death threat",
    "doxxing", "non-consensual intimate imagery", "sexual exploitation",
    "normalization of sexual violence", "ableism", "fatphobia",
    "impersonation", "financial scam", "synthetic media", "deepfake",
  ];
  return {
    ...(semantic ? { matchStrategy: "best" } : {}),
    rules: [...concepts.map(pattern => ({
      pattern, protocol: "ap", semantic: false, wholeWord: true,
      caseSensitive: false, similarityThreshold: 0.75,
    })), ...(semantic ? [
      ...concepts.map(pattern => ({ pattern, protocol: "ap", semantic: true, wholeWord: false, caseSensitive: false, similarityThreshold: 0.78 })),
      ...concepts.map(pattern => ({ pattern: "#" + pattern.replace(/[^a-z]/g, ""), protocol: "ap", semantic: false, wholeWord: true, caseSensitive: false, similarityThreshold: 0.75 })),
    ] : [])],
    minContentLength: 0, action: "label", traceReasons: true,
  };
}
