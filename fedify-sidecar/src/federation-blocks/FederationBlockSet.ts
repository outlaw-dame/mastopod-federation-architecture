/**
 * The server-wide set of blocked and limited servers, compiled for lookups in memory.
 *
 * Severities, most severe first:
 *   suspend  nothing is accepted from the server, nothing is sent or fetched there, its media is not fetched
 *   silence  "limit": posts reach people who follow its accounts, but stay out of public feeds, search,
 *            relays, discovery and suggestions
 *
 * A block covers the domain and every subdomain, as in Mastodon, except for shared hosting domains (a block
 * on repl.co must not cut every app hosted under it) which match only the exact host. The allow list always
 * wins and also covers subdomains. Lookups walk the host's parent domains: at most ~10 Map reads.
 */

export type BlockSeverity = "suspend" | "silence";

export interface CompiledBlockEntry {
  domain: string;
  severity: BlockSeverity;
  rejectMedia: boolean;
  /** Source ids that list the domain ("manual" for an admin's own block). */
  sources: string[];
  exactOnly: boolean;
}

export interface BlockMatch {
  /** The listed domain that matched (the host itself or a parent of it). */
  domain: string;
  severity: BlockSeverity;
  rejectMedia: boolean;
  sources: string[];
}

export interface CompiledBlockSnapshot {
  version: number;
  compiledAt: string;
  entries: CompiledBlockEntry[];
  /** Hosts that are never blocked by a list (their subdomains included). */
  allow: string[];
  /**
   * Set on snapshots compiled once the first report window's relationship review was due. Readers enforce the
   * lists only from such a snapshot, so the review and the entries it held take effect together.
   */
  reviewed?: boolean;
}

export function hostOf(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    return host || null;
  } catch {
    return null;
  }
}

/** The host itself, then each parent domain with at least two labels. */
function suffixesOf(host: string): string[] {
  const labels = host.split(".");
  const out: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) out.push(labels.slice(i).join("."));
  return out.length > 0 ? out : [host];
}

export class FederationBlockSet {
  readonly version: number;
  readonly compiledAt: string;
  private readonly entries: Map<string, CompiledBlockEntry>;
  private readonly allow: Set<string>;

  constructor(snapshot: CompiledBlockSnapshot) {
    this.version = snapshot.version;
    this.compiledAt = snapshot.compiledAt;
    this.entries = new Map(snapshot.entries.map((entry) => [entry.domain, entry]));
    this.allow = new Set(snapshot.allow.map((host) => host.toLowerCase()));
  }

  static empty(): FederationBlockSet {
    return new FederationBlockSet({ version: 0, compiledAt: new Date(0).toISOString(), entries: [], allow: [] });
  }

  get size(): number {
    return this.entries.size;
  }

  isAllowed(host: string): boolean {
    const normalized = host.toLowerCase().replace(/\.$/, "");
    return suffixesOf(normalized).some((suffix) => this.allow.has(suffix));
  }

  /**
   * The block that covers this host, or null. Accepts a hostname or a URL. Every entry that covers the host
   * counts (the host itself and each parent domain), so a parent's suspension is never weakened by a child's
   * lighter entry: the strongest severity and any media restriction win. With manualOnly, only blocks an
   * admin made by hand count.
   */
  match(hostOrUrl: string, options: { manualOnly?: boolean } = {}): BlockMatch | null {
    if (this.entries.size === 0) return null;
    const host = hostOrUrl.includes("/") || hostOrUrl.includes(":") ? hostOf(hostOrUrl) : hostOrUrl.toLowerCase().replace(/\.$/, "");
    if (!host) return null;
    const suffixes = suffixesOf(host);
    if (suffixes.some((suffix) => this.allow.has(suffix))) return null;
    let result: BlockMatch | null = null;
    for (const suffix of suffixes) {
      const entry = this.entries.get(suffix);
      if (!entry) continue;
      if (entry.exactOnly && suffix !== host) continue;
      if (options.manualOnly && !entry.sources.includes("manual")) continue;
      if (!result) {
        result = { domain: entry.domain, severity: entry.severity, rejectMedia: entry.rejectMedia, sources: [...entry.sources] };
        continue;
      }
      if (entry.severity === "suspend" && result.severity !== "suspend") {
        result.severity = "suspend";
        result.domain = entry.domain;
      }
      result.rejectMedia = result.rejectMedia || entry.rejectMedia;
      for (const source of entry.sources) if (!result.sources.includes(source)) result.sources.push(source);
    }
    return result;
  }

  /** True when a host under this domain is on the allow list: a block on the domain then has exceptions. */
  hasAllowedSubdomain(domain: string): boolean {
    const suffix = `.${domain.toLowerCase()}`;
    for (const host of this.allow) if (host.endsWith(suffix)) return true;
    return false;
  }

  list(): CompiledBlockEntry[] {
    return [...this.entries.values()].sort((left, right) => left.domain.localeCompare(right.domain));
  }

  toSnapshot(): CompiledBlockSnapshot {
    return { version: this.version, compiledAt: this.compiledAt, entries: this.list(), allow: [...this.allow].sort() };
  }
}
