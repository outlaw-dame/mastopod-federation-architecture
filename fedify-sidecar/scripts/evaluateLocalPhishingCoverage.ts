/** Operator-only offline aggregate coverage evaluation; no URL fetching. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LinkSafetyChecker, localPhishingUrlHash } from "../src/safety/linkSafety.js";

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SAMPLES = 2048;

async function boundedRead(path: string, max: number): Promise<Buffer> {
  if (!isAbsolute(path)) throw Error("Absolute input paths required");
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > max) throw Error("Invalid input size");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Error("Input changed during read");
    return bytes.subarray(0, offset);
  } finally { await handle.close(); }
}
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const ratio = (n: number, d: number) => d > 0 ? n / d : null;
// Two-sided Wilson score interval. The denominator is the actual measured
// independent truth class (or number of emitted warnings for precision).
function wilson95(n: number, d: number): {lower: number; upper: number} | null {
  if (d === 0) return null;
  const z = 1.959963984540054, p = n / d, z2 = z * z, scale = 1 + z2 / d;
  const center = (p + z2 / (2 * d)) / scale;
  const width = z * Math.sqrt((p * (1 - p) + z2 / (4 * d)) / d) / scale;
  return { lower: n === 0 ? 0 : Math.max(0, center - width),
    upper: n === d ? 1 : Math.min(1, center + width) };
}
type Sample = { url: string; phishing: boolean; hostname: string };
type HostSupport = { samples: number; listed: number };
function summarizeHosts(groups: ReadonlyMap<string, HostSupport>, support: number) {
  const values = [...groups.values()];
  const largest = values.reduce((max, group) => Math.max(max, group.samples), 0);
  return { hostnames: values.length, largestHostnameSampleShare: ratio(largest,support),
    hostnameWeightedWarningRate: ratio(values.reduce((sum, group) => sum + group.listed/group.samples,0),values.length) };
}

function parseManifest(bytes: Buffer): Sample[] {
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid corpus");
  const { publicCorpus, independentlyAnnotated, samples } = raw as Record<string,unknown>;
  if (publicCorpus !== true || independentlyAnnotated !== true || !Array.isArray(samples) ||
      samples.length < 2 || samples.length > MAX_SAMPLES ||
      Object.keys(raw).some(k => !["publicCorpus","independentlyAnnotated","samples"].includes(k)))
    throw Error("Bounded independent public corpus required");
  const hashes = new Set<string>();
  const rows = samples.map((sample: unknown): Sample => {
    if (!sample || typeof sample !== "object" || Array.isArray(sample) ||
        Object.keys(sample).some(k => !["url","phishing"].includes(k))) throw Error("Invalid sample");
    const { url, phishing } = sample as Record<string,unknown>;
    const hash = typeof url === "string" ? localPhishingUrlHash(url) : null;
    if (!hash || hashes.has(hash) || typeof url !== "string" || typeof phishing !== "boolean")
      throw Error("Invalid or duplicate sample");
    hashes.add(hash);
    // Descriptive grouping only: use the parsed hostname, not DNS, suffix
    // inference or URL prefix. Trim a terminal DNS root dot for grouping.
    const hostname = new URL(url).hostname.toLowerCase().replace(/\.$/u, "");
    if (!hostname) throw Error("Invalid sample hostname");
    return { url, phishing, hostname };
  });
  if (!rows.some(s => s.phishing) || !rows.some(s => !s.phishing)) throw Error("Both truth classes required");
  return rows;
}

type WarningChanges = { retainedWarning: number; addedWarning: number; removedWarning: number; retainedUnknown: number };
const emptyChanges = (): WarningChanges => ({retainedWarning:0,addedWarning:0,removedWarning:0,retainedUnknown:0});
function recordChange(changes: WarningChanges, baseline: boolean, candidate: boolean): void {
  changes[baseline ? (candidate ? "retainedWarning" : "removedWarning") : (candidate ? "addedWarning" : "retainedUnknown")]++;
}
// Metadata is read only after the real provider has accepted the frozen bytes.
// It describes the local snapshot envelope, not authenticated upstream freshness.
function generationMetadata(bytes: Buffer, evaluatedAt: number) {
  const parsed = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as {createdAt:number;expiresAt:number;hashes:unknown[]};
  return {createdAt:parsed.createdAt,expiresAt:parsed.expiresAt,
    ageMs:evaluatedAt-parsed.createdAt,remainingValidityMs:parsed.expiresAt-evaluatedAt,entries:parsed.hashes.length};
}
async function listed(checker: LinkSafetyChecker, url: string): Promise<boolean> {
  const result = await checker.check(url);
  if (result.verdict === "unsafe" && result.threats.length === 1 && result.threats[0] === "SOCIAL_ENGINEERING") return true;
  if (result.verdict === "unknown" && result.reason === "not-listed" && result.threats.length === 0) return false;
  throw Error("Snapshot unavailable or unexpected provider decision");
}

async function main(): Promise<void> {
  if (process.argv.length !== 4 && process.argv.length !== 5) throw Error("Two absolute input paths and an optional candidate snapshot required");
  const snapshot = await boundedRead(process.argv[2]!, MAX_SNAPSHOT_BYTES);
  const manifest = await boundedRead(process.argv[3]!, MAX_MANIFEST_BYTES);
  const candidate = process.argv.length === 5 ? await boundedRead(process.argv[4]!, MAX_SNAPSHOT_BYTES) : undefined;
  const rows = parseManifest(manifest);
  const evaluatedAt = Date.now();
  // Freeze one bounded snapshot so a concurrent publication cannot mix generations.
  // The original runtime checker remains the sole interpretation of list entries.
  const dir = await mkdtemp(join(tmpdir(),"papel-link-evaluation-"));
  try {
    const localSnapshotPath = join(dir,"snapshot.json");
    await writeFile(localSnapshotPath, snapshot, {mode:0o600,flag:"wx"});
    let egressAttempts = 0;
    const makeChecker = (path: string) => new LinkSafetyChecker({
      provider:"local-phishing", apiKey:"", localSnapshotPath:path, now:() => evaluatedAt,
      fetchImpl: async () => { egressAttempts++; throw Error("Offline evaluation"); },
    });
    const checker=makeChecker(localSnapshotPath);
    let candidateChecker: LinkSafetyChecker | undefined;
    if(candidate){
      const candidatePath=join(dir,"candidate.json");
      await writeFile(candidatePath,candidate,{mode:0o600,flag:"wx"});
      candidateChecker=makeChecker(candidatePath);
    }
    const changes={phishing:emptyChanges(),benign:emptyChanges()};
    let phishingListed=0, phishingUnlisted=0, benignListed=0, benignUnlisted=0;
    const phishingHosts=new Map<string,HostSupport>(), benignHosts=new Map<string,HostSupport>();
    for (const sample of rows) {
      const warning = await listed(checker,sample.url);
      const hosts=sample.phishing?phishingHosts:benignHosts;
      const group=hosts.get(sample.hostname)??{samples:0,listed:0};
      group.samples++;
      hosts.set(sample.hostname,group);
      if (warning) {
        group.listed++;
        if (sample.phishing) phishingListed++; else benignListed++;
      } else {
        if (sample.phishing) phishingUnlisted++; else benignUnlisted++;
      }
      if(candidateChecker)recordChange(sample.phishing?changes.phishing:changes.benign,warning,await listed(candidateChecker,sample.url));
    }
    if (egressAttempts) throw Error("Offline invariant failed");
    const snapshotGeneration=generationMetadata(snapshot,evaluatedAt);
    const candidateGeneration=candidate?generationMetadata(candidate,evaluatedAt):undefined;
    if(candidateGeneration&&candidateGeneration.createdAt<=snapshotGeneration.createdAt)throw Error("Candidate must be a newer local generation");
    // Unlisted means unknown, including on independently annotated benign URLs.
    // These measure warning coverage, not the ability to certify a page safe.
    const phishingSupport = phishingListed + phishingUnlisted;
    const benignSupport = benignListed + benignUnlisted;
    const warningSupport = phishingListed + benignListed;
    console.log(JSON.stringify({
      provider:"local-phishing", scope:"offline-warning-coverage", evaluatedAt,
      snapshotSha256:digest(snapshot), snapshotGeneration, manifestSha256:digest(manifest), samples:rows.length,
      ...(candidate&&candidateGeneration?{comparison:{candidateSha256:digest(candidate),candidateGeneration,changes}}:{}),
      phishingListed, phishingUnlisted, benignListed, benignUnlisted,
      phishingSupport, benignSupport, warningSupport,
      warningRecall:ratio(phishingListed,phishingSupport),
      benignWarningRate:ratio(benignListed,benignSupport),
      warningPrecision:ratio(phishingListed,warningSupport),
      hostnameConcentration:{distinctHostnames:new Set([...phishingHosts.keys(),...benignHosts.keys()]).size,
        mixedTruthHostnames:[...phishingHosts.keys()].filter(host=>benignHosts.has(host)).length,
        phishing:summarizeHosts(phishingHosts,phishingSupport), benign:summarizeHosts(benignHosts,benignSupport)},
      wilson95:{warningRecall:wilson95(phishingListed,phishingSupport),
        benignWarningRate:wilson95(benignListed,benignSupport),
        warningPrecision:wilson95(phishingListed,warningSupport)},
      unlistedVerdict:"unknown", egressAttempts,
    }));
  } finally { await rm(dir,{recursive:true,force:true}); }
}
main().catch(() => {
  // Never emit URL samples, underlying path names, hashes of individual URLs,
  // or parser exceptions which may include private input.
  console.error("Offline link reputation evaluation refused; verify bounded independent inputs and snapshot freshness.");
  process.exitCode=1;
});
