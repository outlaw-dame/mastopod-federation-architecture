import { performance } from "node:perf_hooks";

export const HANDLER_LANES = ["inbound", "outbound", "outboxIntent", "originReconciliation"] as const;
export type HandlerLane = typeof HANDLER_LANES[number];

export interface HandlerProgressSnapshot {
  active: number;
  oldestActiveAgeMs: number | null;
  lastSettledAgeMs: number | null;
  fulfilled: number;
  rejected: number;
}

/**
 * Observes only the lifetime of a dispatched handler promise. A fulfilled
 * handler might have acknowledged, parked, rejected, or dead-lettered work;
 * it is not proof of successful federation delivery.
 * Holds one monotonic timestamp per active invocation, no message identity.
 */
export class HandlerProgress {
  private readonly active = new Map<symbol, number>();
  private lastSettled: number | null = null;
  private fulfilled = 0;
  private rejected = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  async observe<T>(run: () => Promise<T>): Promise<T> {
    const token = Symbol();
    this.active.set(token, this.now());
    try {
      const value = await run();
      this.fulfilled += 1;
      return value;
    } catch (error) {
      this.rejected += 1;
      throw error;
    } finally {
      this.active.delete(token);
      this.lastSettled = this.now();
    }
  }

  snapshot(): HandlerProgressSnapshot {
    const now = this.now();
    // Map insertion order is dispatch order; monotonic clock means first
    // remaining token is oldest even when concurrent handlers settle out of order.
    const first = this.active.values().next();
    const age = (since: number) => Math.max(0, Math.floor(now - since));
    return {
      active: this.active.size,
      oldestActiveAgeMs: first.done ? null : age(first.value),
      lastSettledAgeMs: this.lastSettled === null ? null : age(this.lastSettled),
      fulfilled: this.fulfilled,
      rejected: this.rejected,
    };
  }
}

export function renderHandlerProgressMetrics(state: Record<HandlerLane, HandlerProgressSnapshot | null>): string[] {
  const lines = [
    "# HELP fedify_worker_handler_active Locally dispatched unsettled handler promises",
    "# TYPE fedify_worker_handler_active gauge",
    "# HELP fedify_worker_handler_oldest_active_age_seconds Elapsed time of oldest active handler when present",
    "# TYPE fedify_worker_handler_oldest_active_age_seconds gauge",
    "# HELP fedify_worker_handler_last_settled_age_seconds Age of last settled local handler when observed",
    "# TYPE fedify_worker_handler_last_settled_age_seconds gauge",
    "# HELP fedify_worker_handler_settled_total Local handler promise settlements, not delivery outcomes",
    "# TYPE fedify_worker_handler_settled_total counter",
  ];
  for (const lane of HANDLER_LANES) {
    const s = state[lane];
    if (!s) continue;
    const labels = `{lane="${lane}"}`;
    lines.push(`fedify_worker_handler_active${labels} ${s.active}`,
      `fedify_worker_handler_settled_total{lane="${lane}",outcome="fulfilled"} ${s.fulfilled}`,
      `fedify_worker_handler_settled_total{lane="${lane}",outcome="rejected"} ${s.rejected}`);
    if (s.oldestActiveAgeMs !== null) lines.push(`fedify_worker_handler_oldest_active_age_seconds${labels} ${s.oldestActiveAgeMs / 1000}`);
    if (s.lastSettledAgeMs !== null) lines.push(`fedify_worker_handler_last_settled_age_seconds${labels} ${s.lastSettledAgeMs / 1000}`);
  }
  return lines;
}
