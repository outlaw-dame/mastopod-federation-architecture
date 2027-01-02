/**
 * FederationBlockService: subscribes to server block lists and publishes one compiled block set that every
 * sidecar process (and the media pipeline) reads.
 *
 * Refresh (every 6 h by default, one process at a time through a Redis lock):
 *   1. read each list over HTTPS (size and row caps, conditional request when the list gave an ETag);
 *   2. a list that fails to download or parse, or would shrink by more than half, keeps its last good copy;
 *   3. merge: the most severe source wins, manual blocks override lists, the allow list always wins,
 *      shared hosting domains match their exact host only;
 *   4. a new block on a server we already have a relationship with (we deliver there, or a relay feed we
 *      follow is for it) is held for review instead of applied;
 *   5. the compiled snapshot is written with a new version; every process polls the version and reloads.
 *
 * The very first successful refresh starts a report window (30 min by default): matches are counted as
 * "would block" and listed in the admin report, then enforcement starts by itself.
 */
import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { logger } from "../utils/logger.js";
import type { BlockListSource, FederationBlocklistConfig } from "./config.js";
import {
  FederationBlockSet,
  type BlockMatch,
  type BlockSeverity,
  type CompiledBlockEntry,
  type CompiledBlockSnapshot,
} from "./FederationBlockSet.js";
import { blockListHostname, parseMastodonBlockList, type ParsedBlockRow } from "./mastodonCsv.js";
import { installFederationBlockSet, isFederationSuspended, type BlockCheckPoint } from "./active.js";

export const FEDERATION_BLOCKS_PREFIX = "federation:blocks:v1";
export const FEDERATION_PEERS_KEY = "federation:peers:v1";
/** The compiled snapshot other services read (the media pipeline). */
export const FEDERATION_BLOCKS_SNAPSHOT_KEY = `${FEDERATION_BLOCKS_PREFIX}:snapshot`;
export const FEDERATION_BLOCKS_VERSION_KEY = `${FEDERATION_BLOCKS_PREFIX}:version`;
export const FEDERATION_BLOCKS_ENFORCE_AFTER_KEY = `${FEDERATION_BLOCKS_PREFIX}:enforce-after`;
/** enforce | report | off, as the sidecar runs: the media pipeline follows it. */
export const FEDERATION_BLOCKS_MODE_KEY = `${FEDERATION_BLOCKS_PREFIX}:mode`;

const KEYS = {
  source: (id: string) => `${FEDERATION_BLOCKS_PREFIX}:source:${id}`,
  manual: `${FEDERATION_BLOCKS_PREFIX}:manual`,
  allow: `${FEDERATION_BLOCKS_PREFIX}:allow`,
  held: `${FEDERATION_BLOCKS_PREFIX}:held`,
  approved: `${FEDERATION_BLOCKS_PREFIX}:approved`,
  /** Domain -> severity of each block actually enforced by the last compile (not during a report window). */
  inForce: `${FEDERATION_BLOCKS_PREFIX}:in-force`,
  /** Set by the first compile that recorded what is in force: the report window's review has run. */
  windowReviewed: `${FEDERATION_BLOCKS_PREFIX}:window-reviewed`,
  hits: `${FEDERATION_BLOCKS_PREFIX}:hits`,
  lock: `${FEDERATION_BLOCKS_PREFIX}:refresh-lock`,
  /** Fingerprint of the settings the last refresh compiled with. */
  configured: `${FEDERATION_BLOCKS_PREFIX}:configured`,
  lastRefresh: `${FEDERATION_BLOCKS_PREFIX}:last-refresh`,
};

const MAX_LIST_BYTES = 4 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const PEER_WINDOW_MS = 90 * 24 * 3_600_000;
const PEER_NOTE_INTERVAL_MS = 3_600_000;
const VERSION_POLL_MS = 30_000;
const HIT_FLUSH_MS = 60_000;
const LOCK_TTL_MS = 5 * 60_000;
/** A list that loses more than this share of its rows in one refresh keeps its last good copy. */
const MAX_SHRINK_RATIO = 0.5;
const SHRINK_GUARD_MIN_ROWS = 20;
/** A list not read for this long is reported: its publisher may have moved it. */
const MAX_LIST_AGE_MS = 3 * 24 * 3_600_000;
const BOOTSTRAP_OUTBOUND_SCAN = 20_000;
/** The report window's end recompiles this long before enforcement, with the relationships seen during it. */
const REVIEW_FAILSAFE_MS = 10 * 60_000;

export type BlockRedis = Pick<
  Redis,
  | "get"
  | "set"
  | "del"
  | "incr"
  | "hgetall"
  | "hset"
  | "hdel"
  | "hincrby"
  | "smembers"
  | "sadd"
  | "srem"
  | "zadd"
  | "zrangebyscore"
  | "zremrangebyscore"
  | "xrevrange"
>;

export interface StoredSourceState {
  id: string;
  rows: ParsedBlockRow[];
  fetchedAt?: string;
  lastAttemptAt?: string;
  lastError?: string;
  etag?: string;
  lastModified?: string;
  skipped?: number;
}

export interface ManualBlock {
  severity: BlockSeverity;
  reason?: string;
  at: string;
}

export interface HeldBlock {
  domain: string;
  severity: BlockSeverity;
  sources: string[];
  /** The servers we have a relationship with that this block would cut. */
  relationships: string[];
  heldAt: string;
}

export interface RefreshResult {
  ran: boolean;
  version?: number;
  sources: Array<{ id: string; ok: boolean; rows: number; error?: string; kept?: boolean }>;
  counts?: { suspend: number; silence: number; held: number };
  newlyHeld?: string[];
}

export interface FederationBlockServiceOptions {
  redis: BlockRedis;
  config: FederationBlocklistConfig;
  /** Hosts that are this provider's own, its relay actors and the like: never blocked. */
  ownHosts: string[];
  /** Hosts whose posts we read through relay feeds we follow: a block on them is held for review. */
  relayFeedHosts?: string[];
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** The outbound Redis streams (pending work, dead letters), scanned once on the first refresh. */
  outboundStreamKey?: string;
  outboundDlqStreamKey?: string;
}

function isoNow(now: () => number): string {
  return new Date(now()).toISOString();
}

function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/** True when the host is the listed domain or one of its subdomains. */
function coveredBy(host: string, domain: string, exactOnly: boolean): boolean {
  return host === domain || (!exactOnly && host.endsWith(`.${domain}`));
}

async function readCapped(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error(`List is larger than ${maxBytes} bytes`);
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`List is larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

export class FederationBlockService {
  private readonly redis: BlockRedis;
  private readonly config: FederationBlocklistConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly ownHosts: string[];
  private readonly relayFeedHosts: string[];
  private readonly outboundStreamKeys: string[];
  private reviewTimer: NodeJS.Timeout | null = null;
  /** The report window's relationship review has run (read from Redis, shared by every process). */
  private windowReviewed = false;
  private current = FederationBlockSet.empty();
  private enforceAfterMs: number | null = null;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly pendingHits = new Map<string, number>();
  private readonly peerNotedAt = new Map<string, number>();
  private refreshing: Promise<RefreshResult> | null = null;

  constructor(options: FederationBlockServiceOptions) {
    this.redis = options.redis;
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.ownHosts = options.ownHosts.map((host) => host.toLowerCase()).filter(Boolean);
    this.relayFeedHosts = (options.relayFeedHosts ?? []).map((host) => host.toLowerCase()).filter(Boolean);
    this.outboundStreamKeys = [options.outboundStreamKey, options.outboundDlqStreamKey].filter(
      (key): key is string => typeof key === "string" && key.length > 0,
    );
  }

  get mode(): FederationBlocklistConfig["mode"] {
    return this.config.mode;
  }

  /** Whether matches are enforced right now (not off, not report-only, past the first report window). */
  isEnforcing(): boolean {
    if (this.config.mode !== "enforce") return false;
    if (this.enforceAfterMs === null) return false;
    const now = this.now();
    if (now < this.enforceAfterMs) return false;
    // Lists are enforced once the window's relationship review has run (it runs when the window ends,
    // or at once after a restart); a review that can't run doesn't hold enforcement back for more than 10 min.
    return this.windowReviewed || now >= this.enforceAfterMs + REVIEW_FAILSAFE_MS;
  }

  blockSet(): FederationBlockSet {
    return this.current;
  }

  /** Loads the shared snapshot, installs it, refreshes when due and keeps both going on timers. */
  async start(): Promise<void> {
    await this.redis.set(FEDERATION_BLOCKS_MODE_KEY, this.config.mode).catch(() => null);
    if (this.config.mode === "off") {
      logger.warn("FEDERATION_BLOCKLISTS=off: server block lists are not applied");
      return;
    }
    this.install();
    await this.reloadIfChanged(true).catch((error) => this.logError("load", error));
    const lastRefresh = Number(await this.redis.get(KEYS.lastRefresh).catch(() => null));
    // Lists, severities or the allow list set differently since the last refresh apply now, not at the next one.
    const changed = (await this.redis.get(KEYS.configured).catch(() => null)) !== this.fingerprint();
    if (!lastRefresh || changed || this.now() - lastRefresh >= this.config.refreshIntervalMs) {
      void this.refresh().then(({ ran }) => {
        // Another process, or one that stopped halfway, holds the lock: once that has run out, this one looks again.
        if (ran) return;
        const again = setTimeout(() => void this.refresh().catch((error) => this.logError("refresh", error)), LOCK_TTL_MS + 5_000);
        again.unref?.();
        this.timers.push(again);
      }).catch((error) => this.logError("refresh", error));
    }
    const jitter = Math.floor(Math.random() * 60_000);
    this.timers.push(
      setInterval(() => void this.refresh().catch((error) => this.logError("refresh", error)), this.config.refreshIntervalMs + jitter),
      setInterval(() => void this.reloadIfChanged(false).catch((error) => this.logError("reload", error)), VERSION_POLL_MS),
      setInterval(() => void this.flushHits().catch(() => undefined), HIT_FLUSH_MS),
    );
    for (const timer of this.timers) timer.unref?.();
  }

  /** What the compiled set depends on besides the lists' own contents. */
  private fingerprint(): string {
    const { sources, allow, exactOnly, mode } = this.config;
    return createHash("sha256").update(JSON.stringify([sources, allow, exactOnly, mode, this.ownHosts])).digest("hex");
  }

  stop(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    if (this.reviewTimer) clearTimeout(this.reviewTimer);
    this.reviewTimer = null;
  }

  /**
   * When the first report window ends, recompile with the relationships seen during it. A review
   * that is overdue (a restart near or after the window's end) runs at once.
   */
  private scheduleReviewAtWindowEnd(): void {
    if (this.reviewTimer || this.windowReviewed || this.config.mode !== "enforce" || this.enforceAfterMs === null) return;
    // The review runs at the deadline itself, so a relationship that starts in the window's last minute is
    // still reviewed; enforcement waits for it (isEnforcing).
    const reviewAt = this.enforceAfterMs;
    this.reviewTimer = setTimeout(() => {
      this.reviewTimer = null;
      void this.recompileFromStored().catch((error) => this.logError("review at report window end", error));
    }, Math.max(0, reviewAt - this.now()));
    this.reviewTimer.unref?.();
  }

  /** Recompiles now from the stored lists (no downloads); tests and the report window's end use it. */
  async recompile(): Promise<void> {
    await this.recompileFromStored();
  }

  private install(): void {
    installFederationBlockSet({
      set: this.current,
      isEnforcing: () => this.isEnforcing(),
      isManualEnforcing: () => this.config.mode === "enforce",
      onMatch: (match, point, enforced) => this.noteHit(match, point, enforced),
      onPeer: (domain) => this.notePeer(domain),
    });
  }

  private logError(stage: string, error: unknown): void {
    logger.error("Federation block lists: " + stage + " failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  /** Reads the shared version; reloads the snapshot when it moved (or always, on start). */
  async reloadIfChanged(force: boolean): Promise<boolean> {
    const [rawVersion, rawEnforceAfter] = await Promise.all([
      this.redis.get(FEDERATION_BLOCKS_VERSION_KEY),
      this.redis.get(FEDERATION_BLOCKS_ENFORCE_AFTER_KEY),
    ]);
    const enforceAfter = rawEnforceAfter ? Date.parse(rawEnforceAfter) : NaN;
    this.enforceAfterMs = Number.isFinite(enforceAfter) ? enforceAfter : null;
    const version = Number(rawVersion ?? 0);
    if (!force && version === this.current.version) return false;
    const snapshot = parseJson<CompiledBlockSnapshot>(await this.redis.get(FEDERATION_BLOCKS_SNAPSHOT_KEY));
    if (!snapshot || !Array.isArray(snapshot.entries)) return false;
    this.current = new FederationBlockSet(snapshot);
    // Reviewed travels with the snapshot itself, so enforcement never starts on an unreviewed one.
    this.windowReviewed = snapshot.reviewed === true;
    this.install();
    this.scheduleReviewAtWindowEnd();
    logger.info("Federation block lists loaded", {
      version: snapshot.version,
      entries: snapshot.entries.length,
      enforcing: this.isEnforcing(),
    });
    return true;
  }

  /** One refresh at a time per process, and one across processes through the lock. */
  refresh(options: { force?: boolean } = {}): Promise<RefreshResult> {
    if (!this.refreshing) {
      this.refreshing = this.runRefresh(options).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async runRefresh(options: { force?: boolean }): Promise<RefreshResult> {
    if (this.config.mode === "off") return { ran: false, sources: [] };
    const token = `${process.pid}:${this.now()}:${Math.random()}`;
    const locked = await this.redis.set(KEYS.lock, token, "PX", LOCK_TTL_MS, "NX");
    if (locked !== "OK") return { ran: false, sources: [] };
    try {
      const sources: RefreshResult["sources"] = [];
      const states: StoredSourceState[] = [];
      for (const source of this.config.sources) {
        const { state, outcome } = await this.refreshSource(source, options.force === true);
        states.push(state);
        sources.push(outcome);
      }
      const compiled = await this.compile(states);
      await this.redis.set(KEYS.lastRefresh, String(this.now()));
      await this.redis.set(KEYS.configured, this.fingerprint());
      await this.reloadIfChanged(true);
      logger.info("Federation block lists refreshed", {
        version: compiled.version,
        ...compiled.counts,
        sources: sources.map((s) => `${s.id}:${s.ok ? s.rows : `kept(${s.error})`}`).join(","),
      });
      return { ran: true, version: compiled.version, sources, counts: compiled.counts, newlyHeld: compiled.newlyHeld };
    } finally {
      if ((await this.redis.get(KEYS.lock)) === token) await this.redis.del(KEYS.lock);
    }
  }

  private async refreshSource(
    source: BlockListSource,
    force: boolean,
  ): Promise<{ state: StoredSourceState; outcome: RefreshResult["sources"][number] }> {
    const previous = parseJson<StoredSourceState>(await this.redis.get(KEYS.source(source.id))) ?? { id: source.id, rows: [] };
    const attemptAt = isoNow(this.now);
    const keep = async (error: string) => {
      const state: StoredSourceState = { ...previous, lastAttemptAt: attemptAt, lastError: error };
      await this.redis.set(KEYS.source(source.id), JSON.stringify(state));
      logger.warn("Federation block list kept its last good copy", { source: source.id, error });
      return { state, outcome: { id: source.id, ok: false, rows: previous.rows.length, error, kept: true } };
    };
    if (source.domains) {
      const rows = source.domains.map((domain) => blockListHostname(domain)).filter((domain): domain is string => domain !== null)
        .map((domain) => ({ domain, severity: source.severity, rejectMedia: source.severity === "suspend" }) as ParsedBlockRow);
      const state: StoredSourceState = { id: source.id, rows, fetchedAt: attemptAt, lastAttemptAt: attemptAt };
      await this.redis.set(KEYS.source(source.id), JSON.stringify(state));
      return { state, outcome: { id: source.id, ok: true, rows: rows.length } };
    }
    try {
      const headers: Record<string, string> = { accept: "text/csv, text/plain;q=0.9, */*;q=0.1" };
      if (!force && previous.etag) headers["if-none-match"] = previous.etag;
      if (!force && previous.lastModified) headers["if-modified-since"] = previous.lastModified;
      const response = await this.fetchImpl(source.url, {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.status === 304 && previous.rows.length > 0) {
        const state: StoredSourceState = { ...previous, lastAttemptAt: attemptAt, fetchedAt: attemptAt, lastError: undefined };
        await this.redis.set(KEYS.source(source.id), JSON.stringify(state));
        return { state, outcome: { id: source.id, ok: true, rows: previous.rows.length } };
      }
      if (!response.ok) return keep(`HTTP ${response.status}`);
      const text = await readCapped(response, MAX_LIST_BYTES);
      if (/^\s*<(!doctype|html)/i.test(text)) return keep("Not a CSV (an HTML page came back)");
      const parsed = parseMastodonBlockList(text);
      if (parsed.rows.length === 0) return keep("No domains in the list");
      if (
        previous.rows.length >= SHRINK_GUARD_MIN_ROWS &&
        parsed.rows.length < previous.rows.length * (1 - MAX_SHRINK_RATIO)
      ) {
        return keep(`List shrank from ${previous.rows.length} to ${parsed.rows.length} rows`);
      }
      const state: StoredSourceState = {
        id: source.id,
        rows: parsed.rows,
        fetchedAt: attemptAt,
        lastAttemptAt: attemptAt,
        skipped: parsed.skipped,
        ...(response.headers.get("etag") ? { etag: response.headers.get("etag")! } : {}),
        ...(response.headers.get("last-modified") ? { lastModified: response.headers.get("last-modified")! } : {}),
      };
      await this.redis.set(KEYS.source(source.id), JSON.stringify(state));
      return { state, outcome: { id: source.id, ok: true, rows: parsed.rows.length } };
    } catch (error) {
      return keep(error instanceof Error ? error.message : String(error));
    }
  }

  private async allowedHosts(): Promise<string[]> {
    const adminAllow = await this.redis.smembers(KEYS.allow);
    return [...new Set([...this.config.allow, ...this.ownHosts, ...adminAllow])].sort();
  }

  /** Servers we have a relationship with: delivered to in the last 90 days, or relay feeds we follow. */
  async relationshipHosts(): Promise<string[]> {
    const since = this.now() - PEER_WINDOW_MS;
    await this.redis.zremrangebyscore(FEDERATION_PEERS_KEY, 0, since).catch(() => 0);
    let peers = await this.redis.zrangebyscore(FEDERATION_PEERS_KEY, since, "+inf");
    if (peers.length === 0 && this.outboundStreamKeys.length > 0) {
      peers = await this.bootstrapPeersFromOutbound();
    }
    return [...new Set([...peers, ...this.relayFeedHosts])];
  }

  /**
   * First run: servers in pending and dead-lettered outbound deliveries. Delivered entries are deleted on ack,
   * so this is partial; the report window fills the rest (deliveries still go out then, and each one records
   * its server), and the window's end recompiles with what it saw before anything is enforced.
   */
  private async bootstrapPeersFromOutbound(): Promise<string[]> {
    try {
      const entries: Array<[string, string[]]> = [];
      for (const key of this.outboundStreamKeys) {
        entries.push(...(await this.redis.xrevrange(key, "+", "-", "COUNT", BOOTSTRAP_OUTBOUND_SCAN).catch(() => [])));
      }
      const domains = new Set<string>();
      for (const [, fields] of entries) {
        for (let i = 0; i + 1 < fields.length; i += 2) {
          if (fields[i] === "targetDomain") {
            const domain = blockListHostname(String(fields[i + 1] ?? ""));
            if (domain) domains.add(domain);
          }
        }
      }
      const at = this.now();
      for (const domain of domains) await this.redis.zadd(FEDERATION_PEERS_KEY, at, domain);
      return [...domains];
    } catch {
      return [];
    }
  }

  private async compile(states: StoredSourceState[]): Promise<{
    version: number;
    counts: { suspend: number; silence: number; held: number };
    newlyHeld: string[];
  }> {
    const exactOnly = new Set(this.config.exactOnly);
    const severityOf = new Map(this.config.sources.map((source) => [source.id, source.severity]));
    const merged = new Map<string, CompiledBlockEntry>();
    const watched = new Map<string, CompiledBlockEntry>();
    const onlyReports = new Set(this.config.sources.filter((source) => source.mode === "report").map((source) => source.id));
    for (const state of states) {
      const into = onlyReports.has(state.id) ? watched : merged;
      const severity = severityOf.get(state.id) ?? "suspend";
      for (const row of state.rows) {
        if (row.severity === "noop") continue;
        const existing = into.get(row.domain);
        const rowSeverity: BlockSeverity = severity === "suspend" ? "suspend" : "silence";
        const rejectMedia = rowSeverity === "suspend" || row.rejectMedia;
        if (!existing) {
          into.set(row.domain, {
            domain: row.domain,
            severity: rowSeverity,
            rejectMedia,
            sources: [state.id],
            exactOnly: exactOnly.has(row.domain),
          });
        } else {
          existing.sources.push(state.id);
          if (rowSeverity === "suspend") existing.severity = "suspend";
          existing.rejectMedia = existing.rejectMedia || rejectMedia;
        }
      }
    }
    const manual = await this.redis.hgetall(KEYS.manual);
    for (const [domain, raw] of Object.entries(manual)) {
      const block = parseJson<ManualBlock>(raw);
      if (!block) continue;
      merged.set(domain, {
        domain,
        severity: block.severity,
        rejectMedia: block.severity === "suspend",
        sources: ["manual"],
        exactOnly: exactOnly.has(domain),
      });
    }

    const allow = await this.allowedHosts();
    const allowSet = new FederationBlockSet({ version: 0, compiledAt: "", entries: [], allow });
    for (const blocks of [merged, watched]) {
      for (const domain of [...blocks.keys()]) if (allowSet.isAllowed(domain)) blocks.delete(domain);
    }
    for (const domain of [...watched.keys()]) if (merged.has(domain)) watched.delete(domain);

    // Held for review: a list block (not a manual one) that is new and would cut a relationship.
    const [known, approved, heldRaw, relationships] = await Promise.all([
      this.redis.hgetall(KEYS.inForce),
      this.redis.smembers(KEYS.approved),
      this.redis.hgetall(KEYS.held),
      this.relationshipHosts(),
    ]);
    const inForce = new Map(Object.entries(known));
    const approvedSet = new Set(approved);
    const held = new Map<string, HeldBlock>();
    for (const [domain, raw] of Object.entries(heldRaw)) {
      const entry = parseJson<HeldBlock>(raw);
      if (entry) held.set(domain, entry);
    }
    const newlyHeld: string[] = [];
    const at = isoNow(this.now);
    for (const entry of [...merged.values()]) {
      if (entry.sources.includes("manual") || approvedSet.has(entry.domain)) continue;
      // An allow-listed host is never cut by this block (lookups exempt it), so it isn't a reason to hold it.
      const cut = relationships.filter(
        (host) => coveredBy(host, entry.domain, entry.exactOnly) && !allowSet.isAllowed(host),
      );
      const previous = held.get(entry.domain);
      if (previous) {
        // Held until approved, allowed, or dropped by its lists, even once the relationship ages out.
        held.set(entry.domain, {
          ...previous,
          severity: entry.severity,
          sources: entry.sources,
          relationships: cut.length > 0 ? cut.slice(0, 20) : previous.relationships,
        });
        merged.delete(entry.domain);
        continue;
      }
      // A block already in force at the same or a higher severity stays; a new one, one returning after it
      // was dropped, or a limit becoming a suspension, waits for review when it would cut a relationship.
      const prior = inForce.get(entry.domain);
      const escalates = prior === "silence" && entry.severity === "suspend";
      if ((prior && !escalates) || cut.length === 0) continue;
      newlyHeld.push(entry.domain);
      held.set(entry.domain, {
        domain: entry.domain,
        severity: entry.severity,
        sources: entry.sources,
        relationships: cut.slice(0, 20),
        heldAt: at,
      });
      merged.delete(entry.domain);
    }
    // Held entries whose block went away (the list dropped it, or it is now allowed) are released, and an
    // approval lapses once its domain leaves the lists, so a later return is reviewed again.
    const listed = new Set(states.flatMap((state) => (onlyReports.has(state.id) ? [] : state.rows.map((row) => row.domain))));
    for (const domain of [...held.keys()]) {
      if (!listed.has(domain) || allowSet.isAllowed(domain)) held.delete(domain);
    }
    for (const domain of approvedSet) {
      if (!listed.has(domain)) await this.redis.srem(KEYS.approved, domain);
    }
    await this.redis.del(KEYS.held);
    for (const [domain, entry] of held) await this.redis.hset(KEYS.held, domain, JSON.stringify(entry));
    // The first snapshot with list data opens the report window; later ones keep the date. A start where
    // every download failed opens nothing, so the window still runs once the lists do arrive. Nor does a list
    // that only reports.
    if (states.some((state) => state.rows.length > 0 && !onlyReports.has(state.id))) {
      await this.redis.set(
        FEDERATION_BLOCKS_ENFORCE_AFTER_KEY,
        new Date(this.now() + this.config.reportWindowMs).toISOString(),
        "NX",
      );
    }
    // "In force" is exactly what this compile enforces, so a block that leaves and later returns is new. It is
    // written only once enforcement is due: during the report window nothing is in force, and the window's end
    // recompiles with the relationships seen meanwhile.
    const rawEnforceAfter = await this.redis.get(FEDERATION_BLOCKS_ENFORCE_AFTER_KEY);
    const enforceAfter = rawEnforceAfter ? Date.parse(rawEnforceAfter) : NaN;
    const enforcementDue = this.config.mode === "enforce" && Number.isFinite(enforceAfter) &&
      this.now() >= enforceAfter;
    if (enforcementDue) {
      await this.redis.del(KEYS.inForce);
      for (const entry of merged.values()) await this.redis.hset(KEYS.inForce, entry.domain, entry.severity);
    }

    const version = await this.redis.incr(FEDERATION_BLOCKS_VERSION_KEY);
    const snapshot: CompiledBlockSnapshot = {
      version,
      compiledAt: at,
      entries: [...merged.values()].sort((left, right) => left.domain.localeCompare(right.domain)),
      allow,
      reviewed: enforcementDue,
      watched: [...watched.values()].sort((left, right) => left.domain.localeCompare(right.domain)),
    };
    await this.redis.set(FEDERATION_BLOCKS_SNAPSHOT_KEY, JSON.stringify(snapshot));
    // Kept for status only; readers go by the snapshot's own reviewed flag.
    if (enforcementDue) await this.redis.set(KEYS.windowReviewed, isoNow(this.now));
    const counts = {
      suspend: snapshot.entries.filter((entry) => entry.severity === "suspend").length,
      silence: snapshot.entries.filter((entry) => entry.severity === "silence").length,
      held: held.size,
    };
    if (watched.size > 0) {
      // The choice whether to enforce such a list rests on this: whom it would cut off.
      const cut = [...new Set(relationships)].filter((host) => !allowSet.isAllowed(host) &&
        [...watched.values()].some((entry) => coveredBy(host, entry.domain, entry.exactOnly)));
      logger.info("Federation block lists that only report", {
        sources: [...onlyReports].join(","), servers: watched.size, knownServers: relationships.length,
        wouldCutOff: cut.length, which: cut.slice(0, 50).join(","),
      });
    }
    return { version, counts, newlyHeld };
  }

  /** What stands in the way of the lists, in words; none while they do their work. */
  async problems(): Promise<string[]> {
    if (this.config.mode !== "enforce") return [];
    const found: string[] = [];
    if (this.current.size === 0) found.push("no server is blocked: the block lists are empty or did not load");
    else if (!this.isEnforcing()) {
      const waiting = this.enforceAfterMs !== null && this.now() < this.enforceAfterMs + REVIEW_FAILSAFE_MS;
      if (!waiting) found.push("server blocks are loaded but not enforced");
    }
    for (const source of this.config.sources) {
      const state = parseJson<StoredSourceState>(await this.redis.get(KEYS.source(source.id)));
      if (!state || state.rows.length === 0) found.push(`block list ${source.id} holds no servers${state?.lastError ? ` (${state.lastError})` : ""}`);
      else if (!source.domains && this.now() - Date.parse(state.fetchedAt ?? "") > MAX_LIST_AGE_MS) {
        found.push(`block list ${source.id} was last read on ${state.fetchedAt} (${state.lastError ?? "no answer since"})`);
      }
    }
    // One listed server is looked up the way a delivery is.
    const sample = this.current.list().find((entry) => entry.severity === "suspend");
    if (sample && this.isEnforcing() && !isFederationSuspended(sample.domain)) found.push("a listed server is not refused");
    return found;
  }

  counts(): { suspend: number; silence: number; enforcing: boolean } {
    const entries = this.current.list();
    const suspend = entries.filter((entry) => entry.severity === "suspend").length;
    return { suspend, silence: entries.length - suspend, enforcing: this.isEnforcing() };
  }

  private noteHit(match: BlockMatch, point: BlockCheckPoint, enforced: boolean): void {
    const key = `${match.domain}|${match.severity}|${point}|${enforced ? "blocked" : "would-block"}`;
    this.pendingHits.set(key, (this.pendingHits.get(key) ?? 0) + 1);
  }

  async flushHits(): Promise<void> {
    if (this.pendingHits.size === 0) return;
    const batch = [...this.pendingHits.entries()];
    this.pendingHits.clear();
    for (const [key, count] of batch) await this.redis.hincrby(KEYS.hits, key, count);
  }

  private notePeer(domain: string): void {
    const host = domain.toLowerCase();
    const at = this.now();
    if ((this.peerNotedAt.get(host) ?? 0) > at - PEER_NOTE_INTERVAL_MS) return;
    this.peerNotedAt.set(host, at);
    if (this.peerNotedAt.size > 50_000) this.peerNotedAt.clear();
    void this.redis.zadd(FEDERATION_PEERS_KEY, at, host).catch(() => undefined);
  }

  // ---- Admin operations ---------------------------------------------------

  async status(): Promise<Record<string, unknown>> {
    const sources = await Promise.all(
      this.config.sources.map(async (source) => {
        const state = parseJson<StoredSourceState>(await this.redis.get(KEYS.source(source.id)));
        return {
          id: source.id,
          name: source.name,
          url: source.url,
          severity: source.severity,
          mode: source.mode ?? "enforce",
          rows: state?.rows.length ?? 0,
          skipped: state?.skipped ?? 0,
          fetchedAt: state?.fetchedAt ?? null,
          lastAttemptAt: state?.lastAttemptAt ?? null,
          lastError: state?.lastError ?? null,
        };
      }),
    );
    const [held, manual, adminAllow] = await Promise.all([
      this.redis.hgetall(KEYS.held),
      this.redis.hgetall(KEYS.manual),
      this.redis.smembers(KEYS.allow),
    ]);
    const entries = this.current.list();
    return {
      mode: this.config.mode,
      enforcing: this.isEnforcing(),
      enforceAfter: this.enforceAfterMs === null ? null : new Date(this.enforceAfterMs).toISOString(),
      version: this.current.version,
      compiledAt: this.current.compiledAt,
      refreshIntervalHours: this.config.refreshIntervalMs / 3_600_000,
      counts: {
        suspend: entries.filter((entry) => entry.severity === "suspend").length,
        silence: entries.filter((entry) => entry.severity === "silence").length,
        held: Object.keys(held).length,
      },
      sources,
      allow: (await this.allowedHosts()),
      adminAllow: adminAllow.sort(),
      exactOnly: this.config.exactOnly,
      manual: Object.fromEntries(Object.entries(manual).map(([domain, raw]) => [domain, parseJson<ManualBlock>(raw)])),
      held: Object.values(held).map((raw) => parseJson<HeldBlock>(raw)).filter(Boolean),
    };
  }

  async entries(): Promise<CompiledBlockEntry[]> {
    return this.current.list();
  }

  /** What matched, per domain and edge, blocked or (during the report window) would have been. */
  async report(): Promise<Record<string, unknown>> {
    await this.flushHits();
    const hits = await this.redis.hgetall(KEYS.hits);
    const rows = Object.entries(hits)
      .map(([key, count]) => {
        const [domain, severity, point, outcome] = key.split("|");
        return { domain, severity, point, outcome, count: Number(count) };
      })
      .sort((left, right) => right.count - left.count);
    const held = Object.values(await this.redis.hgetall(KEYS.held))
      .map((raw) => parseJson<HeldBlock>(raw))
      .filter(Boolean);
    return {
      enforcing: this.isEnforcing(),
      enforceAfter: this.enforceAfterMs === null ? null : new Date(this.enforceAfterMs).toISOString(),
      hits: rows,
      held,
    };
  }

  private requireDomain(value: string): string {
    const domain = blockListHostname(value);
    if (!domain) throw new Error("Not a valid hostname");
    return domain;
  }

  async approveHeld(value: string): Promise<boolean> {
    const domain = this.requireDomain(value);
    const removed = await this.redis.hdel(KEYS.held, domain);
    if (removed === 0) return false;
    await this.redis.sadd(KEYS.approved, domain);
    await this.recompileFromStored();
    return true;
  }

  async allow(value: string): Promise<void> {
    const domain = this.requireDomain(value);
    await this.redis.sadd(KEYS.allow, domain);
    await this.recompileFromStored();
  }

  async disallow(value: string): Promise<boolean> {
    const domain = this.requireDomain(value);
    const removed = await this.redis.srem(KEYS.allow, domain);
    if (removed > 0) await this.recompileFromStored();
    return removed > 0;
  }

  async blockManually(value: string, severity: BlockSeverity, reason?: string): Promise<void> {
    const domain = this.requireDomain(value);
    if (this.ownHosts.some((host) => coveredBy(host, domain, false))) throw new Error("This server's own host cannot be blocked");
    const block: ManualBlock = { severity, at: isoNow(this.now), ...(reason ? { reason: reason.slice(0, 500) } : {}) };
    await this.redis.hset(KEYS.manual, domain, JSON.stringify(block));
    await this.recompileFromStored();
  }

  async unblockManually(value: string): Promise<boolean> {
    const domain = this.requireDomain(value);
    const removed = await this.redis.hdel(KEYS.manual, domain);
    if (removed > 0) await this.recompileFromStored();
    return removed > 0;
  }

  /** Recompiles from the stored copies of each list (no downloads), under the same lock as a refresh. */
  private async recompileFromStored(): Promise<void> {
    const token = `${process.pid}:${this.now()}:${Math.random()}`;
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await this.redis.set(KEYS.lock, token, "PX", LOCK_TTL_MS, "NX")) === "OK") break;
      if (attempt === 49) throw new Error("A refresh is running; try again shortly");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    try {
      const states: StoredSourceState[] = [];
      for (const source of this.config.sources) {
        states.push(parseJson<StoredSourceState>(await this.redis.get(KEYS.source(source.id))) ?? { id: source.id, rows: [] });
      }
      await this.compile(states);
      await this.reloadIfChanged(true);
    } finally {
      if ((await this.redis.get(KEYS.lock)) === token) await this.redis.del(KEYS.lock);
    }
  }
}
