/**
 * Asks relays to crawl this PDS (com.atproto.sync.requestCrawl), so they connect to
 * `wss://<AT_PDS_HOSTNAME>/xrpc/com.atproto.sync.subscribeRepos` and index the hosted repositories.
 *
 *   POST https://<relay>/xrpc/com.atproto.sync.requestCrawl   {"hostname": AT_PDS_HOSTNAME}
 *
 * after repository writes, as Bluesky's reference PDS and Blacksky's rsky-pds do (each sequenced frame calls
 * `notifyOfUpdate()`, at most one round per 20 minutes; a write inside those 20 minutes gets its round when they end), plus once at startup, after the XRPC routes are listening and
 * the Pod sequencer has answered (a relay that connects earlier would find a stream with nothing behind it), and every
 * 12 hours as a backstop: a relay that turned a request away (Bluesky's caps new hosts per day) hears again even when
 * no one writes.
 *
 * Config: ATPROTO_CRAWL_RELAYS (comma list of relay hosts, default DEFAULT_CRAWL_RELAYS: Bluesky's and the public
 * community relays), off switch
 * ATPROTO_REQUEST_CRAWL=false. Never in local fixture mode, and never for a hostname that is not a public name
 * (localhost, IP literals, single labels, reserved or private-use TLDs): a relay could not reach it anyway.
 *
 * One attempt per relay per round, with a timeout, and at most one round per minimum interval whatever calls it:
 * a failure is logged and waits for the next round, so this never turns into a retry storm against a relay.
 */

import { isIP } from 'node:net';

/**
 * Public full-network relays that take requestCrawl from any PDS (December 2026):
 *   bsky.network (Bluesky; forwards to its relay1.us-east / relay1.us-west siblings),
 *   atproto.africa (Blacksky, rsky-relay), relay1.eurosky.network (Eurosky, EU),
 *   relay.fire.hose.cam and relay3.fr.hose.cam (microcosm, Montreal and France),
 *   northamerica / europe / asia.firehose.network (firehose.network), relay.waow.tech (experimental).
 * Each one that follows us holds one subscribeRepos socket and gets a copy of every frame.
 */
export const DEFAULT_CRAWL_RELAYS = [
  'bsky.network',
  'atproto.africa',
  'relay1.eurosky.network',
  'relay.fire.hose.cam',
  'relay3.fr.hose.cam',
  'northamerica.firehose.network',
  'europe.firehose.network',
  'asia.firehose.network',
  'relay.waow.tech',
];
export const DEFAULT_CRAWL_INTERVAL_MS = 12 * 60 * 60 * 1000;
/** Shortest time between two rounds: the reference PDS's NOTIFY_THRESHOLD (and rsky-pds's). */
export const DEFAULT_MIN_ROUND_INTERVAL_MS = 20 * 60 * 1000;

/** TLDs that are never publicly resolvable (RFC 2606 / 6761 / 6762 / 7686, ICANN's `.internal`, home.arpa). */
const NON_PUBLIC_TLDS = new Set([
  'test',
  'localhost',
  'local',
  'invalid',
  'example',
  'internal',
  'alt',
  'arpa',
  'onion',
  'lan',
  'home',
  'corp',
  'localdomain',
]);
const HOSTNAME_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** True for a hostname the public internet can resolve and reach (syntax only; no DNS lookup). */
export function isPublicHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!lower || lower.length > 253) return false;
  if (isIP(lower.replace(/^\[/, '').replace(/\]$/, '')) !== 0) return false;
  if (!HOSTNAME_RE.test(lower)) return false;
  const tld = lower.slice(lower.lastIndexOf('.') + 1);
  return !NON_PUBLIC_TLDS.has(tld);
}

export interface RelayCrawlConfig {
  enabled: boolean;
  /** Why it is off, for the startup log. */
  disabledReason?: string;
  hostname: string;
  relays: string[];
}

/**
 * Resolve the crawl configuration from the environment. Never throws: a bad relay entry is dropped with a reason,
 * and a configuration that cannot work is reported as disabled.
 */
export function resolveRelayCrawlConfig(input: {
  env: NodeJS.ProcessEnv;
  hostname: string;
  localFixture: boolean;
}): RelayCrawlConfig & { ignoredRelays: string[] } {
  const hostname = input.hostname.trim().toLowerCase();
  const ignoredRelays: string[] = [];
  const relays: string[] = [];
  const raw = input.env['ATPROTO_CRAWL_RELAYS'];
  const entries = raw === undefined || raw.trim() === '' ? DEFAULT_CRAWL_RELAYS : raw.split(',');
  for (const entry of entries) {
    const relay = normalizeRelay(entry);
    if (!relay) {
      if (entry.trim()) ignoredRelays.push(entry.trim().slice(0, 100));
      continue;
    }
    if (!relays.includes(relay)) relays.push(relay);
  }
  const base = { hostname, relays, ignoredRelays };
  if ((input.env['ATPROTO_REQUEST_CRAWL'] ?? '').trim().toLowerCase() === 'false') {
    return { ...base, enabled: false, disabledReason: 'ATPROTO_REQUEST_CRAWL=false' };
  }
  if (input.localFixture) {
    return { ...base, enabled: false, disabledReason: 'local fixture mode' };
  }
  if (!isPublicHostname(hostname)) {
    return { ...base, enabled: false, disabledReason: 'AT_PDS_HOSTNAME is not a public hostname' };
  }
  if (relays.length === 0) {
    return { ...base, enabled: false, disabledReason: 'no usable relay in ATPROTO_CRAWL_RELAYS' };
  }
  return { ...base, enabled: true };
}

/** A relay entry as a bare public hostname (an `https://` prefix and a trailing slash are accepted), or null. */
function normalizeRelay(entry: string): string | null {
  let value = entry.trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith('https://')) value = value.slice('https://'.length);
  value = value.replace(/\/+$/, '');
  if (value.includes('/') || value.includes(':') || value.includes('@')) return null;
  return isPublicHostname(value) ? value : null;
}

export interface RelayCrawlLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface RelayCrawlOutcome {
  relay: string;
  ok: boolean;
  status?: number;
  error?: string;
}

export interface RelayCrawlRequesterOptions {
  hostname: string;
  relays: string[];
  intervalMs?: number;
  /** Shortest time between two rounds, whatever triggers them (ms). Default 20 minutes. */
  minRoundIntervalMs?: number;
  /** Timeout of one request (ms). Default 15 s. */
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  logger?: RelayCrawlLogger;
  now?: () => number;
  setIntervalImpl?: (fn: () => void, ms: number) => { unref?: () => void };
  clearIntervalImpl?: (handle: unknown) => void;
  setTimeoutImpl?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimeoutImpl?: (handle: unknown) => void;
}

export class RelayCrawlRequester {
  private readonly intervalMs: number;
  private readonly minRoundIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly setIntervalImpl: (fn: () => void, ms: number) => { unref?: () => void };
  private readonly clearIntervalImpl: (handle: unknown) => void;
  private readonly setTimeoutImpl: (fn: () => void, ms: number) => { unref?: () => void };
  private readonly clearTimeoutImpl: (handle: unknown) => void;
  private timer: unknown = null;
  /** The round owed to a write that came too soon after the last one. */
  private lateRound: unknown = null;
  private lastRoundAt: number | null = null;
  private round: Promise<RelayCrawlOutcome[]> | null = null;
  private stopped = false;
  private ready = false;

  public constructor(private readonly options: RelayCrawlRequesterOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_CRAWL_INTERVAL_MS;
    this.minRoundIntervalMs = options.minRoundIntervalMs ?? DEFAULT_MIN_ROUND_INTERVAL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.setIntervalImpl = options.setIntervalImpl ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalImpl = options.clearIntervalImpl ?? ((handle) => clearInterval(handle as NodeJS.Timeout));
    this.setTimeoutImpl = options.setTimeoutImpl ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutImpl = options.clearTimeoutImpl ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  /**
   * Wait for `ready` (the sequencer answering), request a crawl, then repeat every interval. Returns at once; the
   * first round runs in the background. Never throws.
   */
  public start(ready: () => Promise<void>): void {
    if (this.timer !== null || this.stopped) return;
    const handle = this.setIntervalImpl(() => {
      if (this.ready) void this.requestCrawlRound();
    }, this.intervalMs);
    handle.unref?.();
    this.timer = handle;
    void ready()
      .then(() => {
        this.ready = true;
        if (!this.stopped) return this.requestCrawlRound();
        return undefined;
      })
      .catch(() => undefined);
  }

  /**
   * A repository write was sequenced: request a crawl, or, when a round ran within the minimum interval, plan one for
   * when it ends. A relay gives up on a host that stays away through a restart or two and then follows nothing until
   * it is asked again, so a write that is only skipped stays unseen until someone writes again or the backstop, hours
   * later. Cheap and synchronous for the caller: called for every frame. Nothing before the sequencer has answered.
   */
  public notifyOfUpdate(): void {
    if (!this.ready || this.stopped || this.lateRound !== null) return;
    const wait = this.lastRoundAt === null ? 0 : this.lastRoundAt + this.minRoundIntervalMs - this.now();
    if (wait <= 0) {
      void this.requestCrawlRound();
      return;
    }
    const handle = this.setTimeoutImpl(() => {
      this.lateRound = null;
      // Asks, or plans the rest: a timer may fire a moment before the clock says the interval is over.
      this.notifyOfUpdate();
    }, wait);
    handle.unref?.();
    this.lateRound = handle;
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clearIntervalImpl(this.timer);
    this.timer = null;
    if (this.lateRound !== null) this.clearTimeoutImpl(this.lateRound);
    this.lateRound = null;
  }

  /** One request per relay. Skipped while a round runs or within the minimum interval of the last one. */
  public async requestCrawlRound(): Promise<RelayCrawlOutcome[]> {
    if (this.stopped) return [];
    if (this.round) return this.round;
    const now = this.now();
    if (this.lastRoundAt !== null && now - this.lastRoundAt < this.minRoundIntervalMs) return [];
    this.lastRoundAt = now;
    this.round = Promise.all(this.options.relays.map((relay) => this.requestOne(relay))).finally(() => {
      this.round = null;
    });
    return this.round;
  }

  private async requestOne(relay: string): Promise<RelayCrawlOutcome> {
    const url = `https://${relay}/xrpc/com.atproto.sync.requestCrawl`;
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ hostname: this.options.hostname }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      let detail: string | undefined;
      if (!response.ok) {
        detail = (await response.text().catch(() => '')).slice(0, 200) || undefined;
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
      const outcome: RelayCrawlOutcome = { relay, ok: response.ok, status: response.status, ...(detail ? { error: detail } : {}) };
      if (response.ok) {
        this.options.logger?.info('Requested a relay crawl', { relay, hostname: this.options.hostname, status: response.status });
      } else {
        this.options.logger?.warn('Relay refused the crawl request; trying again next round', {
          relay,
          hostname: this.options.hostname,
          status: response.status,
          error: detail,
        });
      }
      return outcome;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.logger?.warn('Relay crawl request failed; trying again next round', {
        relay,
        hostname: this.options.hostname,
        error: message,
      });
      return { relay, ok: false, error: message };
    }
  }
}
