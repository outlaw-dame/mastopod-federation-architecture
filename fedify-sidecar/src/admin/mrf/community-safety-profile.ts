/** Conservative review-only bootstrap profile. Inspired by published
 * Bluesky and Blacksky moderation categories, not their classifiers.
 * Literal phrases are review candidates, not evidence of violations.
 * No slur dictionary, identity inference, remote self-label authority,
 * automatic account rejection.
 */
export const COMMUNITY_SAFETY_PROFILE = "community-safety-v1";
/** v1's phrases plus the same phrases as hashtags. */
export const COMMUNITY_HASHTAG_PROFILE = "community-safety-v3";
/** v2 was v3 plus the phrases matched by meaning, which are retired. Servers that ask for v2 get v3. */
export const RETIRED_SEMANTIC_PROFILE = "community-safety-v2";

export type MrfBootstrapProfile = "standard" | typeof COMMUNITY_SAFETY_PROFILE | typeof COMMUNITY_HASHTAG_PROFILE;

export function resolveMrfBootstrapProfile(value: string | undefined): MrfBootstrapProfile {
  if (value === undefined || value === "standard") return "standard";
  if (value === COMMUNITY_SAFETY_PROFILE || value === COMMUNITY_HASHTAG_PROFILE) return value;
  if (value === RETIRED_SEMANTIC_PROFILE) return COMMUNITY_HASHTAG_PROFILE;
  throw Error("Invalid MRF_BOOTSTRAP_PROFILE");
}

export function communitySafetyKeywordDefaults(hashtags = false) {
  const concepts = [
    "anti-black harassment", "antiblack harassment", "white supremacy",
    "misogynoir", "targeted harassment", "death threat",
    "doxxing", "non-consensual intimate imagery", "sexual exploitation",
    "normalization of sexual violence", "ableism", "fatphobia",
    "impersonation", "financial scam", "synthetic media", "deepfake",
  ];
  const rule = (pattern: string) => ({ pattern, protocol: "ap", wholeWord: true, caseSensitive: false });
  return {
    rules: [
      ...concepts.map(rule),
      ...(hashtags ? concepts.map(pattern => rule("#" + pattern.replace(/[^a-z]/g, ""))) : []),
    ],
    minContentLength: 0, action: "label", traceReasons: true,
  };
}
