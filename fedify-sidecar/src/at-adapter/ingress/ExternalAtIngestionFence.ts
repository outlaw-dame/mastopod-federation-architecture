/**
 * Synchronous fence for external ATProto ingestion (unverified Jetstream and
 * verified Sync intake).
 *
 * When the shared fleet-mode authority is lost, the mode marker stops being
 * renewed and expires after its TTL, after which an opposite-mode deployment
 * may start. External ingestion must therefore stop immediately on authority
 * loss, not after unrelated graceful-shutdown teardown has been awaited.
 * Once fenced, a source that registers later (startup still in progress) is
 * stopped instead of started.
 */

export interface FenceableJetstreamIntake {
  shutdown(): void;
}

export interface FenceableSyncIntake {
  stop(): Promise<void>;
}

export interface ExternalAtIngestionFenceLogger {
  error(message: string, meta?: Record<string, unknown>): void;
}

export class ExternalAtIngestionFence {
  private fenced = false;
  private jetstream: FenceableJetstreamIntake | null = null;
  private syncIntake: FenceableSyncIntake | null = null;
  private syncStop: Promise<void> | null = null;

  constructor(private readonly logger?: ExternalAtIngestionFenceLogger) {}

  get isFenced(): boolean {
    return this.fenced;
  }

  /**
   * Track a Jetstream intake. Returns false (and shuts it down) when the fence
   * is already closed; the caller must not start it.
   */
  registerJetstream(intake: FenceableJetstreamIntake): boolean {
    if (this.fenced) {
      intake.shutdown();
      return false;
    }
    this.jetstream = intake;
    return true;
  }

  /**
   * Track a started Sync intake. Returns false (and begins stopping it) when
   * the fence closed while it was starting.
   */
  registerSyncIntake(intake: FenceableSyncIntake): boolean {
    this.syncIntake = intake;
    if (this.fenced) {
      void this.stopSyncIntake();
      return false;
    }
    return true;
  }

  /** Close the fence. Every intake stop begins before this returns. */
  fence(): void {
    this.fenced = true;
    this.stopJetstream();
    void this.stopSyncIntake();
  }

  stopJetstream(): void {
    const intake = this.jetstream;
    this.jetstream = null;
    intake?.shutdown();
  }

  /** Idempotent: concurrent callers share one stop of the Sync intake. */
  stopSyncIntake(): Promise<void> {
    if (this.syncStop) return this.syncStop;
    const intake = this.syncIntake;
    if (!intake) return Promise.resolve();
    const stop = intake.stop();
    // Callers that fence without awaiting still get the failure logged; the
    // shared promise keeps the rejection for callers that do await it.
    stop.catch((error: unknown) => {
      this.logger?.error("External AT Sync intake stop failed", {
        error: error instanceof Error ? error.name : "UNKNOWN",
      });
    });
    this.syncStop = stop;
    return stop;
  }
}
