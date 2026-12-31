/**
 * One-shot, bounded, read-only diagnostics. Run from an authorized private
 * network with the exact role URL in VALKEY_DIAGNOSTIC_URL. Never prints keys,
 * values, URLs, credentials, group names, consumer names, or raw INFO text.
 */
import { createClient } from "redis";
import { pathToFileURL } from "node:url";

const databases = { cache: 0, bull: 1, oidc: 2, general: 3, federation: 4, media: 5 } as const;
type Role = keyof typeof databases;
export type ReadCommand = (args: string[]) => Promise<unknown>;
type LaneKind = "work" | "dlq" | "retry" | "payload" | "terminal_metadata";
type Lane = { label: string; key: string; kind: LaneKind };

function federationLanes(): Lane[] {
  const names = [
    ["inbound","INBOUND_STREAM_KEY","DLQ_INBOUND_STREAM_KEY","inbound"],
    ["outbound","OUTBOUND_STREAM_KEY","DLQ_OUTBOUND_STREAM_KEY","outbound"],
    ["outbox_intent","OUTBOX_INTENT_STREAM_KEY","DLQ_OUTBOX_INTENT_STREAM_KEY","outbox-intent"],
    ["origin_reconcile","ORIGIN_RECONCILE_STREAM_KEY","DLQ_ORIGIN_RECONCILE_STREAM_KEY","origin-reconcile"],
  ] as const;
  const lanes: Lane[] = [];
  for (const [label, env, dlqEnv, slug] of names) {
    const key = process.env[env] || "ap:queue:" + slug + ":v1";
    lanes.push({ label, key, kind: "work" }, { label: label + "_dlq", key: process.env[dlqEnv] || "ap:queue:dlq:" + slug + ":v1", kind: "dlq" });
    if (label === "outbound" || label === "outbox_intent") {
      lanes.push({ label: label + "_delayed", key: key + ":delayed:v1", kind: "retry" },
        { label: label + "_delayed_payload", key: key + ":delayed-payload:v1", kind: "payload" });
    }
  }
  return lanes;
}
function mediaLanes(): Lane[] {
  const lanes: Lane[] = [];
  for (const slug of ["ingest","fetch","process:image","process:video","rendition:video","finalize"]) {
    const key = "media:" + slug;
    lanes.push({ label: slug, key, kind: "work" }, { label: slug + "_retry", key: key + ":retry", kind: "retry" },
      // A terminal marker describes an already-pending source entry, not a
      // second job. Its allocated bytes are separate; do not add its count
      // to the stream backlog or PEL count.
      { label: slug + "_pending_terminal", key: key + ":pending-terminal", kind: "terminal_metadata" });
  }
  lanes.push({ label: "media_dlq", key: "media:dlq", kind: "dlq" });
  return lanes;
}
const infoFields = {
  memory: ["used_memory","used_memory_rss","used_memory_peak","used_memory_dataset","maxmemory","mem_fragmentation_ratio","mem_not_counted_for_evict"],
  persistence: ["aof_enabled","aof_rewrite_in_progress","aof_current_size","aof_base_size","aof_last_cow_size","rdb_last_cow_size","current_cow_size","current_cow_peak"],
  stats: ["evicted_keys","expired_keys","rejected_connections","total_error_replies","keyspace_hits","keyspace_misses"],
} as const;
const numeric = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "" || (typeof value !== "number" && typeof value !== "string")) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
function fields(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {};
  const output: Record<string, unknown> = Object.create(null);
  for (let i = 0; i + 1 < value.length; i += 2) if (typeof value[i] === "string") output[value[i]] = value[i+1];
  return output;
}
function infoSection(raw: unknown, allow: readonly string[]) {
  const output: Record<string, number | null> = Object.fromEntries(allow.map(key => [key, null]));
  if (typeof raw !== "string") return { available: false, fields: output };
  for (const line of raw.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    if (allow.includes(key)) output[key] = numeric(line.slice(colon + 1));
  }
  return { available: true, fields: output };
}

/** All calls are bounded: INFO sections, fixed known lanes, at most 3 SCAN
 * batches / 64 sampled keys, MEMORY USAGE sampling 5, 1 pending entry per group
 * (at most 4 groups per lane). Null never means zero or healthy. */
export async function observeValkeyCapacity(read: ReadCommand, role: Role) {
  let failures = 0;
  const safe = async (args: string[]) => {
    try { return await read(args); } catch { failures++; return null; }
  };
  const persistenceRaw = await safe(["INFO","persistence"]);
  const status = (key: string) => typeof persistenceRaw === "string" ?
    (new RegExp("(?:^|\\n)" + key + ":(ok|err)(?:\\r?\\n|$)").exec(persistenceRaw)?.[1] ?? null) : null;
  const info = {
    memory: infoSection(await safe(["INFO","memory"]), infoFields.memory),
    persistence: { ...infoSection(persistenceRaw, infoFields.persistence),
      lastAofRewriteStatus: status("aof_last_bgrewrite_status"), lastRdbSaveStatus: status("rdb_last_bgsave_status") },
    stats: infoSection(await safe(["INFO","stats"]), infoFields.stats),
  };
  const errorStats = await safe(["INFO","errorstats"]);
  const oom = typeof errorStats === "string" ? numeric(/(?:^|\n)errorstat_OOM:count=(\d+)/.exec(errorStats)?.[1] ?? 0) : null;
  const dbKeys = numeric(await safe(["DBSIZE"]));
  const known = role === "federation" ? federationLanes() : role === "media" ? mediaLanes() : [];
  const lanes = [];
  for (const lane of known) {
    const type = await safe(["TYPE",lane.key]);
    const memoryBytes = type === "none" ? 0 : numeric(await safe(["MEMORY","USAGE",lane.key,"SAMPLES","5"]));
    const countCommand = lane.kind === "retry" ? "ZCARD" : (lane.kind === "payload" || lane.kind === "terminal_metadata") ? "HLEN" : "XLEN";
    const count = type === "none" ? 0 : numeric(await safe([countCommand,lane.key]));
    let groups: null | { pending: number | null; lag: number | null; oldestIdAgeMs: number | null; oldestIdIdleMs: number | null }[] = null;
    let groupCount: number | null = null;
    if (lane.kind === "work" && type === "stream") {
      const raw = await safe(["XINFO","GROUPS",lane.key]);
      if (Array.isArray(raw)) {
        groupCount = raw.length;
        groups = [];
        for (const item of raw.slice(0,4)) {
          const group = fields(item);
          const name = group.name;
          const oldest = typeof name === "string" ? await safe(["XPENDING",lane.key,name,"-","+","1"]) : null;
          const first = Array.isArray(oldest) && Array.isArray(oldest[0]) ? oldest[0] : [];
          const time = typeof first[0] === "string" ? numeric(first[0].split("-")[0]) : null;
          groups.push({ pending: numeric(group.pending), lag: numeric(group.lag),
            oldestIdAgeMs: time === null ? null : Math.max(0, Date.now() - time), oldestIdIdleMs: numeric(first[2]) });
        }
      }
    }
    lanes.push({ lane: lane.label, kind: lane.kind, exists: typeof type === "string" ? type !== "none" : null,
      count, memoryBytes, groupCount, groups });
  }

  // This is a deterministic bounded SCAN specimen, not a statistically
  // representative sample or extrapolation to all DB keys.
  const seen = new Set<string>();
  const sampleByType: Record<string, { keys: number; bytesAvailable: number; sumSampledBytes: number }> = Object.create(null);
  let cursor = "0", scanRounds = 0, complete = false;
  do {
    scanRounds++;
    const result = await safe(["SCAN",cursor,"COUNT","32"]);
    if (!Array.isArray(result) || !Array.isArray(result[1])) break;
    cursor = String(result[0]);
    for (const key of result[1]) {
      if (typeof key !== "string" || seen.has(key) || seen.size >= 64) continue;
      seen.add(key);
      const rawType = await safe(["TYPE",key]);
      const type = typeof rawType === "string" && ["string","hash","list","set","zset","stream","none"].includes(rawType) ? rawType : "other";
      const entry = sampleByType[type] ??= { keys: 0, bytesAvailable: 0, sumSampledBytes: 0 };
      entry.keys++;
      const bytes = numeric(await safe(["MEMORY","USAGE",key,"SAMPLES","5"]));
      if (bytes !== null) { entry.bytesAvailable++; entry.sumSampledBytes += bytes; }
    }
    if (cursor === "0") { complete = seen.size < 64; break; }
  } while (scanRounds < 3 && seen.size < 64);
  return { role, logicalDatabase: databases[role], globalInfo: info, oomReplies: oom, databaseKeys: dbKeys, lanes,
    sample: { iterations: scanRounds, keys: seen.size, scanComplete: complete, byType: sampleByType, extrapolated: false },
    failedReads: failures };
}

async function main() {
  const role = process.argv[2] as Role;
  const raw = process.env.VALKEY_DIAGNOSTIC_URL;
  if (!Object.hasOwn(databases, role) || !raw) throw Error("Explicit role and diagnostic URL required");
  const url = new URL(raw);
  if (!["redis:","rediss:"].includes(url.protocol) || url.search || url.hash ||
      (url.pathname !== "/" + databases[role] && !(databases[role] === 0 && ["","/"].includes(url.pathname)))) {
    throw Error("URL must select the exact documented logical database");
  }
  const client = createClient({ url: raw, disableOfflineQueue: true, socket: { connectTimeout: 5000, reconnectStrategy: false } });
  client.on("error", () => undefined);
  // No command retries or hung observer; force-close only this client.
  const timer = setTimeout(() => { if (client.isOpen) client.destroy(); }, 15_000);
  try {
    await client.connect();
    console.log(JSON.stringify(await observeValkeyCapacity(args => client.sendCommand(args), role)));
  } finally {
    clearTimeout(timer);
    if (client.isOpen) client.destroy();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("Capacity observation unavailable; check authorized URL and role."); process.exitCode = 1; });
}
