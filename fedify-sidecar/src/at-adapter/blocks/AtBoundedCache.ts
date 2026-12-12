/**
 * Small in-process caches for the block-list and remote-repo checks.
 *
 *  - BoundedTtlCache: entries expire after their own TTL; the cache holds at
 *    most `maxEntries` entries and at most `maxWeight` total weight (for
 *    instance the number of DIDs a cached list holds), evicting the least
 *    recently used first, so a few huge lists cannot take all the memory.
 *  - HostRateLimiter: a token bucket per host, so lookups never hammer one PDS.
 *  - singleFlight: concurrent callers for the same key share one promise.
 *  - ReadJournals: the commits seen while a read of the same key runs, to be
 *    applied again to what the read found before it is cached, so a verified
 *    commit that arrives during a read is never lost.
 */

export { BoundedTtlCache, type BoundedTtlCacheOptions } from '../../utils/BoundedTtlCache.js';

export interface HostRateLimiterOptions {
  /** Requests allowed in a burst. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSecond: number;
  maxHosts?: number;
  now?: () => number;
}

export class HostRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private readonly now: () => number;
  private readonly maxHosts: number;

  public constructor(private readonly options: HostRateLimiterOptions) {
    this.now = options.now ?? Date.now;
    this.maxHosts = options.maxHosts ?? 10_000;
  }

  /** Take one token for this host; false when the host's budget is spent for now. */
  tryAcquire(host: string): boolean {
    const now = this.now();
    let bucket = this.buckets.get(host);
    if (!bucket) {
      if (this.buckets.size >= this.maxHosts) {
        const oldest = this.buckets.keys().next();
        if (!oldest.done) this.buckets.delete(oldest.value);
      }
      bucket = { tokens: this.options.capacity, updatedAt: now };
      this.buckets.set(host, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAt) / 1000;
      bucket.tokens = Math.min(this.options.capacity, bucket.tokens + elapsed * this.options.refillPerSecond);
      bucket.updatedAt = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }
}

export class SingleFlight<K, V> {
  private readonly inFlight = new Map<K, Promise<V>>();

  run(key: K, task: () => Promise<V>): Promise<V> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = task().finally(() => {
      this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  has(key: K): boolean {
    return this.inFlight.has(key);
  }
}

/** The task's result, or `fallback` when it takes longer than `waitMs` (the task keeps running). */
export async function withDeadline<T>(task: Promise<T>, waitMs: number, fallback: T): Promise<T> {
  if (!Number.isFinite(waitMs) || waitMs <= 0) return task;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([task, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The commits of one key seen while one read of it was running. */
export interface ReadJournal<C> {
  commits: C[];
  /** More commits came than are kept: the read's result cannot be brought up to date. */
  overflowed: boolean;
}

/**
 * Journals of the reads now running, per key. A read starts one before its first request and finishes it, with
 * no wait in between, right before it replays the commits and caches its result; every commit of the key seen
 * meanwhile is recorded in each running journal. Nothing is kept for a key no read is running for.
 */
export class ReadJournals<K, C> {
  private readonly running = new Map<K, Set<ReadJournal<C>>>();

  public constructor(private readonly maxCommits = 10_000) {}

  /** Keys with a read running (for tests and metrics). */
  get size(): number {
    return this.running.size;
  }

  start(key: K): ReadJournal<C> {
    const journal: ReadJournal<C> = { commits: [], overflowed: false };
    let journals = this.running.get(key);
    if (!journals) {
      journals = new Set();
      this.running.set(key, journals);
    }
    journals.add(journal);
    return journal;
  }

  finish(key: K, journal: ReadJournal<C>): void {
    const journals = this.running.get(key);
    if (!journals) return;
    journals.delete(journal);
    if (journals.size === 0) this.running.delete(key);
  }

  /** Record a commit for every read of `key` now running (pass a copy the caller will not change). */
  record(key: K, commit: C): void {
    for (const journal of this.running.get(key) ?? []) {
      if (journal.commits.length >= this.maxCommits) journal.overflowed = true;
      else journal.commits.push(commit);
    }
  }
}
