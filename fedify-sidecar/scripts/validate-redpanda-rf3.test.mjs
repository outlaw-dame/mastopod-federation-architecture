import test from "node:test";
import assert from "node:assert/strict";
import { validateRf3 } from "./validate-redpanda-rf3.mjs";

function fixture() {
  const arms = ["gzip", "zstd-1", "zstd-2", "zstd-3"];
  return [{ version:1, methodology:{brokers:3,replicationFactor:3,repeats:3}, medians:arms.map(arm=>({arm})) },
    { version:2, selectedArm:"zstd-2", comparisons:arms.map(arm=>({arm,eligible:true,reasons:[],
      ratiosToGzip:{topicDisk:1,clusterNetwork:1,totalCpu:0.8,throughput:1.3,singletonP95:1,singletonP99:1},
      absoluteTailDeltaMs:{p99:0}})) }];
}
test("eligible configured arm is not identical to optimizer preference",()=>{
  const [s,d]=fixture();const result=validateRf3(s,d);
  assert.equal(result.configuredEligible,true);assert.equal(result.recommendedArm,"zstd-2");
  assert.equal(result.strictPromotionPassed,false);assert.equal(validateRf3(s,d,true).strictPromotionPassed,false);
  d.selectedArm="zstd-1";assert.equal(validateRf3(s,d,true).strictPromotionPassed,true);
});
test("ineligible configured level always fails",()=>{
  const [s,d]=fixture();d.comparisons[1].eligible=false;d.comparisons[1].reasons=["CPU gate"];
  assert.throws(()=>validateRf3(s,d),/not RF3-eligible/);
});
test("malformed and ineligible recommendation evidence fails closed",()=>{
  const [s,d]=fixture();d.selectedArm="unknown";assert.throws(()=>validateRf3(s,d),/recommendation/);
  d.selectedArm="zstd-2";d.comparisons[2].eligible=false;d.comparisons[2].reasons=["tail gate"];
  assert.throws(()=>validateRf3(s,d),/recommendation/);
  d.comparisons[1].ratiosToGzip.totalCpu=null;assert.throws(()=>validateRf3(s,d),/ratio/);
});
test("methodology drift is refused",()=>{const [s,d]=fixture();s.methodology.repeats=2;assert.throws(()=>validateRf3(s,d),/methodology/);});
