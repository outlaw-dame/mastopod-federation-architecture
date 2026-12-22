/**
 * Runs the re-syncs AtIngressResyncQueue holds, several repos at a time and
 * one worker per repo: re-anchor the repo from its PDS, then replay the
 * frames that waited, in order.
 *
 * When the PDS does not answer, the frames stay parked for a short while and
 * the re-sync is tried again. After that they are handled without it (each
 * commit is recorded on at.verify-failed.v1, account and identity changes
 * take effect), and the re-sync goes on in the background with growing
 * pauses. It then still brings in what was written meanwhile.
 */
import type { AtFirehoseRawEnvelope } from "./AtIngressEvents.js";
import {
  AtResyncLeaseLostError,
  type AtResyncClaim,
  type RedisAtIngressResyncQueue,
} from "./AtIngressResyncQueue.js";
import { metrics } from "../../metrics/index.js";

/** What one re-sync brought the repo to. */
export interface AtResyncResult {
  success: boolean;
  reason?: string;
  /** The repo's head now stands here: a frame up to it needs no re-sync. */
  coveredRev: string | null;
  /** collection/rkey of the records it published, each in its latest version. */
  published: ReadonlySet<string>;
  /** Set when those are all records written since this revision that still exist. */
  completeSince: string | null;
}

/** Carried through the replay of one repo's parked frames. */
export interface AtResyncReplay extends Pick<AtResyncResult, "coveredRev" | "published" | "completeSince"> {
  /** The PDS could not be reached: record a frame that needs a re-sync as failed. */
  giveUp: boolean;
}

export interface AtResyncProcessor {
  resyncRepo(
    did: string,
    source: string,
    options: { timeoutMs: number; requireDiff: boolean; mayContinue: () => boolean },
  ): Promise<AtResyncResult>;
  /** handled; needs_resync: the head is behind this frame; retry: storage or broker outage. */
  replayFrame(envelope: AtFirehoseRawEnvelope, replay: AtResyncReplay): Promise<"handled" | "needs_resync" | "retry">;
}

export interface AtIngressResyncWorkerOptions {
  queue: RedisAtIngressResyncQueue;
  processor: AtResyncProcessor;
  logger?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  /** Repos re-synced at once (default 16). */
  concurrency?: number;
  pollMs?: number;
  /** Longest one attempt may take (default 2 minutes). */
  attemptTimeoutMs?: number;
  /** Longest frames stay parked while the PDS does not answer (default 5 minutes). */
  maxParkMs?: number;
  /** Pause before the next try while frames are parked, and the first pause after. */
  retryMs?: number;
  maxBackoffMs?: number;
  /** After this long without success the job is dropped; the repo's next commit opens a new one. */
  maxAgeMs?: number;
  /** Longest stop() waits for running re-syncs. */
  stopTimeoutMs?: number;
}

/** Rebuilds in one claim: the head can move on while frames are replayed. */
const MAX_ROUNDS = 3;
/** From this attempt on, a repo is re-anchored even when its missed records can't be read. */
const REANCHOR_WITHOUT_DIFF_ATTEMPT = 4;
const OUTAGE_RETRY_MS = 5_000;
const STATS_EVERY_MS = 15_000;

export class AtIngressResyncWorker {
  private readonly running = new Set<Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private pumping = false;
  private pumpAgain = false;
  private lastStatsAt = 0;
  private lastErrorLogAt = 0;

  constructor(private readonly options: AtIngressResyncWorkerOptions) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.options.queue.setOnOpen(() => void this.pump());
    this.timer = setInterval(() => void this.pump(), this.options.pollMs ?? 1_000);
    this.timer.unref?.();
    void this.pump();
  }

  /**
   * Stops taking repos and waits for the running ones, which give theirs
   * back at the next frame. One that is still waiting on a PDS is left
   * behind: it may not publish or store anything any more, and its repo
   * becomes due again when the lease runs out.
   */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.options.queue.setOnOpen(null);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      this.idle(),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, this.options.stopTimeoutMs ?? 10_000);
      }),
    ]);
    clearTimeout(timeout);
  }

  /** Waits for every running re-sync. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  /** Takes due repos while there is room. */
  async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        while (this.started && this.running.size < Math.max(1, this.options.concurrency ?? 16)) {
          const claim = await this.options.queue.claim();
          if (!claim) break;
          const task: Promise<void> = this.runClaim(claim)
            .catch((error: unknown) => this.logFailure(error))
            .finally(() => {
              this.running.delete(task);
              if (this.started) void this.pump();
            });
          this.running.add(task);
        }
      } while (this.pumpAgain && this.started);
      if (this.started && Date.now() - this.lastStatsAt >= STATS_EVERY_MS) {
        this.lastStatsAt = Date.now();
        const stats = await this.options.queue.stats();
        metrics.atIngressResyncPendingRepos.set(stats.repos);
        metrics.atIngressResyncParkedBytes.set(stats.bytes);
      }
    } catch (error) {
      // Redis is unreachable: the next poll tries again.
      this.logFailure(error);
    } finally {
      this.pumping = false;
    }
  }

  private async runClaim(claim: AtResyncClaim): Promise<void> {
    const { queue } = this.options;
    const leaseMs = queue.limits.leaseMs;
    // Our own clock decides that the lease is over, a little early, so a
    // worker cut off from Redis stops before another one takes the repo.
    let heldUntil = performance.now() + leaseMs * 0.8;
    let lost = false;
    const mayContinue = () => this.started && !lost && performance.now() < heldUntil;
    const renewal = setInterval(() => {
      const asked = performance.now();
      queue.renew(claim).then(
        (held) => {
          if (held) heldUntil = asked + leaseMs * 0.8;
          else lost = true;
        },
        () => undefined,
      );
    }, leaseMs / 4);
    renewal.unref?.();
    try {
      await this.process(claim, mayContinue);
    } catch (error) {
      if (error instanceof AtResyncLeaseLostError) return;
      await queue.release(claim, OUTAGE_RETRY_MS, true).catch(() => false);
      throw error;
    } finally {
      clearInterval(renewal);
    }
  }

  private async process(claim: AtResyncClaim, mayContinue: () => boolean): Promise<void> {
    const { queue, processor } = this.options;
    const job = await queue.begin(claim);
    if (!job) return;
    const retryMs = this.options.retryMs ?? 65_000;
    let reason = "the repo kept moving on during its re-sync";

    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      await queue.beginRebuild(claim);
      const started = performance.now();
      const result = await processor.resyncRepo(claim.did, job.source, {
        timeoutMs: this.options.attemptTimeoutMs ?? 120_000,
        requireDiff: job.attempts < REANCHOR_WITHOUT_DIFF_ATTEMPT,
        mayContinue,
      });
      metrics.atIngressResyncSeconds.observe((performance.now() - started) / 1000);
      if (!result.success) {
        if (!mayContinue()) {
          await queue.release(claim, 0, true);
          return;
        }
        reason = result.reason ?? "unknown";
        break;
      }
      const drained = await this.drain(claim, { ...result, giveUp: false }, mayContinue);
      if (drained === "stopped") return;
      if (drained === "done") {
        metrics.atIngressResyncs.inc({ outcome: "done" });
        return;
      }
    }

    // Keep the frames a little longer, unless an account or identity change is waiting.
    if (job.parkedForMs + retryMs <= (this.options.maxParkMs ?? 5 * 60_000)
      && await queue.release(claim, jitter(retryMs), false)) {
      metrics.atIngressResyncs.inc({ outcome: "retry" });
      return;
    }

    this.options.logger?.warn("ATProto repo re-sync failed; trying again later", {
      did: claim.did, attempts: job.attempts, reason,
    });
    const drop = job.ageMs >= (this.options.maxAgeMs ?? 24 * 60 * 60_000);
    const delayMs = Math.min(this.options.maxBackoffMs ?? 60 * 60_000, retryMs * 2 ** Math.min(job.attempts - 1, 10));
    const replay: AtResyncReplay = { coveredRev: null, published: new Set(), completeSince: null, giveUp: true };
    for (;;) {
      if (!(await this.replayAll(claim, replay, mayContinue))) return;
      if (await queue.backOff(claim, jitter(delayMs), drop)) break;
    }
    metrics.atIngressResyncs.inc({ outcome: drop ? "dropped" : "backoff" });
  }

  /** Replays until the job can be closed. again: the head is behind a frame, or frames found no room. */
  private async drain(
    claim: AtResyncClaim,
    replay: AtResyncReplay,
    mayContinue: () => boolean,
  ): Promise<"done" | "again" | "stopped"> {
    for (;;) {
      const outcome = await this.replayAll(claim, replay, mayContinue);
      if (outcome === false) return "stopped";
      if (outcome === "needs_resync") return "again";
      const finished = await this.options.queue.finish(claim);
      if (finished === "done") return "done";
      if (finished === "missed_frames") return "again";
    }
  }

  /** False when the repo was given back before its frames were through. */
  private async replayAll(
    claim: AtResyncClaim,
    replay: AtResyncReplay,
    mayContinue: () => boolean,
  ): Promise<true | "needs_resync" | false> {
    const { queue, processor } = this.options;
    for (;;) {
      if (!mayContinue()) {
        await queue.release(claim, 0, true);
        return false;
      }
      const frame = await queue.peek(claim);
      if (!frame) return true;
      const outcome = await processor.replayFrame(frame.envelope, replay);
      if (outcome === "needs_resync") return "needs_resync";
      if (outcome === "retry") {
        await queue.release(claim, OUTAGE_RETRY_MS, true);
        return false;
      }
      await queue.pop(claim, frame);
    }
  }

  private logFailure(error: unknown): void {
    if (Date.now() - this.lastErrorLogAt < 30_000) return;
    this.lastErrorLogAt = Date.now();
    this.options.logger?.warn("ATProto re-sync worker error", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Up to 20% later, so repos of one PDS do not all return at once. */
function jitter(ms: number): number {
  return ms * (1 + Math.random() * 0.2);
}
