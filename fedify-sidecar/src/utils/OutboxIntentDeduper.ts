import { logger } from "./logger.js";
import { BoundedTtlCache } from "./BoundedTtlCache.js";

export interface OutboxIntentDeduperStore {
  get?(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
}

export interface OutboxIntentDeduperConfig {
  prefix: string;
  ttlSeconds: number;
  store?: OutboxIntentDeduperStore | null;
  now?: () => number;
  memoryMaxEntries?: number;
  memoryMaxWeight?: number;
}

const DEFAULT_MEMORY_ENTRIES = 8192;
const DEFAULT_MEMORY_WEIGHT = 4 * 1024 * 1024;
const MAX_LOCAL_KEY_WEIGHT = 4096;
const LOG_INTERVAL_MS = 60000;

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid outbox dedupe ${label}`);
  return value;
}
const keyWeight = (key: string) => 2 * key.length + 128;

/**
 * Best-effort completion dedupe for at-least-once consumers.
 * Shared storage is authoritative when available. The local cache is only
 * a bounded optimization; expiry/eviction/outage may cause replay, never
 * prove completion. Callers must retain idempotent downstream operations.
 * Record completion only after downstream work succeeds.
 */
export class OutboxIntentDeduper {
  private readonly prefix: string;
  private readonly ttlMs: number;
  private readonly store: OutboxIntentDeduperStore | null;
  private readonly now: () => number;
  private readonly memory: BoundedTtlCache<string, string>;
  private nextWarningAt = -Infinity;

  constructor(config: OutboxIntentDeduperConfig) {
    this.prefix = config.prefix;
    this.ttlMs = positiveInteger(config.ttlSeconds, "TTL seconds") * 1000;
    if (!Number.isSafeInteger(this.ttlMs)) throw new Error("Invalid outbox dedupe TTL milliseconds");
    this.store = config.store ?? null;
    this.now = config.now ?? (() => performance.now());
    this.memory = new BoundedTtlCache({
      maxEntries: positiveInteger(config.memoryMaxEntries ?? DEFAULT_MEMORY_ENTRIES, "entry budget"),
      maxWeight: positiveInteger(config.memoryMaxWeight ?? DEFAULT_MEMORY_WEIGHT, "weight budget"),
      weigh: keyWeight,
      now: this.now,
    });
  }

  async has(intentId: string): Promise<boolean> {
    const normalized = intentId.trim();
    if (!normalized) return false;
    if (this.store?.get) {
      try {
        const present = (await this.store.get(`${this.prefix}:${normalized}`)) !== null;
        // Do not allow a stale local marker to override a confirmed shared miss.
        if (!present) this.memory.delete(normalized);
        return present;
      } catch {
        this.warnFallback();
      }
    }
    return this.memory.get(normalized) !== undefined;
  }

  async claim(intentId: string): Promise<boolean> {
    const normalized = intentId.trim();
    if (!normalized) return true;
    if (this.store) {
      try {
        const result = await this.store.set(
          `${this.prefix}:${normalized}`, "1", "EX", Math.ceil(this.ttlMs / 1000), "NX",
        );
        this.memory.delete(normalized);
        return result === "OK";
      } catch {
        this.warnFallback();
      }
    }
    if (this.memory.get(normalized) !== undefined) return false;
    // Oversized identifiers are still processed, but are not retained locally.
    // No truncation, aliasing, hash collision, or false completion marker.
    if (keyWeight(normalized) <= MAX_LOCAL_KEY_WEIGHT) {
      this.memory.set(normalized, normalized, this.ttlMs);
    }
    return true;
  }

  private warnFallback(): void {
    const now = this.now();
    if (now < this.nextWarningAt) return;
    this.nextWarningAt = now + LOG_INTERVAL_MS;
    logger.warn("Outbox intent dedupe store unavailable, using bounded memory", {
      prefix: this.prefix,
    });
  }
}

export function extractOutboxIntentId(
  event: unknown,
  headers?: Record<string, Buffer | string | undefined> | undefined,
): string | undefined {
  const headerValue = headers?.["outbox-intent-id"];
  if (typeof headerValue === "string" && headerValue.trim().length > 0) {
    return headerValue.trim();
  }
  if (headerValue instanceof Buffer) {
    const decoded = headerValue.toString("utf8").trim();
    if (decoded.length > 0) return decoded;
  }

  if (!event || typeof event !== "object" || Array.isArray(event)) return undefined;

  const candidate = event as Record<string, unknown>;
  return typeof candidate["outboxIntentId"] === "string" && candidate["outboxIntentId"].trim().length > 0
    ? candidate["outboxIntentId"].trim()
    : undefined;
}
