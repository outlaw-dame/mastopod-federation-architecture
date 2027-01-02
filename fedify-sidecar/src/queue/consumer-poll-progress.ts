import { performance } from "node:perf_hooks";

export const QUEUE_CONSUMER_LANES = ["inbound", "outbound", "outboxIntent", "originReconciliation"] as const;
export type QueueConsumerLane = typeof QUEUE_CONSUMER_LANES[number];
type Phase = "disabled" | "not-started" | "starting" | "polling" | "between-polls" | "poll-error" | "stopped";
type Poll = "claim" | "read";
interface State {
  phase: Phase;
  since: number;
  operation: Poll | null;
  lastSuccess: number | null;
  failures: number;
}
export interface ConsumerPollSnapshot {
  phase: Phase;
  phaseAgeMs: number;
  operation: Poll | null;
  lastSuccessfulPollAgeMs: number | null;
  failedPolls: number;
  stalledPoll: boolean;
  longBetweenPolls: boolean;
}

/**
 * Local observation only. An empty successful blocking read demonstrates
 * broker progress, not job completion. Waiting between polls can reflect
 * intentional capacity backpressure or delayed-work parking.
 * No queue mutation, new broker requests, timers or restart decision.
 */
export class ConsumerPollProgress {
  private readonly states = new Map<QueueConsumerLane, State>();
  private readonly enabled: Readonly<Record<QueueConsumerLane, boolean>>;

  constructor(enabled: Readonly<Record<QueueConsumerLane, boolean>>,
    private readonly blockTimeoutMs: number,
    private readonly now: () => number = () => performance.now()) {
    this.enabled = { ...enabled };
    this.reset("not-started");
  }

  reset(phase: "not-started" | "stopped"): void {
    for (const lane of QUEUE_CONSUMER_LANES) {
      this.states.set(lane, {
        phase: this.enabled[lane] ? phase : "disabled", since: this.now(),
        operation: null, lastSuccess: null, failures: 0,
      });
    }
  }

  markLaunching(lane: QueueConsumerLane): void {
    const previous = this.states.get(lane)!;
    if (!this.enabled[lane]) return;
    this.states.set(lane, { ...previous, phase: "starting", since: this.now(), operation: null });
  }

  markStopped(lane: QueueConsumerLane): void {
    const previous = this.states.get(lane)!;
    if (!this.enabled[lane]) return;
    this.states.set(lane, { ...previous, phase: "stopped", since: this.now(), operation: null });
  }

  async observe<T>(lane: QueueConsumerLane, operation: Poll, run: () => Promise<T>): Promise<T> {
    // Replacing the state fences a late response from a stopped/reconnected
    // reader or an older concurrent observation; it cannot update the new one.
    const previous = this.states.get(lane)!;
    if (!this.enabled[lane]) throw new Error("Queue consumer lane disabled: " + lane);
    const state: State = { ...previous, phase: "polling", since: this.now(), operation };
    this.states.set(lane, state);
    try {
      const result = await run();
      state.phase = "between-polls";
      state.since = this.now();
      state.lastSuccess = state.since;
      return result;
    } catch (error) {
      state.phase = "poll-error";
      state.since = this.now();
      state.failures += 1;
      throw error;
    }
  }

  snapshot(): Record<QueueConsumerLane, ConsumerPollSnapshot> {
    const now = this.now();
    const boundedRead = Number.isFinite(this.blockTimeoutMs) && this.blockTimeoutMs > 0;
    const readLimit = boundedRead ? Math.max(30_000, this.blockTimeoutMs * 3) : Infinity;
    return Object.fromEntries(QUEUE_CONSUMER_LANES.map(lane => {
      const s = this.states.get(lane)!;
      const age = Math.max(0, Math.floor(now - s.since));
      const limit = s.operation === "read" ? readLimit : 30_000;
      return [lane, {
        phase: s.phase, phaseAgeMs: age, operation: s.operation,
        lastSuccessfulPollAgeMs: s.lastSuccess === null ? null : Math.max(0, Math.floor(now - s.lastSuccess)),
        failedPolls: s.failures,
        stalledPoll: s.phase === "polling" && age >= limit,
        longBetweenPolls: s.phase === "between-polls" && age >= 30_000,
      }];
    })) as Record<QueueConsumerLane, ConsumerPollSnapshot>;
  }
}

export function renderConsumerPollProgressMetrics(state: Record<QueueConsumerLane, ConsumerPollSnapshot>): string[] {
  const lines = [
    "# HELP fedify_queue_consumer_poll_stalled Local blocking poll exceeded its diagnostic deadline",
    "# TYPE fedify_queue_consumer_poll_stalled gauge",
    "# HELP fedify_queue_consumer_phase_age_seconds Age of current local consumer phase",
    "# TYPE fedify_queue_consumer_phase_age_seconds gauge",
    "# HELP fedify_queue_consumer_failed_polls Failed broker poll observations since queue connection",
    "# TYPE fedify_queue_consumer_failed_polls gauge",
    "# HELP fedify_queue_consumer_last_successful_poll_age_seconds Age of last successful claim or read, when observed",
    "# TYPE fedify_queue_consumer_last_successful_poll_age_seconds gauge",
  ];
  for (const lane of QUEUE_CONSUMER_LANES) {
    const s = state[lane];
    const labels = `{lane="${lane}"}`;
    lines.push(`fedify_queue_consumer_poll_stalled${labels} ${s.stalledPoll ? 1 : 0}`,
      `fedify_queue_consumer_phase_age_seconds{lane="${lane}",phase="${s.phase}"} ${s.phaseAgeMs / 1000}`,
      `fedify_queue_consumer_failed_polls${labels} ${s.failedPolls}`);
    if (s.lastSuccessfulPollAgeMs !== null) {
      lines.push(`fedify_queue_consumer_last_successful_poll_age_seconds${labels} ${s.lastSuccessfulPollAgeMs / 1000}`);
    }
  }
  return lines;
}
