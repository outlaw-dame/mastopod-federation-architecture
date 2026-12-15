import { metrics } from "../metrics/index.js";
import { logger } from "../utils/logger.js";
import type { FepDispatchEvent } from "./contracts.js";
import type { Fep3ab2EventHub } from "./Fep3ab2EventHub.js";
import type { Fep3ab2ReplayStore } from "./Fep3ab2ReplayStore.js";

export interface Fep3ab2DispatcherOptions {
  maxPendingReplayPublishes?: number;
}

export class Fep3ab2Dispatcher {
  private readonly maxPendingReplayPublishes: number;
  private replayTail: Promise<void> = Promise.resolve();
  private pendingReplayPublishes = 0;
  private gapPending = false;

  public constructor(
    private readonly eventHub: Fep3ab2EventHub,
    private readonly replayStore: Fep3ab2ReplayStore,
    options: Fep3ab2DispatcherOptions = {},
  ) {
    this.maxPendingReplayPublishes = Math.max(
      16,
      Math.min(options.maxPendingReplayPublishes ?? 2_048, 16_384),
    );
  }

  public publish(event: FepDispatchEvent): void {
    if (!this.replayStore.shouldPersist(event)) {
      // Private live-only events must not replace a public replay cursor.
      this.eventHub.publish({ ...event, id: undefined });
      return;
    }

    if (this.pendingReplayPublishes >= this.maxPendingReplayPublishes) {
      logger.warn("FEP-3ab2 replay queue saturated; requiring reconciliation", {
        topic: event.topic,
        event: event.event,
        pendingReplayPublishes: this.pendingReplayPublishes,
      });
      metrics.fepStreamingReplayRequestsTotal.inc({ outcome: "queue_saturated" });
      this.invalidateReplay();
      return;
    }

    this.pendingReplayPublishes += 1;
    this.replayTail = this.replayTail
      .then(async () => {
        await this.flushGap();
        const stored = await this.replayStore.append(event);
        if (!stored) {
          this.invalidateReplay();
          await this.flushGap();
          return;
        }
        // A concurrent queue overflow while Redis was writing invalidates
        // this live handoff as well. The next queued append records the gap.
        if (this.gapPending) {
          this.eventHub.requirePublicResync();
          return;
        }
        this.eventHub.publish({ ...event, id: stored.wireId });
      })
      .catch(async (error: unknown) => {
        logger.error("FEP-3ab2 replay persistence failed; requiring reconciliation", {
          topic: event.topic,
          event: event.event,
          error: error instanceof Error ? error.message : String(error),
        });
        metrics.fepStreamingReplayRequestsTotal.inc({ outcome: "persist_failed" });
        this.invalidateReplay();
        // Attempt the fence even if this was the final publication. If Redis
        // is unavailable, local resume stays closed and the next write retries.
        try { await this.flushGap(); } catch { /* retain pending discontinuity */ }
      })
      .finally(() => {
        this.pendingReplayPublishes = Math.max(0, this.pendingReplayPublishes - 1);
      });
  }

  private invalidateReplay(): void {
    this.gapPending = true;
    this.replayStore.invalidateReplay();
    this.eventHub.requirePublicResync();
  }

  private async flushGap(): Promise<void> {
    if (!this.gapPending) return;
    this.gapPending = false;
    try {
      await this.replayStore.markGap();
    } catch (error) {
      this.gapPending = true;
      throw error;
    }
  }
}
