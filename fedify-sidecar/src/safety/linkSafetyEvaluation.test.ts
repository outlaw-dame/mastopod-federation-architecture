import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localPhishingUrlHash } from "./linkSafety.js";

const run = (snapshot: string, manifest: string) => promisify(execFile)(process.execPath,
  ["--import","tsx","scripts/evaluateLocalPhishingCoverage.ts",snapshot,manifest], {timeout:10_000});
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
});
