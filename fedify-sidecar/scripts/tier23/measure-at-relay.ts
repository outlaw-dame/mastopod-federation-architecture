/**
 * Tier 2+3 integration measurement, ATProto relay half.
 *
 * The sidecar is consuming a LIVE relay (wss://bsky.network) through the
 * verified Sync intake. Over a fixed window this records, from where each
 * thing actually lands:
 *   - frames read (sidecar /metrics), queued (at.firehose.raw.v1), verified events out (at.ingress.v1),
 *     verification failures (at.verify-failed.v1)  -- Redpanda offsets
 *   - relevance decisions before any CAR/signature/DID work -- sidecar /metrics
 *   - ATProto documents in the shared public-content-v1 index -- OpenSearch
 *   - CPU seconds and RSS of the sidecar process tree -- /proc
 * and writes JSON evidence. Assertions depend on TIER23_AT_PHASE.
 */
import { readFileSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Kafka, logLevel } from "kafkajs";
import { Redis } from "ioredis";
import { RelayPostCounts } from "../../src/discovery/RelayPostCounts.js";
import { POSTS_PER_HOUR } from "../../src/discovery/TopicSample.js";
import { ensureRedpandaCompressionCodec } from "../../src/streams/kafka-compression.js";

const phase = process.env["TIER23_AT_PHASE"] ?? "all";
const windowMs = Number(process.env["TIER23_AT_WINDOW_MS"] ?? 180_000);
const sidecarUrl = process.env["SIDECAR_URL"] ?? "http://127.0.0.1:18080";
const sidecarPid = Number(process.env["SIDECAR_PID"] ?? 0);
const brokers = (process.env["REDPANDA_BROKERS"] ?? "127.0.0.1:19092").split(",");
const opensearchUrl = process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:19200";
const index = process.env["SEARCH_INDEX"] ?? "public-content-v1";
const outputPath = process.env["TIER23_AT_OUTPUT"] ?? `tier23-at-${phase}.json`;
const topics = ["at.firehose.raw.v1", "at.ingress.v1", "at.verify-failed.v1"];

ensureRedpandaCompressionCodec();

const CLK_TCK = 100;
function processTree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const list = children.get(ppid) ?? [];
      list.push(Number(entry));
      children.set(ppid, list);
    } catch {
      // process went away
    }
  }
  const out: number[] = [];
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop()!;
    out.push(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return out;
}
function cpuAndRss(root: number): { cpuSeconds: number; rssMiB: number } {
  if (!root) return { cpuSeconds: 0, rssMiB: 0 };
  let ticks = 0;
  let rssKiB = 0;
  for (const pid of processTree(root)) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      ticks += Number(fields[11]) + Number(fields[12]);
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      rssKiB += Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
    } catch {
      // ignore
    }
  }
  return { cpuSeconds: ticks / CLK_TCK, rssMiB: Math.round(rssKiB / 1024) };
}

const kafka = new Kafka({ clientId: `tier23-at-${phase}`, brokers, logLevel: logLevel.NOTHING });
const admin = kafka.admin();
await admin.connect();
async function offsets(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const topic of topics) {
    try {
      const parts = await admin.fetchTopicOffsets(topic);
      out[topic] = parts.reduce((sum, p) => sum + Number(p.high), 0);
    } catch {
      out[topic] = -1;
    }
  }
  return out;
}
const intakeGroup = process.env["AT_EXTERNAL_FIREHOSE_CONSUMER_GROUP_ID"] ?? "fedify-sidecar-at-firehose-external";
/** Raw frames written but not yet taken by the verified intake. */
async function intakeLag(): Promise<number> {
  try {
    const [high, committed] = await Promise.all([
      admin.fetchTopicOffsets("at.firehose.raw.v1"),
      admin.fetchOffsets({ groupId: intakeGroup, topics: ["at.firehose.raw.v1"] }),
    ]);
    const done = new Map(committed[0]?.partitions.map((p) => [p.partition, Number(p.offset)]) ?? []);
    return high.reduce((sum, p) => {
      const at = done.get(p.partition) ?? -1;
      return sum + Number(p.high) - (at < 0 ? Number(p.low) : at);
    }, 0);
  } catch {
    return -1;
  }
}
async function relevanceMetrics(): Promise<Record<string, number>> {
  const text = await fetch(`${sidecarUrl}/metrics`).then((r) => r.text()).catch(() => "");
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    if (!line.startsWith("fedify_at_ingress_relevance_decisions_total{")) continue;
    const [labels, value] = line.split(/\s+/);
    out[labels!.slice(labels!.indexOf("{"))] = Number(value);
  }
  return out;
}
/** Frames read from the relay, whether queued or dropped by the prefilter. */
async function relayFrames(): Promise<number> {
  const text = await fetch(`${sidecarUrl}/metrics`).then((r) => r.text()).catch(() => "");
  return text.split("\n").filter((line) => line.startsWith("fedify_at_firehose_frames_total{"))
    .reduce((sum, line) => sum + Number(line.split(/\s+/).at(-1)), 0);
}
/** Posts looked at for the capped topic sample, by outcome ("ok": taken). */
async function topicSampleOutcomes(): Promise<Record<string, number>> {
  const text = await fetch(`${sidecarUrl}/metrics`).then((r) => r.text()).catch(() => "");
  return Object.fromEntries([...text.matchAll(/^fedify_at_ingress_topic_sample_posts_total\{outcome="(\w+)"\} (\d+)/gm)]
    .map((match) => [match[1]!, Number(match[2])]));
}
/** The posts most people liked, reposted, answered or quoted, as counted from the relay stream. */
async function popularPosts(): Promise<Array<{ uri: string; people: number }>> {
  const redis = new Redis(process.env["REDIS_URL"] ?? "redis://127.0.0.1:16379");
  try {
    return await new RelayPostCounts(redis as any).top(200, Date.now() - 36 * 60 * 60 * 1000);
  } finally {
    redis.disconnect();
  }
}
async function atDocs(): Promise<{ count: number; authors: string[] }> {
  await fetch(`${opensearchUrl}/${index}/_refresh`, { method: "POST" }).catch(() => undefined);
  const res = await fetch(`${opensearchUrl}/${index}/_search`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      size: 200,
      track_total_hits: true,
      _source: ["author.did", "at.did"],
      query: { term: { protocolPresence: "at" } },
    }),
  }).then((r) => r.json()).catch(() => null) as any;
  const hits = res?.hits?.hits ?? [];
  const authors = [...new Set(hits.map((h: any) => h._source?.at?.did ?? h._source?.author?.did).filter(Boolean))] as string[];
  return { count: res?.hits?.total?.value ?? 0, authors };
}

const before = { frames: await relayFrames(), offsets: await offsets(), relevance: await relevanceMetrics(), proc: cpuAndRss(sidecarPid), docs: await atDocs() };
const begin = Date.now();
const samples: Array<Record<string, unknown>> = [];
while (Date.now() - begin < windowMs) {
  await new Promise((r) => setTimeout(r, 30_000));
  const o = await offsets();
  samples.push({ t: Math.round((Date.now() - begin) / 1000), offsets: o, intakeLag: await intakeLag(), proc: cpuAndRss(sidecarPid) });
  console.log(JSON.stringify(samples[samples.length - 1]));
}
const after = { frames: await relayFrames(), offsets: await offsets(), intakeLag: await intakeLag(), relevance: await relevanceMetrics(), proc: cpuAndRss(sidecarPid), docs: await atDocs() };
await admin.disconnect();

const seconds = (Date.now() - begin) / 1000;
const delta = (topic: string) => (after.offsets[topic] ?? 0) - (before.offsets[topic] ?? 0);
const relevantTotal = Object.entries(after.relevance).filter(([k]) => k.includes('relevant="true"')).reduce((s, [, v]) => s + v, 0);
const irrelevantTotal = Object.entries(after.relevance).filter(([k]) => k.includes('relevant="false"')).reduce((s, [, v]) => s + v, 0);
const popular = phase === "all" ? [] : await popularPosts();
const summary = {
  phase,
  windowSeconds: Math.round(seconds),
  framesIn: after.frames - before.frames,
  framesInPerSecond: +((after.frames - before.frames) / seconds).toFixed(1),
  framesQueued: delta("at.firehose.raw.v1"),
  verifiedEventsOut: delta("at.ingress.v1"),
  verifyFailures: delta("at.verify-failed.v1"),
  relevanceDecisionsSinceStart: after.relevance,
  relevantSinceStart: relevantTotal,
  skippedSinceStart: irrelevantTotal,
  topicSampleSinceStart: await topicSampleOutcomes(),
  // Counted before the queue, so only where frames are filtered there (phase 2).
  popularPosts: popular.length,
  popularPostsTop: popular.slice(0, 5),
  atDocsIndexedNow: after.docs.count,
  atDocsIndexedInWindow: after.docs.count - before.docs.count,
  sidecarCpuSecondsInWindow: +(after.proc.cpuSeconds - before.proc.cpuSeconds).toFixed(1),
  sidecarCpuCoresAverage: +((after.proc.cpuSeconds - before.proc.cpuSeconds) / seconds).toFixed(2),
  sidecarRssMiB: after.proc.rssMiB,
  intakeLagAtEnd: after.intakeLag,
};

// The intake must keep moving for the whole window: a frame it cannot get
// past would stall every frame behind it while the raw topic keeps growing.
const lastTwo = samples.slice(-2) as Array<{ offsets: Record<string, number>; intakeLag: number }>;
const intakeAdvancingAtEnd = lastTwo.length < 2 || phase !== "all"
  ? true
  : (lastTwo[1]!.offsets["at.ingress.v1"] ?? 0) + (lastTwo[1]!.offsets["at.verify-failed.v1"] ?? 0) >
    (lastTwo[0]!.offsets["at.ingress.v1"] ?? 0) + (lastTwo[0]!.offsets["at.verify-failed.v1"] ?? 0);

const assertions: Record<string, boolean> = {
  "live relay frames read": summary.framesIn > 0,
  "live relay frames reached Tier 2 (at.firehose.raw.v1)": summary.framesQueued > 0,
};
if (phase === "all") {
  // Verifying every repo may not keep up with the whole network; that shows
  // as lag and is reported. What must not happen is the intake stopping.
  assertions["verified events still flowing in the last 30 s"] = intakeAdvancingAtEnd;
} else {
  assertions["verified intake keeps up with the live relay (lag under 10% of frames)"] =
    after.intakeLag >= 0 && after.intakeLag <= Math.max(5_000, summary.framesIn * 0.1);
}
if (phase === "all") {
  assertions["verified events published to at.ingress.v1"] = summary.verifiedEventsOut > 0;
  assertions["verified ATProto posts searchable in public-content-v1"] = after.docs.count > 0;
  assertions["verification failures under 5% of verified events"] =
    summary.verifyFailures <= Math.max(5, summary.verifiedEventsOut * 0.05);
} else {
  assertions["unrelated repos skipped before verification"] = irrelevantTotal > 0;
  // standard.site long-form documents and public starter packs (for pack
  // suggestions) are admitted from every repo on purpose, on per-repo budgets,
  // and posts on the onboarding topics up to the sample's caps.
  assertions["only pinned/followed, local-interaction, standard.site, followed-tag, topic sample or starter pack records admitted"] = Object.keys(after.relevance)
    .filter((k) => k.includes('relevant="true"'))
    .every((k) => /followed_or_local_external|references_local_account|interacting_repo_state|delete_from_interacting_repo|profile_from_interacting_repo|standard_site_document|starter_pack_record|followed_tag_post|topic_sample_post/.test(k));
  // The hourly cap is handed out in ten-minute parts; a run of a few minutes touches at most two.
  const sampled = summary.topicSampleSinceStart["ok"] ?? 0;
  assertions["topic sample takes posts and stays within its cap"] = sampled > 0 && sampled <= 2 * Math.ceil(POSTS_PER_HOUR / 6);
  assertions["popular posts counted from likes, reposts, replies and quotes"] = popular.length > 0;
  assertions["most frames skipped (>90%)"] = irrelevantTotal > 9 * relevantTotal;
  assertions["unneeded frames never reach the broker (under 10% queued)"] = summary.framesQueued < summary.framesIn * 0.1;
}

const evidence = { version: 1, summary, before, after, samples, pinnedAuthors: after.docs.authors.slice(0, 50), assertions, ok: Object.values(assertions).every(Boolean) };
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify({ ok: evidence.ok, summary, assertions }, null, 2));
process.exit(evidence.ok ? 0 : 1);
