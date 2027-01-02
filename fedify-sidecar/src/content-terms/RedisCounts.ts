import type { Redis } from "ioredis";

/** Named counts in one Redis hash, written in batches; what Redis refuses is kept for the next time. */
export class RedisCounts {
  private readonly pending = new Map<string, number>();

  constructor(private readonly redis: Pick<Redis, "hincrby" | "hgetall"> | null, private readonly key: string) {}

  add(field: string, count = 1): void {
    this.pending.set(field, (this.pending.get(field) ?? 0) + count);
  }

  async flush(): Promise<void> {
    if (!this.redis || this.pending.size === 0) return;
    const batch = [...this.pending.entries()];
    this.pending.clear();
    for (const [field, count] of batch) {
      try {
        await this.redis.hincrby(this.key, field, count);
      } catch {
        // Kept for the next flush, so a Redis outage doesn't lose counts.
        this.add(field, count);
      }
    }
  }

  /** Every count so far, what isn't written yet included. */
  async totals(): Promise<Map<string, number>> {
    const totals = new Map<string, number>();
    const stored = this.redis ? await this.redis.hgetall(this.key).catch(() => ({})) : {};
    for (const [field, value] of Object.entries(stored ?? {})) totals.set(field, Number(value) || 0);
    for (const [field, count] of this.pending) totals.set(field, (totals.get(field) ?? 0) + count);
    return totals;
  }
}
