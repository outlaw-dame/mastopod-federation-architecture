/**
 * Server block lists, as the fedify sidecar publishes them (federation:blocks:v1:* in Redis).
 *
 * This is the provider's decision, made by the sidecar's MRF and block lists, not one this service makes:
 * remote media is not fetched from a server the sidecar suspends, or lists with reject_media. A block covers
 * the host's subdomains unless the entry is exact-only (shared hosting); the allow list wins. The sidecar's
 * mode (enforce, report, off) and its first report window are followed. Anything unreadable fails open, so
 * an outage here never stops media from servers that aren't blocked.
 *
 * FEDERATION_BLOCKS_REDIS_URL points at the sidecar's Redis when it isn't this service's REDIS_URL.
 */
import { createClient } from 'redis';
import { config } from '../config/config';
import { logger } from '../logger';

const PREFIX = 'federation:blocks:v1';
const RELOAD_MS = 30_000;
/** A media fetch never waits longer than this on the policy store; it goes on with what was last read. */
const READ_WAIT_MS = 2_000;
/** Until the lists have been read once, a failed read is tried again this soon. */
const FIRST_READ_RETRY_MS = 1_000;
const MISSING_SAID_EVERY_MS = 60 * 60_000;
/** As in the sidecar: lists apply once the report window's review ran, or 10 minutes after the window. */
const REVIEW_FAILSAFE_MS = 10 * 60_000;

interface SnapshotEntry {
  domain: string;
  severity: 'suspend' | 'silence';
  rejectMedia: boolean;
  exactOnly: boolean;
  sources?: string[];
}

interface Snapshot {
  version: number;
  entries: SnapshotEntry[];
  allow: string[];
  reviewed?: boolean;
}

export type ReadKey = (key: string) => Promise<string | null>;

function suffixesOf(host: string): string[] {
  const labels = host.split('.');
  const out: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) out.push(labels.slice(i).join('.'));
  return out.length > 0 ? out : [host];
}

export class MediaFederationBlocks {
  private entries = new Map<string, SnapshotEntry>();
  private allow = new Set<string>();
  private version = -1;
  private mode = 'off';
  private enforceAfter = Number.POSITIVE_INFINITY;
  private windowReviewed = false;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private unreadable = false;
  private missingSaidAt = Number.NEGATIVE_INFINITY;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly read: ReadKey,
    private readonly now: () => number = Date.now
  ) {}

  private async reload(): Promise<void> {
    const [mode, rawVersion, rawEnforceAfter] = await Promise.all([
      this.read(`${PREFIX}:mode`),
      this.read(`${PREFIX}:version`),
      this.read(`${PREFIX}:enforce-after`)
    ]);
    // The sidecar writes its mode at every start: without one this isn't the sidecar's Redis, or it was cleared.
    // What was read before stays in force.
    if (mode === null) {
      if (this.now() - this.missingSaidAt >= MISSING_SAID_EVERY_MS) {
        this.missingSaidAt = this.now();
        logger.error({ kept: this.entries.size }, 'federation-blocks-missing: set FEDERATION_BLOCKS_REDIS_URL to the sidecar\'s Redis');
      }
      return;
    }
    this.mode = mode;
    const enforceAfter = rawEnforceAfter ? Date.parse(rawEnforceAfter) : NaN;
    this.enforceAfter = Number.isFinite(enforceAfter) ? enforceAfter : Number.POSITIVE_INFINITY;
    const version = Number(rawVersion ?? 0);
    if (version === this.version) return;
    const raw = await this.read(`${PREFIX}:snapshot`);
    if (!raw) return;
    const snapshot = JSON.parse(raw) as Snapshot;
    if (!Array.isArray(snapshot.entries) || !Array.isArray(snapshot.allow)) return;
    this.entries = new Map(snapshot.entries.map((entry) => [entry.domain, entry]));
    this.allow = new Set(snapshot.allow);
    // Lists are enforced only from a snapshot compiled after the report window's review.
    this.windowReviewed = snapshot.reviewed === true;
    // The version of the snapshot actually read: if the sidecar bumped the version key before writing the new
    // snapshot, the next poll sees the mismatch and reads again.
    this.version = Number(snapshot.version);
    logger.info({ version: this.version, servers: this.entries.size, mode: this.mode }, 'federation-blocks-loaded');
  }

  /** Reads the lists when they are due. A process calls it as it starts, so its first file is checked too. */
  async fresh(): Promise<void> {
    if (this.now() - this.checkedAt < (this.version < 0 && this.unreadable ? FIRST_READ_RETRY_MS : RELOAD_MS)) return;
    if (!this.loading) {
      this.loading = this.reload()
        .then(() => {
          this.unreadable = false;
        })
        .catch((error) => {
          this.unreadable = true;
          logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'federation-blocks-unreadable');
        })
        .finally(() => {
          this.checkedAt = this.now();
          this.loading = null;
        });
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.loading,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, READ_WAIT_MS);
      })
    ]);
    if (timer) clearTimeout(timer);
  }

  /** True when media from this host must not be fetched. */
  async rejectsMediaFrom(hostname: string): Promise<boolean> {
    await this.fresh();
    if (this.mode !== 'enforce' || this.entries.size === 0) return false;
    // Before the sidecar's first report window ends, only blocks an admin made by hand apply.
    const now = this.now();
    const listsEnforced =
      now >= this.enforceAfter && (this.windowReviewed || now >= this.enforceAfter + REVIEW_FAILSAFE_MS);
    const host = hostname.toLowerCase().replace(/\.$/, '');
    const suffixes = suffixesOf(host);
    if (suffixes.some((suffix) => this.allow.has(suffix))) return false;
    // Every entry covering the host counts: a child's lighter entry never weakens a parent's suspension.
    for (const suffix of suffixes) {
      const entry = this.entries.get(suffix);
      if (!entry || (entry.exactOnly && suffix !== host)) continue;
      if (!listsEnforced && !entry.sources?.includes('manual')) continue;
      if (entry.severity === 'suspend' || entry.rejectMedia === true) return true;
    }
    return false;
  }
}

/** Reads through a client that connects on first use. Reads made while it connects wait for it. */
export function readOnceConnected(client: { isOpen: boolean; connect(): Promise<unknown>; get(key: string): Promise<string | null> }): ReadKey {
  let connecting: Promise<unknown> | null = null;
  return async (key) => {
    // A client counts as open from the moment it starts to connect, before it can be read.
    if (!client.isOpen && !connecting) {
      connecting = client.connect().finally(() => {
        connecting = null;
      });
    }
    if (connecting) await connecting;
    return client.get(key);
  };
}

let shared: MediaFederationBlocks | null = null;

/** One reader per process, on its own Redis connection (opened on first use). */
export function mediaFederationBlocks(): MediaFederationBlocks {
  if (shared) return shared;
  // Commands fail at once while disconnected rather than queueing, and a connect attempt is bounded.
  const client = createClient({
    url: process.env.FEDERATION_BLOCKS_REDIS_URL || config.redisUrl,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: READ_WAIT_MS,
      reconnectStrategy: (retries) => Math.min(30_000, 250 * 2 ** Math.min(retries, 7))
    }
  });
  client.on('error', (err) => logger.warn({ err }, 'federation-blocks-redis-error'));
  // A reader of its own: it never keeps a process running that is otherwise done (a script, a test, a shutdown).
  client.unref();
  shared = new MediaFederationBlocks(readOnceConnected(client));
  return shared;
}
