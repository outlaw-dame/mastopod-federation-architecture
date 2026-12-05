/** Shared weighted, entry-bounded TTL/LRU cache. Not a durable authority. */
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

