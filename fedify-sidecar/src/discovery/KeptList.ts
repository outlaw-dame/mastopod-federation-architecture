/**
 * An answer that is slow to build and the same for everyone: kept in Valkey,
 * served at once while it is fresh, and still served, while it is built again
 * in the background, for a while after. One build at a time in this process.
 */
import type { DiscoveryCache } from "./AccountConsent.js";

export class KeptList<T> {
  private pending: Promise<T> | null = null;

  constructor(private readonly options: {
    cache: DiscoveryCache;
    key: string;
    freshMs: number;
    keepSeconds: number;
    /** `complete` false: something was missing, so it is served but not kept. */
    build: () => Promise<{ value: T; complete: boolean }>;
    now?: () => number;
    onError?: (error: unknown) => void;
  }) {}

  async get(): Promise<T> {
    const { cache, key, freshMs } = this.options;
    const kept = await cache.get(key).catch(() => null);
    if (kept) {
      try {
        const { at, value } = JSON.parse(kept) as { at: number; value: T };
        if (this.now() - at < freshMs) return value;
        void this.build().catch((error) => this.options.onError?.(error));
        return value;
      } catch { /* build it again */ }
    }
    return this.build();
  }

  private build(): Promise<T> {
    this.pending ??= (async () => {
      const { value, complete } = await this.options.build();
      if (complete) {
        await this.options.cache.set(this.options.key, JSON.stringify({ at: this.now(), value }), "EX", this.options.keepSeconds)
          .catch(() => undefined);
      }
      return value;
    })().finally(() => { this.pending = null; });
    return this.pending;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
