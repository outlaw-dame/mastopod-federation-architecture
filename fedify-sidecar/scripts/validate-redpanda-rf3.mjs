import fs from "node:fs";
import { pathToFileURL } from "node:url";

const expected = ["gzip", "zstd-1", "zstd-2", "zstd-3"];
const configuredArm = "zstd-1";

// Safety eligibility of the existing deployed setting and an optimizer's
// recommendation are different assertions. Do not change deployed settings,
// thresholds or grant promotion based on a single noisy runner comparison.
export function validateRf3(summary, decision, strictPromotion = false) {
  if (summary.version !== 1 || summary.methodology?.brokers !== 3 ||
      summary.methodology?.replicationFactor !== 3 || summary.methodology?.repeats !== 3) {
    throw new Error("RF3 methodology contract drift");
  }
  if (JSON.stringify(summary.medians?.map(x => x.arm)) !== JSON.stringify(expected) ||
      JSON.stringify(decision.comparisons?.map(x => x.arm)) !== JSON.stringify(expected) ||
      decision.version !== 2) throw new Error("RF3 arm or decision contract drift");
  for (const comparison of decision.comparisons) {
    const ratios = comparison.ratiosToGzip;
    for (const name of ["topicDisk", "clusterNetwork", "totalCpu", "throughput", "singletonP95", "singletonP99"]) {
      if (!Number.isFinite(ratios?.[name]) || ratios[name] <= 0) throw new Error("Invalid RF3 ratio: " + name);
    }
    if (!Number.isFinite(comparison.absoluteTailDeltaMs?.p99) ||
        !Array.isArray(comparison.reasons) ||
        comparison.eligible !== (comparison.reasons.length === 0)) throw new Error("Invalid RF3 eligibility evidence");
  }
  const current = decision.comparisons.find(x => x.arm === configuredArm);
  const winner = decision.comparisons.find(x => x.arm === decision.selectedArm);
  if (current.eligible !== true) throw new Error("Configured Zstd-1 is not RF3-eligible: " + JSON.stringify(current.reasons));
  if (!winner || winner.eligible !== true || winner.arm === "gzip") throw new Error("Invalid RF3 recommendation");
  const recommendationMatches = winner.arm === configuredArm;
  return { configuredArm, configuredEligible: true, recommendedArm: winner.arm, recommendationMatches,
    strictPromotion, strictPromotionPassed: recommendationMatches,
    note: "Eligibility only; never changes production compression. A differing recommendation requires separate review and promotion evidence." };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = "measurements/redpanda-compression-rf3";
  const summary = JSON.parse(fs.readFileSync(dir + "/summary.json", "utf8"));
  const decision = JSON.parse(fs.readFileSync(dir + "/decision.json", "utf8"));
  const strict = process.env.RF3_REQUIRE_RECOMMENDATION_MATCH === "true";
  const evidence = validateRf3(summary, decision, strict);
  fs.writeFileSync(dir + "/qualification.json", JSON.stringify(evidence, null, 2) + "\n");
  console.log(JSON.stringify(evidence));
  if (!evidence.recommendationMatches) {
    console.warn("Configured Zstd-1 eligible; optimizer recommends " + evidence.recommendedArm + "; no promotion authorized.");
    if (strict) throw new Error("RF3 strict promotion recommendation mismatch");
  }
}
