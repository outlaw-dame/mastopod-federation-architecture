import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localPhishingUrlHash } from "./linkSafety.js";

const run = (snapshot: string, manifest: string, candidate?: string) => promisify(execFile)(process.execPath,
  // tsx still uses module.register(), which Node 26 deprecates. Silence only
  // that notice, so the empty-stderr check still catches everything else.
  ["--disable-warning=DEP0205","--import","tsx","scripts/evaluateLocalPhishingCoverage.ts",snapshot,manifest,...(candidate?[candidate]:[])], {timeout:10_000});
const urls = [0,1,2,3].map(i => "https://control.fixture.invalid/" + i);
const corpus = {publicCorpus:true, independentlyAnnotated:true,
  samples:urls.map((url,i) => ({url,phishing:i<2}))};
const makeSnapshot = (now: number, hashes = [localPhishingUrlHash(urls[0]!),localPhishingUrlHash(urls[2]!)]) =>
  ({version:1,source:"Phishing.Database",createdAt:now,expiresAt:now+120_000,hashes});
const digest = (s:string) => createHash("sha256").update(s).digest("hex");

describe("offline local warning coverage", () => {
  it("measures warnings and misses using the real provider without treating misses as safe", async () => {
    const dir=await mkdtemp(join(tmpdir(),"link-eval-test-"));
    const snapshot=join(dir,"snapshot.json"), manifest=join(dir,"manifest.json");
    try {
      const raw=JSON.stringify(makeSnapshot(Date.now()-1000));
      const input=JSON.stringify(corpus);
      await writeFile(snapshot,raw); await writeFile(manifest,input);
      const {stdout,stderr}=await run(snapshot,manifest);
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toMatchObject({
        provider:"local-phishing", scope:"offline-warning-coverage", samples:4,
        snapshotSha256:digest(raw), manifestSha256:digest(input),
        phishingListed:1,phishingUnlisted:1,benignListed:1,benignUnlisted:1,
        phishingSupport:2,benignSupport:2,warningSupport:2,
        warningRecall:0.5,benignWarningRate:0.5,warningPrecision:0.5,
        unlistedVerdict:"unknown",egressAttempts:0,
        hostnameConcentration:{distinctHostnames:1,mixedTruthHostnames:1,
          phishing:{hostnames:1,largestHostnameSampleShare:1,hostnameWeightedWarningRate:.5},
          benign:{hostnames:1,largestHostnameSampleShare:1,hostnameWeightedWarningRate:.5}},
      });
      const intervals=JSON.parse(stdout).wilson95;
      for(const interval of [intervals.warningRecall,intervals.benignWarningRate,intervals.warningPrecision]) {
        expect(interval.lower).toBeCloseTo(0.09453, 4);
        expect(interval.upper).toBeCloseTo(0.90547, 4);
      }
      for(const url of urls) expect(stdout).not.toContain(url);
      expect(stdout).not.toContain(localPhishingUrlHash(urls[0]!)!);
    } finally { await rm(dir,{recursive:true,force:true}); }
  },20_000);
  it("reports concentration and equal-host weighting without disclosing hostnames",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"link-eval-test-"));
    const snapshot=join(dir,"snapshot.json"), manifest=join(dir,"manifest.json");
    const concentrated=["https://cluster.fixture.invalid/a","https://cluster.fixture.invalid/b",
      "http://cluster.fixture.invalid./c","https://separate.fixture.invalid/d",
      "https://cluster.fixture.invalid/e","https://benign.fixture.invalid/f"];
    try {
      await writeFile(snapshot,JSON.stringify(makeSnapshot(Date.now()-1000,concentrated.slice(0,3).map(url=>localPhishingUrlHash(url)!))));
      await writeFile(manifest,JSON.stringify({...corpus,samples:concentrated.map((url,i)=>({url,phishing:i<4}))}));
      const {stdout}=await run(snapshot,manifest);
      const result=JSON.parse(stdout);
      expect(result).toMatchObject({warningRecall:.75,benignWarningRate:0,egressAttempts:0,
        hostnameConcentration:{distinctHostnames:3,mixedTruthHostnames:1,
          phishing:{hostnames:2,largestHostnameSampleShare:.75,hostnameWeightedWarningRate:.5},
          benign:{hostnames:2,largestHostnameSampleShare:.5,hostnameWeightedWarningRate:0}}});
      for(const url of concentrated) expect(stdout).not.toContain(new URL(url).hostname);
    }finally{await rm(dir,{recursive:true,force:true});}
  },20_000);
  it("keeps zero-warning precision undefined and reports uncertainty rather than safety",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"link-eval-test-"));
    const snapshot=join(dir,"snapshot.json"), manifest=join(dir,"manifest.json");
    try {
      await writeFile(snapshot,JSON.stringify(makeSnapshot(Date.now()-1000,[localPhishingUrlHash("https://unrelated.fixture.invalid/")!])));
      await writeFile(manifest,JSON.stringify(corpus));
      const {stdout}=await run(snapshot,manifest);
      const result=JSON.parse(stdout);
      expect(result).toMatchObject({warningSupport:0,warningRecall:0,benignWarningRate:0,warningPrecision:null,
        unlistedVerdict:"unknown",wilson95:{warningPrecision:null,warningRecall:{lower:0},benignWarningRate:{lower:0}}});
      expect(result.wilson95.warningRecall.upper).toBeCloseTo(0.65762,4);
      expect(result.wilson95.benignWarningRate.upper).toBeCloseTo(0.65762,4);
    } finally { await rm(dir,{recursive:true,force:true}); }
  },20_000);
  it("refuses unavailable snapshots, duplicate canonical samples and untrusted file inputs",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"link-eval-test-"));
    const snapshot=join(dir,"snapshot.json"), manifest=join(dir,"manifest.json"), link=join(dir,"link.json");
    try {
      await writeFile(snapshot,JSON.stringify(makeSnapshot(Date.now()-180_000)));
      await writeFile(manifest,JSON.stringify(corpus));
      await expect(run(snapshot,manifest)).rejects.toThrow("Offline link reputation evaluation refused");
      await writeFile(snapshot,JSON.stringify(makeSnapshot(Date.now()-1000)));
      await writeFile(manifest,JSON.stringify({...corpus,samples:[...corpus.samples,{url:urls[0]+"#duplicate",phishing:false}]}));
      await expect(run(snapshot,manifest)).rejects.toThrow("Offline link reputation evaluation refused");
      await writeFile(manifest,JSON.stringify({...corpus,independentlyAnnotated:false}));
      await expect(run(snapshot,manifest)).rejects.toThrow("Offline link reputation evaluation refused");
      await writeFile(manifest,JSON.stringify(corpus));
      await symlink(snapshot,link);
      await expect(run(link,manifest)).rejects.toThrow("Offline link reputation evaluation refused");
    } finally { await rm(dir,{recursive:true,force:true}); }
  },30_000);
  it("compares strictly newer valid generations on the same corpus without per-sample results",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"link-eval-test-"));
    const snapshot=join(dir,"snapshot.json"), manifest=join(dir,"manifest.json"), candidate=join(dir,"candidate.json");
    try {
      const now=Date.now();
      const baselineRaw=JSON.stringify(makeSnapshot(now-2000));
      const candidateRaw=JSON.stringify(makeSnapshot(now-1000,[localPhishingUrlHash(urls[1]!)!,localPhishingUrlHash(urls[2]!)!]));
      await writeFile(snapshot,baselineRaw);await writeFile(candidate,candidateRaw);await writeFile(manifest,JSON.stringify(corpus));
      const {stdout}=await run(snapshot,manifest,candidate);
      const result=JSON.parse(stdout);
      expect(result).toMatchObject({snapshotSha256:digest(baselineRaw),snapshotGeneration:{createdAt:now-2000,entries:2},egressAttempts:0,
        comparison:{candidateSha256:digest(candidateRaw),candidateGeneration:{createdAt:now-1000,entries:2},
          changes:{phishing:{retainedWarning:0,addedWarning:1,removedWarning:1,retainedUnknown:0},
          benign:{retainedWarning:1,addedWarning:0,removedWarning:0,retainedUnknown:1}}}});
      expect(result.snapshotGeneration.ageMs).toBe(result.evaluatedAt-(now-2000));
      expect(result.comparison.candidateGeneration.remainingValidityMs).toBe(now-1000+120_000-result.evaluatedAt);
      for(const url of urls){expect(stdout).not.toContain(url);expect(stdout).not.toContain(localPhishingUrlHash(url)!);}
      await writeFile(candidate,baselineRaw);
      await expect(run(snapshot,manifest,candidate)).rejects.toThrow("Offline link reputation evaluation refused");
      await writeFile(candidate,JSON.stringify(makeSnapshot(now-180_000)));
      await expect(run(snapshot,manifest,candidate)).rejects.toThrow("Offline link reputation evaluation refused");
    }finally{await rm(dir,{recursive:true,force:true});}
  },30_000);
});
