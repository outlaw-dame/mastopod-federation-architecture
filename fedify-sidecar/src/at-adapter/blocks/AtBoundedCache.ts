/**
 * Small in-process caches for the block-list and remote-repo checks.
 *
 *  - BoundedTtlCache: entries expire after their own TTL; the cache holds at
 *    most `maxEntries` entries and at most `maxWeight` total weight (for
 *    instance the number of DIDs a cached list holds), evicting the least
 *    recently used first, so a few huge lists cannot take all the memory.
 *  - HostRateLimiter: a token bucket per host, so lookups never hammer one PDS.
 *  - singleFlight: concurrent callers for the same key share one promise.
 */

export interface BoundedTtlCacheOptions<K, V> {
  maxEntries: number;
  maxWeight: number;
  weigh: (value: V) => number;
  now?: () => number;
  /**
   * Called whenever an entry leaves the cache (evicted, expired, deleted or replaced by set), so an index kept
   * beside the cache can stay exactly as large as the cache.
   */
  onRemove?: (key: K, value: V) => void;
}

interface CacheSlot<V> {
  value: V;
  weight: number;
  expiresAt: number;
}

export class BoundedTtlCache<K, V> {
  private readonly slots = new Map<K, CacheSlot<V>>();
  private totalWeight = 0;
  private readonly now: () => number;

  public constructor(private readonly options: BoundedTtlCacheOptions<K, V>) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.slots.size;
  }

  get weight(): number {
    return this.totalWeight;
  }

  /** The live value (refreshing its recency), or undefined when absent or expired. */
  get(key: K): V | undefined {
    const slot = this.slots.get(key);
    if (!slot) return undefined;
    if (slot.expiresAt <= this.now()) {
      this.delete(key);
      return undefined;
    }
    this.slots.delete(key);
    this.slots.set(key, slot);
    return slot.value;
  }

  /** The value even when expired (for in-place updates), without changing recency. */
  peek(key: K): V | undefined {
    return this.slots.get(key)?.value;
  }

  set(key: K, value: V, ttlMs: number): void {
    this.delete(key);
    const weight = Math.max(1, Math.trunc(this.options.weigh(value)));
    if (weight > this.options.maxWeight) return; // never cache something bigger than the whole budget
    this.slots.set(key, { value, weight, expiresAt: this.now() + Math.max(0, ttlMs) });
    this.totalWeight += weight;
    this.evict();
  }

  /** Re-weigh an entry after its value was changed in place. */
  touchWeight(key: K): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    const weight = Math.max(1, Math.trunc(this.options.weigh(slot.value)));
    this.totalWeight += weight - slot.weight;
    slot.weight = weight;
    this.evict();
  }

  delete(key: K): boolean {
    const slot = this.slots.get(key);
    if (!slot) return false;
    this.slots.delete(key);
    this.totalWeight -= slot.weight;
    this.options.onRemove?.(key, slot.value);
    return true;
  }

  keys(): IterableIterator<K> {
    return this.slots.keys();
  }

  private evict(): void {
    while (this.slots.size > this.options.maxEntries || this.totalWeight > this.options.maxWeight) {
      const oldest = this.slots.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }
}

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
