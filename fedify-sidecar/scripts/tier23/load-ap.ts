/**
 * Tier 2+3 load phase, ActivityPub side. Runs only against the CI fixtures
 * (the peer server, the relay container and our sidecar on one runner).
 *
 * Ramps signed public Creates from the peer server and, at each step, records
 * where the posts land and how long the pipeline takes to drain:
 *   - generator: requests sent, 2xx, other statuses, shed sends, send latency
 *   - Tier 2: the inbound Redis stream's backlog, Stream2 and ap.firehose.v1
 *   - Tier 3: posts searchable in public-content-v1
 *   - the sidecar process tree's CPU and RSS
 * A step "holds" when at least 99% of sends are accepted and at least 99% of
 * them are searchable within the drain window. The ramp stops at the first
 * step that does not hold; that step and the one before it bracket the limit.
 *
 * Two paths:
 *   direct: peer -> sidecar shared inbox -> Stream2 -> firehose -> search
 *   relay:  peer -> Activity-Relay -> sidecar relay inbox -> fetch from origin
 *           (hydration, per-origin fetch budget) -> Stream2 -> search
 */
import { readFileSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import Redis from "ioredis";
import { Kafka, logLevel } from "kafkajs";
import { ensureRedpandaCompressionCodec } from "../../src/streams/kafka-compression.js";

const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const peerControl = env("PEER_CONTROL_URL", "http://127.0.0.1:18181");
const sharedInbox = env("SIDECAR_SHARED_INBOX", "https://sidecar.test/inbox");
const relayInbox = env("RELAY_INBOX", "https://relay.test/inbox");
const opensearchUrl = env("OPENSEARCH_URL", "http://127.0.0.1:19200");
const searchIndex = env("SEARCH_INDEX", "public-content-v1");
const brokers = env("REDPANDA_BROKERS", "127.0.0.1:19092").split(",");
const redisUrl = env("REDIS_URL", "redis://127.0.0.1:16379");
const sidecarPid = Number(env("SIDECAR_PID", "0"));
const stepSeconds = Number(env("TIER23_LOAD_STEP_SECONDS", "30"));
const drainSeconds = Number(env("TIER23_LOAD_DRAIN_SECONDS", "90"));
const directRates = env("TIER23_LOAD_DIRECT_RATES", "10,25,50,100,200,400").split(",").map(Number);
const relayRates = env("TIER23_LOAD_RELAY_RATES", "1,2,4,8").split(",").map(Number);
const runId = env("TIER23_MARKER", `load-${Date.now()}`).replace(/[^a-zA-Z0-9]/g, "");
const outputPath = env("TIER23_LOAD_OUTPUT", "tier23-load.json");
const inboundStream = env("INBOUND_STREAM", "ap:queue:inbound:v1");

ensureRedpandaCompressionCodec();
const kafka = new Kafka({ clientId: "tier23-load", brokers, logLevel: logLevel.NOTHING });
const admin = kafka.admin();
await admin.connect();
const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
await redis.connect();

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
function cpuAndRss(): { cpuSeconds: number; rssMiB: number } {
  if (!sidecarPid) return { cpuSeconds: 0, rssMiB: 0 };
  let ticks = 0;
  let rssKiB = 0;
  for (const pid of processTree(sidecarPid)) {
    try {
      const fields = readFileSync(`/proc/${pid}/stat`, "utf8");
      const rest = fields.slice(fields.lastIndexOf(")") + 2).split(" ");
      ticks += Number(rest[11]) + Number(rest[12]);
      rssKiB += Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1] ?? 0);
    } catch {
      // ignore
    }
  }
  return { cpuSeconds: ticks / CLK_TCK, rssMiB: Math.round(rssKiB / 1024) };
}

async function topicHigh(topic: string): Promise<number> {
  try {
    return (await admin.fetchTopicOffsets(topic)).reduce((n, p) => n + Number(p.high), 0);
  } catch {
    return -1;
  }
}

/** Entries waiting in or claimed from the inbound stream (lag + pending). */
async function inboundBacklog(): Promise<number> {
  try {
    const groups = (await redis.call("XINFO", "GROUPS", inboundStream)) as unknown[][];
    let backlog = 0;
    for (const group of groups) {
      const fields = new Map<string, unknown>();
      for (let i = 0; i + 1 < group.length; i += 2) fields.set(String(group[i]), group[i + 1]);
      backlog += Number(fields.get("pending") ?? 0) + Number(fields.get("lag") ?? 0);
    }
    return backlog;
  } catch {
    return -1;
  }
}

async function searchCount(term: string): Promise<number> {
  await fetch(`${opensearchUrl}/${searchIndex}/_refresh`, { method: "POST" }).catch(() => undefined);
  const res = await fetch(`${opensearchUrl}/${searchIndex}/_count`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: { query_string: { query: `"${term}"` } } }),
  }).then((r) => r.json()).catch(() => null) as { count?: number } | null;
  return res?.count ?? 0;
}

type Blast = {
  requested: number; sent: number; ok: number; shed: number;
  statuses: Record<string, number>;
  sendMs: { p50: number | null; p95: number | null; p99: number | null; max: number | null };
  elapsedSeconds: number;
};

async function step(path: "direct" | "relay", rate: number) {
  const marker = `${runId}${path}r${rate}`;
  const inbox = path === "direct" ? sharedInbox : relayInbox;
  const before = {
    stream2: await topicHigh("ap.stream2.remote-public.v1"),
    firehose: await topicHigh("ap.firehose.v1"),
    proc: cpuAndRss(),
  };
  const begin = Date.now();
  let peakBacklog = 0;
  const sampler = setInterval(() => {
    void inboundBacklog().then((b) => { peakBacklog = Math.max(peakBacklog, b); });
  }, 2_000);
  const blast = await fetch(`${peerControl}/control/blast`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ inbox, ratePerSecond: rate, seconds: stepSeconds, marker }),
  }).then((r) => r.json()) as Blast;
  const sendEnd = Date.now();

  // Drain: wait until every accepted post is searchable, or the window ends.
  let searchable = 0;
  let drainedAt: number | null = null;
  while (Date.now() - sendEnd < drainSeconds * 1000) {
    searchable = await searchCount(marker);
    if (searchable >= blast.ok) {
      drainedAt = Date.now();
      break;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  clearInterval(sampler);
  const after = {
    stream2: await topicHigh("ap.stream2.remote-public.v1"),
    firehose: await topicHigh("ap.firehose.v1"),
    proc: cpuAndRss(),
    backlog: await inboundBacklog(),
  };
  const wall = ((drainedAt ?? Date.now()) - begin) / 1000;
  const acceptedRatio = blast.requested ? blast.ok / blast.requested : 0;
  const searchableRatio = blast.ok ? searchable / blast.ok : 0;
  const result = {
    path,
    targetPerSecond: rate,
    generator: blast,
    acceptedRatio: +acceptedRatio.toFixed(4),
    stream2Events: after.stream2 - before.stream2,
    firehoseEvents: after.firehose - before.firehose,
    searchable,
    searchableRatio: +searchableRatio.toFixed(4),
    drainSecondsAfterSending: drainedAt ? +((drainedAt - sendEnd) / 1000).toFixed(1) : null,
    endToEndPerSecond: +(searchable / wall).toFixed(1),
    peakInboundBacklog: peakBacklog,
    inboundBacklogAtEnd: after.backlog,
    sidecarCpuCoresAverage: +((after.proc.cpuSeconds - before.proc.cpuSeconds) / wall).toFixed(2),
    sidecarRssMiB: after.proc.rssMiB,
    holds: acceptedRatio >= 0.99 && searchableRatio >= 0.99,
  };
  console.log(JSON.stringify(result));
  return result;
}

const results: Array<Awaited<ReturnType<typeof step>>> = [];
for (const [path, rates] of [["direct", directRates], ["relay", relayRates]] as const) {
  for (const rate of rates) {
    const result = await step(path, rate);
    results.push(result);
    if (!result.holds) break;
    // Let queues settle between steps so one step's tail doesn't land in the next.
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

const summarise = (path: "direct" | "relay") => {
  const steps = results.filter((r) => r.path === path);
  const held = steps.filter((r) => r.holds);
  const firstFail = steps.find((r) => !r.holds) ?? null;
  return {
    highestHeldPerSecond: held.length ? held[held.length - 1]!.targetPerSecond : null,
    firstFailedPerSecond: firstFail?.targetPerSecond ?? null,
    bestEndToEndPerSecond: Math.max(0, ...steps.map((r) => r.endToEndPerSecond)),
  };
};
const evidence = { version: 1, stepSeconds, drainSeconds, summary: { direct: summarise("direct"), relay: summarise("relay") }, steps: results };
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`);
console.log(JSON.stringify(evidence.summary, null, 2));
await admin.disconnect();
await redis.quit().catch(() => undefined);
// A load phase reports limits; it does not fail the job.
process.exit(0);
