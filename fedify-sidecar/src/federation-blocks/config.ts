/**
 * Settings for server-wide block lists.
 *
 *   FEDERATION_BLOCKLISTS                    enforce (default) | report (never enforce) | off
 *   FEDERATION_BLOCKLISTS_REPORT_WINDOW_MINUTES  the first refresh only reports for this long (default 30)
 *   FEDERATION_BLOCKLISTS_REFRESH_HOURS      how often the lists are read again (default 6)
 *   FEDERATION_BLOCKLIST_SOURCES             JSON array replacing the default sources:
 *                                            [{"id":"…","url":"https://…","severity":"suspend"|"silence"}]
 *                                            ("mode":"report" on a source only counts what it would block)
 *   FEDERATION_BLOCKLIST_OLIPHANT_TIER0      the kept copy of Oliphant's retired tier 0 list:
 *                                            report (default) | suspend | silence | off
 *   FEDERATION_BLOCKLIST_ALLOW               extra hosts never blocked by a list, comma separated
 *   FEDERATION_BLOCKLIST_EXACT_ONLY          extra shared-hosting domains blocked on the exact host only
 */
import type { BlockSeverity } from "./FederationBlockSet.js";
import { blockListHostname } from "./mastodonCsv.js";
import { OLIPHANT_TIER0_DOMAINS } from "./oliphantTier0.js";

export type FederationBlocklistMode = "enforce" | "report" | "off";

export interface BlockListSource {
  id: string;
  /** Who publishes the list, for the admin view. */
  name: string;
  url: string;
  /** The severity this server applies to every domain on the list. */
  severity: BlockSeverity;
  /** report: what it would block is counted and nothing is blocked because of it. */
  mode?: "enforce" | "report";
  /** A list kept in this code instead of read from `url`. */
  domains?: readonly string[];
}

/**
 * IFTAS lists, read as machine-readable CSV from IFTAS's own published sheets
 * (https://about.iftas.org/library/denylist-resources/).
 */
export const DEFAULT_BLOCK_LIST_SOURCES: readonly BlockListSource[] = [
  {
    id: "iftas-dni",
    name: "IFTAS Do Not Interact",
    url: "https://docs.google.com/spreadsheets/d/1ZdYPSmQH0rO4K9Pp1AmbRu9G1kFnmjuj0X-4bZ4x3hI/gviz/tq?tqx=out:csv&gid=0&range=A:F",
    severity: "suspend",
  },
  {
    id: "iftas-aud",
    name: "IFTAS Abandoned and Unmanaged Domains",
    url: "https://docs.google.com/spreadsheets/d/1GncL-pWPqadit7MvWqm4mxpX-hZ77HrLpAU2K63F29c/gviz/tq?tqx=out:csv&gid=0&range=A:F",
    severity: "suspend",
  },
  {
    id: "iftas-cariad-66",
    name: "IFTAS CARIAD 66% consensus",
    url: "https://docs.google.com/spreadsheets/d/1gcSZUJ76p3gpiKpfNsBerfybmnlHtPVJr6s3GMtcfKk/gviz/tq?tqx=out:csv&gid=0&range=A:F",
    severity: "silence",
  },
];

/** Never blocked by a list: chosen by the provider (Dec 21, 2026), plus Bridgy Fed's bridges. */
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = [
  "threads.net",
  "mostr.pub",
  "minds.com",
  "gleasonator.com",
  "mastodon.la",
  "mstdn.jp",
  "brid.gy",
];

/** Shared hosting: a listed one blocks only that exact host, never every app hosted under it. */
export const DEFAULT_EXACT_ONLY_DOMAINS: readonly string[] = ["repl.co", "hf.space", "mooo.com", "workers.dev", "ignorelist.com"];

/** Oliphant's retired tier 0 list, as the operator set it; null when it is off. */
function oliphantTier0(value: string | undefined): BlockListSource | null {
  const choice = (value ?? "").trim().toLowerCase() || "report";
  if (choice === "off" || choice === "false") return null;
  if (choice !== "report" && choice !== "suspend" && choice !== "silence") {
    throw new Error("FEDERATION_BLOCKLIST_OLIPHANT_TIER0 must be report, suspend, silence or off");
  }
  return {
    id: "oliphant-tier0",
    name: "Oliphant unified tier 0 (retired April 2026, kept copy)",
    url: "https://codeberg.org/oliphant/blocklists",
    severity: choice === "silence" ? "silence" : "suspend",
    mode: choice === "report" ? "report" : "enforce",
    domains: OLIPHANT_TIER0_DOMAINS,
  };
}

export interface FederationBlocklistConfig {
  mode: FederationBlocklistMode;
  reportWindowMs: number;
  refreshIntervalMs: number;
  sources: BlockListSource[];
  allow: string[];
  exactOnly: string[];
}

function hostList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => blockListHostname(item))
    .filter((item): item is string => item !== null);
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function parseBlockListSources(value: string | undefined): BlockListSource[] {
  if (!value || !value.trim()) return DEFAULT_BLOCK_LIST_SOURCES.map((source) => ({ ...source }));
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error("FEDERATION_BLOCKLIST_SOURCES must be a JSON array");
  const ids = new Set<string>();
  return parsed.map((raw, index) => {
    const item = raw as Partial<BlockListSource>;
    if (typeof item.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(item.id) || ids.has(item.id)) {
      throw new Error(`FEDERATION_BLOCKLIST_SOURCES[${index}].id must be a unique lowercase id`);
    }
    ids.add(item.id);
    if (typeof item.url !== "string" || new URL(item.url).protocol !== "https:") {
      throw new Error(`FEDERATION_BLOCKLIST_SOURCES[${index}].url must be an https URL`);
    }
    if (item.severity !== "suspend" && item.severity !== "silence") {
      throw new Error(`FEDERATION_BLOCKLIST_SOURCES[${index}].severity must be suspend or silence`);
    }
    if (item.mode !== undefined && item.mode !== "enforce" && item.mode !== "report") {
      throw new Error(`FEDERATION_BLOCKLIST_SOURCES[${index}].mode must be enforce or report`);
    }
    return {
      id: item.id, name: typeof item.name === "string" ? item.name : item.id, url: item.url, severity: item.severity,
      ...(item.mode ? { mode: item.mode } : {}),
    };
  });
}

export function resolveFederationBlocklistConfig(env: NodeJS.ProcessEnv): FederationBlocklistConfig {
  const rawMode = (env["FEDERATION_BLOCKLISTS"] ?? "").trim().toLowerCase();
  const mode: FederationBlocklistMode =
    rawMode === "off" || rawMode === "false" ? "off" : rawMode === "report" ? "report" : "enforce";
  const sources = parseBlockListSources(env["FEDERATION_BLOCKLIST_SOURCES"]);
  const kept = oliphantTier0(env["FEDERATION_BLOCKLIST_OLIPHANT_TIER0"]);
  return {
    mode,
    reportWindowMs: positiveNumber(env["FEDERATION_BLOCKLISTS_REPORT_WINDOW_MINUTES"], 30) * 60_000,
    refreshIntervalMs: Math.max(15 * 60_000, positiveNumber(env["FEDERATION_BLOCKLISTS_REFRESH_HOURS"], 6) * 3_600_000),
    sources: kept && !sources.some((source) => source.id === kept.id) ? [...sources, kept] : sources,
    allow: [...new Set([...DEFAULT_ALLOWED_HOSTS, ...hostList(env["FEDERATION_BLOCKLIST_ALLOW"])])],
    exactOnly: [...new Set([...DEFAULT_EXACT_ONLY_DOMAINS, ...hostList(env["FEDERATION_BLOCKLIST_EXACT_ONLY"])])],
  };
}
