/**
 * Counts how many different people did something about a key (used a hashtag,
 * liked a post), from a stream too large to store.
 *
 * Only the number of people per key and time window is kept in Valkey, as a
 * HyperLogLog, so the same event from several relays or replicas counts one
 * person. Bounded: a key reaches Valkey once minPeople people touched it while
 * it was held here, at most maxKeys keys a window.
 */
export interface PeopleCountsRedis {
  pfadd(key: string, ...members: string[]): Promise<number>;
  pfcount(...keys: string[]): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  zadd(key: string, ...args: (string | number)[]): Promise<unknown>;
  zrevrange(key: string, start: number, stop: number, withScores: "WITHSCORES"): Promise<string[]>;
}

export interface PeopleCountsSettings {
  /** Start of every Valkey key. */
  prefix: string;
  windowMs: number;
  minPeople: number;
  maxKeys: number;
  /** Keys held in memory below minPeople; the oldest go first. */
  maxWaiting: number;
  /** How long the people sets, and the plain counts, are kept. */
  peopleTtlSeconds: number;
  countsTtlSeconds: number;
  flushMs: number;
  /** Names the counts in the log. */
  label: string;
}

export class PeopleCounts {
  private current = -1;
  private waiting = new Map<string, Set<string>>();
  private counted = new Set<string>();
  private pending = new Map<string, Set<string>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(private readonly redis: PeopleCountsRedis, private readonly settings: PeopleCountsSettings, private readonly options: {
    now?: () => number;
    logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  } = {}) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.settings.flushMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The number of the window under way. */
  window(): number {
    return Math.floor((this.options.now ?? Date.now)() / this.settings.windowMs);
  }

  /** Counts one person for a key. Memory only; never throws. */
  add(key: string, person: string): void {
    const window = this.window();
    if (window !== this.current) {
      // What the last window still had to write goes out under its own key.
      if (this.current >= 0) void this.flush();
      this.current = window;
      this.waiting = new Map();
      this.counted = new Set();
      this.pending = new Map();
    }
    if (this.counted.has(key)) {
      const people = this.pending.get(key);
      if (people) people.add(person);
      else this.pending.set(key, new Set([person]));
      return;
    }
    const people = this.waiting.get(key);
    if (!people) {
      if (this.waiting.size >= this.settings.maxWaiting) this.waiting.delete(this.waiting.keys().next().value!);
      this.waiting.set(key, new Set([person]));
      return;
    }
    people.add(person);
    if (people.size >= this.settings.minPeople && this.counted.size < this.settings.maxKeys) {
      this.waiting.delete(key);
      this.counted.add(key);
      this.pending.set(key, people);
    } else if (people.size > this.settings.minPeople) {
      // No room for more keys this window: don't let the set grow.
      people.delete(person);
    }
  }

  /** Writes what was counted since the last flush. A failed write is dropped: these are estimates. */
  async flush(): Promise<void> {
    const window = this.current;
    const batch = this.pending;
    this.pending = new Map();
    const before = this.flushing;
    const run = (async () => {
      await before;
      try {
        const scores: (string | number)[] = [];
        const entries = [...batch];
        for (let start = 0; start < entries.length; start += 100) {
          await Promise.all(entries.slice(start, start + 100).map(async ([key, people]) => {
            const name = this.peopleKey(window, key);
            await this.redis.pfadd(name, ...people);
            const [count] = await Promise.all([this.redis.pfcount(name), this.redis.expire(name, this.settings.peopleTtlSeconds)]);
            scores.push(count, key);
          }));
        }
        if (scores.length) {
          await this.redis.zadd(this.countsKey(window), ...scores);
          await this.redis.expire(this.countsKey(window), this.settings.countsTtlSeconds);
        }
      } catch (error) {
        this.options.logger?.warn(`${this.settings.label}: write failed`, { error: error instanceof Error ? error.message : String(error) });
      }
    })();
    this.flushing = run;
    await run;
    if (this.flushing === run) this.flushing = null;
  }

  /** People per key in one window, the most first. */
  async read(window: number, limit = this.settings.maxKeys): Promise<Map<string, number>> {
    const flat = await this.redis.zrevrange(this.countsKey(window), 0, limit - 1, "WITHSCORES");
    const counts = new Map<string, number>();
    for (let i = 0; i + 1 < flat.length; i += 2) counts.set(flat[i]!, Number(flat[i + 1]) || 0);
    return counts;
  }

  /** Different people for a key over several windows together; with more keys, for all of them together. */
  people(key: string | string[], windows: number[]): Promise<number> {
    return this.redis.pfcount(...[key].flat().flatMap((one) => windows.map((window) => this.peopleKey(window, one))));
  }

  private countsKey(window: number): string {
    return `${this.settings.prefix}:counts:${window}`;
  }

  private peopleKey(window: number, key: string): string {
    return `${this.settings.prefix}:people:${window}:${key}`;
  }
}
