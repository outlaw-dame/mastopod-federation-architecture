/**
 * Tier 2+3 integration, ATProto providers phase.
 *
 * The sidecar takes several live sources at once: Bluesky's relay, other
 * operators' relays (Blacksky, Eurosky, ...) and the firehoses of PDSes run
 * by other providers. Repos hosted on those PDSes are pinned beforehand
 * (pin-provider-repos.ts). Over a fixed window this records:
 *   - frames from each source                       -- sidecar /metrics
 *   - commits each source delivered that another source had already
 *     delivered (cross-source duplicates)           -- sidecar /metrics
 *   - verified events by the source that delivered them first and by the
 *     PDS that hosts the account                    -- at.ingress.v1 itself
 *   - handles of verified accounts on each provider PDS (describeRepo)
 *   - provider posts searchable in public-content-v1 -- OpenSearch
 * and writes JSON evidence.
 */
import { readFileSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { Kafka, logLevel } from "kafkajs";
import { ensureRedpandaCompressionCodec } from "../../src/streams/kafka-compression.js";

const windowMs = Number(process.env["TIER23_AT_WINDOW_MS"] ?? 300_000);
// One or more sidecar processes; their metrics are added together.
const sidecarUrls = (process.env["SIDECAR_URLS"] ?? process.env["SIDECAR_URL"] ?? "http://127.0.0.1:18080")
  .split(",").map((u) => u.trim()).filter(Boolean);
const sidecarPids = (process.env["SIDECAR_PIDS"] ?? "").split(/[\s,]+/).map(Number).filter((n) => n > 0);
const brokers = (process.env["REDPANDA_BROKERS"] ?? "127.0.0.1:19092").split(",");
const opensearchUrl = process.env["OPENSEARCH_URL"] ?? "http://127.0.0.1:19200";
const index = process.env["SEARCH_INDEX"] ?? "public-content-v1";
const outputPath = process.env["TIER23_AT_OUTPUT"] ?? "tier23-at-providers.json";
const mapPath = process.env["TIER23_PROVIDER_MAP"] ?? "provider-repos.json";
// Sources that must deliver frames, and provider PDSes whose accounts must
// produce at least one verified event in the window.
const requiredSources = (process.env["TIER23_REQUIRED_SOURCES"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const requiredProviders = (process.env["TIER23_REQUIRED_PROVIDERS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const handleLookupsPerProvider = Number(process.env["TIER23_HANDLE_LOOKUPS"] ?? 150);

ensureRedpandaCompressionCodec();
const providerMap = JSON.parse(readFileSync(mapPath, "utf8")) as {
  perHost: Record<string, { listed: number; active: number; pinned: number; error?: string }>;
  didHost: Record<string, string>;
};
const didHost = new Map(Object.entries(providerMap.didHost));
const providerHosts = Object.keys(providerMap.perHost);

type Metric = { labels: Record<string, string>; value: number };
async function metric(name: string): Promise<Metric[]> {
  const texts = await Promise.all(sidecarUrls.map((url) =>
    fetch(`${url}/metrics`).then((r) => r.text()).catch(() => "")));
  const text = texts.join("\n");
  const out: Metric[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    const open = line.indexOf("{");
    const close = line.lastIndexOf("}");
    const labels: Record<string, string> = {};
    if (open >= 0 && close > open) {
      for (const m of line.slice(open + 1, close).matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[m[1]!] = m[2]!;
    }
    out.push({ labels, value: Number(line.slice((close >= 0 ? close : name.length) + 1).trim()) });
  }
  return out;
}
const byLabel = (rows: Metric[], label: string) =>
  rows.reduce<Record<string, number>>((acc, r) => {
    const k = r.labels[label] ?? "";
    acc[k] = (acc[k] ?? 0) + r.value;
    return acc;
  }, {});
const minus = (a: Record<string, number>, b: Record<string, number>) =>
  Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v - (b[k] ?? 0)]));

const kafka = new Kafka({ clientId: "tier23-at-providers", brokers, logLevel: logLevel.NOTHING });
const admin = kafka.admin();
await admin.connect();
const partitionHighs = async (topic: string) =>
  new Map((await admin.fetchTopicOffsets(topic)).map((p) => [p.partition, Number(p.high)]));

/** Read at.ingress.v1 between two offset snapshots. */
async function readIngress(from: Map<number, number>, to: Map<number, number>) {
  const remaining = new Map([...to].filter(([p, high]) => high > (from.get(p) ?? 0)));
  const events: Array<{ did: string; source: string; eventType: string; rev?: string; collection?: string; recovered?: boolean; admission?: string }> = [];
  if (remaining.size === 0) return events;
  const consumer = kafka.consumer({ groupId: `tier23-at-providers-${Date.now()}` });
  await consumer.connect();
  await consumer.subscribe({ topic: "at.ingress.v1", fromBeginning: true });
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => resolve(), 120_000);
    consumer.run({
      autoCommit: false,
      eachMessage: async ({ partition, message }) => {
        const high = remaining.get(partition);
        const offset = Number(message.offset);
        if (high === undefined) return;
        if (offset >= (from.get(partition) ?? 0) && offset < high) {
          try {
            const e = JSON.parse(message.value?.toString() ?? "{}");
            if (typeof e.did === "string" && typeof e.source === "string") {
              events.push({
                did: e.did,
                source: e.source,
                eventType: String(e.eventType),
                ...(typeof e.commit?.rev === "string" ? { rev: e.commit.rev } : {}),
                ...(typeof e.commit?.collection === "string" ? { collection: e.commit.collection } : {}),
                ...(e.recovered === true ? { recovered: true } : {}),
                ...(typeof e.admission === "string" ? { admission: e.admission } : {}),
              });
            }
          } catch {
            // not ours to judge here
          }
        }
        if (offset >= high - 1) {
          remaining.delete(partition);
          if (remaining.size === 0) {
            clearTimeout(deadline);
            resolve();
          }
        }
      },
    }).catch(reject);
  });
  await consumer.disconnect();
  return events;
}

async function describeHandle(host: string, did: string): Promise<string | null> {
  try {
    const url = new URL(`https://${host}/xrpc/com.atproto.repo.describeRepo`);
    url.searchParams.set("repo", did);
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = await res.json() as { handle?: unknown; handleIsCorrect?: unknown };
    return typeof body.handle === "string" && body.handleIsCorrect !== false ? body.handle.toLowerCase() : null;
  } catch {
    return null;
  }
}

async function providerDocs(dids: string[]): Promise<number> {
  if (dids.length === 0) return 0;
  await fetch(`${opensearchUrl}/${index}/_refresh`, { method: "POST" }).catch(() => undefined);
  let total = 0;
  for (let i = 0; i < dids.length; i += 1000) {
    const chunk = dids.slice(i, i + 1000);
    const res = await fetch(`${opensearchUrl}/${index}/_count`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: { bool: { filter: [{ term: { protocolPresence: "at" } }], should: [{ terms: { "at.did": chunk } }, { terms: { "author.did": chunk } }], minimum_should_match: 1 } },
      }),
    }).then((r) => r.json()).catch(() => null) as { count?: number } | null;
    total += res?.count ?? 0;
  }
  return total;
}

const CLK_TCK = 100;
function processTree(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      children.set(ppid, [...(children.get(ppid) ?? []), Number(entry)]);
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
/** CPU seconds and RSS of each sidecar process tree. */
function processUsage(): Array<{ cpuSeconds: number; rssMiB: number }> {
  return sidecarPids.map((root) => {
    let ticks = 0;
    let rssKiB = 0;
    for (const pid of processTree(root)) {
      try {
        const rest = readFileSync(`/proc/${pid}/stat`, "utf8");
        const fields = rest.slice(rest.lastIndexOf(")") + 2).split(" ");
        ticks += Number(fields[11]) + Number(fields[12]);
        rssKiB += Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
      } catch {
        // ignore
      }
    }
    return { cpuSeconds: ticks / CLK_TCK, rssMiB: Math.round(rssKiB / 1024) };
  });
}

const usageBefore = processUsage();
const before = {
  frames: byLabel(await metric("fedify_at_firehose_frames_total"), "source_host"),
  duplicates: byLabel(await metric("fedify_at_ingress_cross_source_duplicates_total"), "source_host"),
  ingress: await partitionHighs("at.ingress.v1"),
};
const begin = Date.now();
while (Date.now() - begin < windowMs) {
  await new Promise((r) => setTimeout(r, 30_000));
  const frames = byLabel(await metric("fedify_at_firehose_frames_total"), "source_host");
  console.log(JSON.stringify({ t: Math.round((Date.now() - begin) / 1000), framesBySource: minus(frames, before.frames) }));
}
// Several full relays at once can outrun the intake for a while. Give it time
// to work through what the window delivered, so events that arrived late in
// the window are counted, and report how far behind it was.
const intakeGroup = process.env["AT_EXTERNAL_FIREHOSE_CONSUMER_GROUP_ID"] ?? "fedify-sidecar-at-firehose-external";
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
const framesAtWindowEnd = byLabel(await metric("fedify_at_firehose_frames_total"), "source_host");
const windowSeconds = Math.round((Date.now() - begin) / 1000);
const usageAfter = processUsage();
const processes = usageAfter.map((u, i) => ({
  cpuCoresAverage: +((u.cpuSeconds - (usageBefore[i]?.cpuSeconds ?? 0)) / Math.max(1, windowSeconds)).toFixed(2),
  rssMiB: u.rssMiB,
}));
const lagAtWindowEnd = await intakeLag();
const catchUpBegin = Date.now();
const catchUpLimitMs = Number(process.env["TIER23_CATCH_UP_MS"] ?? 180_000);
let lagAfterCatchUp = lagAtWindowEnd;
while (lagAfterCatchUp > 1_000 && Date.now() - catchUpBegin < catchUpLimitMs) {
  await new Promise((r) => setTimeout(r, 10_000));
  lagAfterCatchUp = await intakeLag();
}
const catchUpSeconds = Math.round((Date.now() - catchUpBegin) / 1000);

const after = {
  frames: byLabel(await metric("fedify_at_firehose_frames_total"), "source_host"),
  duplicates: byLabel(await metric("fedify_at_ingress_cross_source_duplicates_total"), "source_host"),
  ingress: await partitionHighs("at.ingress.v1"),
  relevance: await metric("fedify_at_ingress_relevance_decisions_total"),
};
const events = await readIngress(before.ingress, after.ingress);
await admin.disconnect();

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return "unknown"; } };
// A commit with several operations is several events; count each commit
// (did, rev) once, so these numbers line up with the duplicate metric, which
// counts commit frames.
const firstDeliveredBySource: Record<string, number> = {};
const verifiedByProvider: Record<string, { events: number; commits: number; accounts: Set<string> }> = {};
const seenCommits = new Set<string>();
for (const e of events) {
  const provider = didHost.get(e.did) ?? "other (not a listed provider PDS)";
  const bucket = verifiedByProvider[provider] ??= { events: 0, commits: 0, accounts: new Set() };
  bucket.events++;
  bucket.accounts.add(e.did);
  if (e.eventType !== "#commit" || !e.rev) continue;
  const key = `${e.did} ${e.rev}`;
  if (seenCommits.has(key)) continue;
  seenCommits.add(key);
  bucket.commits++;
  const source = hostOf(e.source);
  firstDeliveredBySource[source] = (firstDeliveredBySource[source] ?? 0) + 1;
}
const framesInWindow = minus(framesAtWindowEnd, before.frames);
const duplicatesInWindow = minus(after.duplicates, before.duplicates);
// Commits from pinned repos that each source carried: the ones it delivered
// first plus the ones it delivered after another source.
const pinnedCommitsSeenBySource = Object.fromEntries(
  [...new Set([...Object.keys(framesInWindow), ...Object.keys(firstDeliveredBySource)])].map((s) => [
    s,
    { deliveredFirst: firstDeliveredBySource[s] ?? 0, alsoDeliveredAfterAnother: duplicatesInWindow[s] ?? 0 },
  ]),
);

// Handle domains of the accounts that were active on each provider PDS.
const handleDomains: Record<string, Record<string, number>> = {};
const sampleHandles: Record<string, string[]> = {};
for (const host of providerHosts) {
  const dids = [...(verifiedByProvider[host]?.accounts ?? [])].slice(0, handleLookupsPerProvider);
  const counts: Record<string, number> = {};
  const samples: string[] = [];
  for (let i = 0; i < dids.length; i += 8) {
    const handles = await Promise.all(dids.slice(i, i + 8).map((d) => describeHandle(host, d)));
    for (const h of handles) {
      if (!h) { counts["(unresolved)"] = (counts["(unresolved)"] ?? 0) + 1; continue; }
      const labels = h.split(".");
      const domain = labels.length > 2 ? labels.slice(1).join(".") : h;
      counts[domain] = (counts[domain] ?? 0) + 1;
      if (samples.length < 5 && !samples.includes(domain)) samples.push(domain);
    }
  }
  handleDomains[host] = counts;
  sampleHandles[host] = samples;
}

// standard.site long-form documents come in from every repo (not only
// pinned ones); report what arrived and what became searchable.
const standardSiteEvents = events.filter((e) => e.collection?.startsWith("site.standard."));
await fetch(`${opensearchUrl}/${index}/_refresh`, { method: "POST" }).catch(() => undefined);
const articleCount = await fetch(`${opensearchUrl}/${index}/_count`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: { term: { contentKind: "article" } } }),
}).then((r) => r.json()).then((b: { count?: number }) => b.count ?? 0).catch(() => -1);
const standardSite = {
  documentEvents: standardSiteEvents.filter((e) => e.collection === "site.standard.document").length,
  publicationEvents: standardSiteEvents.filter((e) => e.collection === "site.standard.publication").length,
  accounts: new Set(standardSiteEvents.map((e) => e.did)).size,
  articlesSearchable: articleCount,
};

const searchableByProvider: Record<string, number> = {};
for (const host of providerHosts) {
  searchableByProvider[host] = await providerDocs([...(verifiedByProvider[host]?.accounts ?? [])]);
}

const summary = {
  windowSeconds,
  sidecarProcesses: processes,
  framesPerSecond: +(Object.values(minus(framesAtWindowEnd, before.frames)).reduce((a, b) => a + b, 0) / Math.max(1, windowSeconds)).toFixed(1),
  // Verified events and duplicates are counted through the catch-up as well.
  pinnedReposByProvider: providerMap.perHost,
  framesBySource: framesInWindow,
  pinnedCommitsSeenBySource,
  intakeLagAtWindowEnd: lagAtWindowEnd,
  intakeLagAfterCatchUp: lagAfterCatchUp,
  catchUpSeconds,
  crossSourceDuplicates: Object.values(duplicatesInWindow).reduce((a, b) => a + b, 0),
  // Records a repo rebuild found written while we weren't listening (repos
  // pinned in phase 2 keep posting between phases), and the events marked so.
  recoveredRecords: (await metric("fedify_at_ingress_recovered_records_total")).reduce((sum, m) => sum + m.value, 0),
  recoveredEventsInWindow: events.filter((e) => e.recovered === true).length,
  // Conversation backfill: posts read from their authors' PDSes to complete
  // threads that replies from pinned repos belong to.
  threadBackfill: {
    posts: Object.fromEntries((await metric("fedify_at_thread_backfill_posts_total")).map((m) => [`${m.labels["route"]}:${m.labels["outcome"]}`, m.value])),
    passes: Object.fromEntries((await metric("fedify_at_thread_backfill_passes_total")).map((m) => [m.labels["outcome"], m.value])),
    eventsInWindow: events.filter((e) => e.admission === "thread_backfill").length,
  },
  verifiedByProvider: Object.fromEntries(Object.entries(verifiedByProvider).map(([k, v]) => [k, { events: v.events, commits: v.commits, accounts: v.accounts.size }])),
  handleDomainsOfActiveAccounts: handleDomains,
  providerPostsSearchable: searchableByProvider,
  standardSite,
  relevanceDecisionsSinceStart: Object.fromEntries(after.relevance.map((m) => [JSON.stringify(m.labels), m.value])),
};

const assertions: Record<string, boolean> = {};
for (const source of requiredSources) {
  assertions[`frames arrived from ${source}`] = (framesInWindow[source] ?? 0) > 0;
}
for (const provider of requiredProviders) {
  assertions[`verified events from accounts hosted on ${provider}`] = (verifiedByProvider[provider]?.events ?? 0) > 0;
}
// With the work shared between processes the intake must keep pace with
// every relay and PDS together.
{
  const framesInWindow = Object.values(minus(framesAtWindowEnd, before.frames)).reduce((x, y) => x + y, 0);
  assertions["intake keeps up with all sources together (lag at window end under 10% of frames)"] =
    lagAtWindowEnd >= 0 && lagAtWindowEnd <= Math.max(5_000, framesInWindow * 0.1);
}
assertions["verified events from accounts on a listed provider PDS"] =
  providerHosts.some((h) => (verifiedByProvider[h]?.events ?? 0) > 0);

const evidence = { version: 1, summary, assertions, ok: Object.values(assertions).every(Boolean) };
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence, null, 2));
process.exit(evidence.ok ? 0 : 1);
