/**
 * Missed-frames recovery for followed ATProto repos.
 *
 * What already covers a gap, and what this adds:
 *  - A dropped connection or a restart resumes from the cursor kept in
 *    Redis/Valkey, which only moves after Redpanda has the frame, so the
 *    relay replays what we missed while it still keeps it.
 *  - Frames already in Redpanda are never lost: consumers resume from their
 *    committed offsets.
 *  - A commit whose chain doesn't follow from the head we hold triggers a
 *    rebuild, which now also brings in the records written in between
 *    (getRepo?since=<our head>).
 *  - What none of those cover: a gap longer than the relay keeps. The relay
 *    then says #info OutdatedCursor and replays from its oldest frame. A
 *    followed account that posted during the gap and then went quiet would
 *    never send the commit that triggers a rebuild. So on OutdatedCursor
 *    this sweeps every followed or pinned repo whose head we hold, and
 *    recovers those that moved on.
 *
 * One replica sweeps at a time (a Redis lock), at a bounded pace.
 */
import { metrics } from "../../metrics/index.js";

export interface AtGapRecoveryRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  scan(cursor: string | number, ...args: Array<string | number>): Promise<[string, string[]]>;
}

export interface AtGapRecoveryOptions {
  redis: AtGapRecoveryRedis;
  recoverRepo(did: string, source: string): Promise<"recovered" | "current" | "failed">;
  logger?: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  /** Repos checked at once (default 4). */
  concurrency?: number;
  /** Most repos one sweep checks (default 50,000). */
  maxRepos?: number;
  /** A later gap within this window joins the sweep already done (default 10 min). */
  quietPeriodMs?: number;
  /** Pause before a required sweep asks again while another replica sweeps (default 60 s). */
  lockRetryMs?: number;
}

const LOCK_KEY = "at:ingress:gap-recovery:lock";
const LOCK_TTL_SECONDS = 3_600;
const KEY_PREFIXES = ["at:ingress:relevance:followed:", "at:ingress:allowlist:did:"];
const DID = /^did:(plc:[a-z2-7]{24}|web:[a-zA-Z0-9.:-]{1,253})$/u;

export class AtIngressGapRecovery {
  private running: Promise<void> | null = null;
  private lastSweepAt = 0;
  private queued: string | null = null;

  constructor(private readonly options: AtGapRecoveryOptions) {}

  /** Starts a sweep in the background unless one ran or runs already. */
  trigger(source: string): void {
    const quiet = this.options.quietPeriodMs ?? 10 * 60_000;
    if (this.running || Date.now() - this.lastSweepAt < quiet) return;
    this.lastSweepAt = Date.now();
    this.running = this.sweep(source)
      .then(() => undefined)
      .catch((error: unknown) => {
        this.options.logger?.warn("AT gap recovery sweep failed", { error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        this.running = null;
        if (this.queued) this.require(this.queued);
      });
  }

  /**
   * For a gap no earlier sweep covers (a switch to another relay): sweeps now,
   * or once the running sweep, here or on another replica, is done.
   */
  require(source: string): void {
    this.queued = source;
    if (this.running) return;
    this.running = this.drain()
      .catch((error: unknown) => {
        this.options.logger?.warn("AT gap recovery sweep failed", { error: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        this.running = null;
        if (this.queued) this.require(this.queued);
      });
  }

  private async drain(): Promise<void> {
    while (this.queued) {
      const source = this.queued;
      this.queued = null;
      this.lastSweepAt = Date.now();
      // The lock outlives a crashed sweeper by an hour at most.
      for (let attempt = 0; attempt < 65; attempt += 1) {
        if (await this.sweep(source) !== null) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.options.lockRetryMs ?? 60_000);
          timer.unref?.();
        });
      }
    }
  }

  /** Waits for a running sweep (tests, shutdown). */
  async idle(): Promise<void> {
    await this.running;
  }

  async sweep(source: string): Promise<{ checked: number; recovered: number; failed: number } | null> {
    const token = `${process.pid}:${Date.now()}`;
    const acquired = await this.options.redis.set(LOCK_KEY, token, "EX", LOCK_TTL_SECONDS, "NX");
    if (acquired !== "OK") return null; // another replica is sweeping
    const counts = { checked: 0, recovered: 0, failed: 0 };
    try {
      const maxRepos = this.options.maxRepos ?? 50_000;
      const seen = new Set<string>();
      const queue: string[] = [];
      for (const prefix of KEY_PREFIXES) {
        let cursor = "0";
        do {
          const [next, keys] = await this.options.redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 1000);
          cursor = next;
          for (const key of keys) {
            const did = key.slice(prefix.length);
            if (!DID.test(did) || seen.has(did)) continue;
            seen.add(did);
            if (queue.length < maxRepos) queue.push(did);
          }
        } while (cursor !== "0" && queue.length < maxRepos);
      }
      const concurrency = Math.max(1, Math.min(16, this.options.concurrency ?? 4));
      let index = 0;
      const worker = async () => {
        while (index < queue.length) {
          const did = queue[index++]!;
          let outcome: "recovered" | "current" | "failed";
          try {
            outcome = await this.options.recoverRepo(did, source);
          } catch {
            outcome = "failed";
          }
          counts.checked += 1;
          if (outcome === "recovered") counts.recovered += 1;
          if (outcome === "failed") counts.failed += 1;
          metrics.atIngressGapRecoveryRepos.inc({ outcome });
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
      this.options.logger?.info("AT gap recovery sweep finished", { ...counts, truncated: seen.size > queue.length });
      return counts;
    } finally {
      // Release only our own lock (it may have expired and been taken).
      if ((await this.options.redis.get(LOCK_KEY).catch(() => null)) === token) {
        await this.options.redis.del(LOCK_KEY).catch(() => 0);
      }
    }
  }
}
