/**
 * An answer that is slow to build and the same for everyone: kept in Valkey,
 * served at once while it is fresh, and still served, while it is built again
 * in the background, for a while after. One build at a time in this process.
 */
import type { DiscoveryCache } from "./AccountConsent.js";

/** An answer with something missing is built again after this long. */
const PART_FRESH_MS = 60_000;
/** It doesn't take the place of a whole one younger than this. */
const WHOLE_FIRST_MS = 60 * 60 * 1000;

export class KeptList<T> {
  private pending: Promise<T> | null = null;

  constructor(private readonly options: {
    cache: DiscoveryCache;
    key: string;
    freshMs: number;
    keepSeconds: number;
    /** `complete` false: something was missing, so it is served but not kept, unless `keepPart` says it will do. */
    build: () => Promise<{ value: T; complete: boolean }>;
    /** Whether an answer with something missing is good enough to show the next readers while it is built again. */
    keepPart?: (value: T) => boolean;
    now?: () => number;
    onError?: (error: unknown) => void;
  }) {}

  async get(): Promise<T> {
    const kept = await this.kept();
    if (!kept) return this.build();
    if (this.now() - kept.at >= (kept.part ? PART_FRESH_MS : this.options.freshMs)) {
      void this.build().catch((error) => this.options.onError?.(error));
    }
    return kept.value;
  }

  private async kept(): Promise<{ at: number; value: T; part?: boolean } | null> {
    try {
      const kept = await this.options.cache.get(this.options.key);
      return kept ? JSON.parse(kept) : null;
    } catch {
      return null;
    }
  }

  private build(): Promise<T> {
    this.pending ??= (async () => {
      const { value, complete } = await this.options.build();
      if (complete || (this.options.keepPart?.(value) && !(await this.hasRecentWhole()))) {
        await this.options.cache.set(this.options.key, JSON.stringify({ at: this.now(), value, ...(complete ? {} : { part: true }) }), "EX", this.options.keepSeconds)
          .catch(() => undefined);
      }
      return value;
    })().finally(() => { this.pending = null; });
    return this.pending;
  }

  private async hasRecentWhole(): Promise<boolean> {
    const kept = await this.kept();
    return kept !== null && !kept.part && this.now() - kept.at < WHOLE_FIRST_MS;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
