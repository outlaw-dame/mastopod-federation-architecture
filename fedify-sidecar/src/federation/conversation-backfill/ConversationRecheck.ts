/**
 * One more look at a new post's conversation, some time after it arrived.
 *
 * A post that just arrived has no replies yet, so the conversation backfill
 * has nothing to bring in for it. When nobody here follows its author (a post
 * that came in only for a followed hashtag), its replies won't be delivered to
 * us either: they rarely carry the tag. So such a post is looked at once more,
 * an hour later by default, through the same backfill (its replies, from their
 * own servers or PDSes, within the backfill's own limits).
 *
 * Bounded: each post is scheduled at most once a day; at most `maxPerMinute`
 * of each kind are scheduled a minute (default 30, under the drain rate of `batch` per
 * `pollMs`, 40 a minute by default); the queue holds at most `maxBacklog`
 * posts per protocol, and new ones are refused when it is full. Each protocol
 * has its own queue, and a replica takes only from the queues it has a
 * backfill for. When the backfill is busy, the post goes back on the queue a
 * little later, at most twice; a post whose first pass could not start waits
 * there too, for a few minutes (`scheduleSoon`). Kept in Valkey (a sorted set by due time), so a
 * restart loses only the batch being worked on, and replicas share the work.
 */
import { createHash } from "node:crypto";

export type RecheckProtocol = "ap" | "at";
/** Returns null when the backfill was busy and could not run (the post is tried again later). */
export type RecheckHandler = (id: string) => Promise<unknown>;

export interface ConversationRecheckRedis {
  zadd(key: string, score: number, member: string): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

const QUEUE_PREFIX = "conversation-recheck:v2:due:";
const SEEN_PREFIX = "conversation-recheck:v1:seen:";
const RATE_PREFIX = "conversation-recheck:v1:rate:";
const MAX_ID_LENGTH = 2048;
const MAX_TRIES = 3;

/**
 * KEYS[1] queue, KEYS[2] seen, KEYS[3] this minute's count.
 * ARGV[1] due time, ARGV[2] member, ARGV[3] per-minute cap, ARGV[4] backlog cap, ARGV[5] seen ttl.
 * 1 scheduled, 0 already seen, -1 over the minute's cap, -2 queue full. Only a scheduled post is marked
 * seen, so one refused for rate or a full queue can be scheduled later.
 */
const SCHEDULE = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[4]) then return -2 end
local count = redis.call('INCR', KEYS[3])
if count == 1 then redis.call('EXPIRE', KEYS[3], 120) end
if count > tonumber(ARGV[3]) then return -1 end
redis.call('SET', KEYS[2], '1', 'EX', tonumber(ARGV[5]))
redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), ARGV[2])
return 1
`;

/** Takes up to ARGV[2] members due by ARGV[1] and removes them, in one step (replicas never take the same one). */
const POP_DUE = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #items > 0 then redis.call('ZREM', KEYS[1], unpack(items)) end
return items
`;

export interface ConversationRecheckOptions {
  delaySeconds?: number;
  /** How long a post waits whose first pass could not start. */
  soonSeconds?: number;
  maxPerMinute?: number;
  maxBacklog?: number;
  /** How long a post waits before another try when the backfill was busy. */
  retryDelaySeconds?: number;
  batch?: number;
  pollMs?: number;
  now?: () => number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  onEvent?: (event: "scheduled" | "duplicate" | "over_rate" | "full" | "run" | "busy" | "failed") => void;
}

export class ConversationRecheck {
  private readonly handlers = new Map<RecheckProtocol, RecheckHandler>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(private readonly redis: ConversationRecheckRedis, private readonly options: ConversationRecheckOptions = {}) {}

  /** The backfill that runs the second look for a protocol. */
  register(protocol: RecheckProtocol, handler: RecheckHandler): void {
    this.handlers.set(protocol, handler);
  }

  /** Schedules the second look for a post (an https URI or an at:// URI). Never throws. */
  schedule(protocol: RecheckProtocol, id: string): Promise<boolean> {
    return this.put(protocol, id, "", this.options.delaySeconds ?? 3600, 24 * 60 * 60);
  }

  /** The first look at a post's conversation, when the backfill was busy as it came in or was opened. Never throws. */
  scheduleSoon(protocol: RecheckProtocol, id: string): Promise<boolean> {
    const delay = this.options.soonSeconds ?? 120;
    return this.put(protocol, id, " soon", delay, delay);
  }

  private async put(protocol: RecheckProtocol, id: string, kind: string, delaySeconds: number, seenSeconds: number): Promise<boolean> {
    if (!id || id.length > MAX_ID_LENGTH) return false;
    try {
      const now = (this.options.now ?? Date.now)();
      const seenKey = `${SEEN_PREFIX}${createHash("sha256").update(`${protocol} ${id}${kind}`).digest("hex")}`;
      // Each kind has its own cap and its own place in the queue, so neither takes the other's.
      const rateKey = `${RATE_PREFIX}${Math.floor(now / 60_000)}${kind.trim()}`;
      const result = Number(await this.redis.eval(SCHEDULE, 3, `${QUEUE_PREFIX}${protocol}`, seenKey, rateKey,
        now + delaySeconds * 1000, `1${kind ? "s" : ""} ${id}`,
        this.options.maxPerMinute ?? 30, this.options.maxBacklog ?? 5000, seenSeconds));
      const event = result === 1 ? "scheduled" : result === 0 ? "duplicate" : result === -1 ? "over_rate" : "full";
      this.options.onEvent?.(event);
      return result === 1;
    } catch (error) {
      this.options.logger?.warn("conversation recheck: schedule failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** Runs the second looks that are due, for the protocols this replica has a backfill for. Exported for tests. */
  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    let taken = 0;
    try {
      const now = (this.options.now ?? Date.now)();
      for (const [protocol, handler] of this.handlers) {
        const queue = `${QUEUE_PREFIX}${protocol}`;
        const due = await this.redis.eval(POP_DUE, 1, queue, now, this.options.batch ?? 20) as string[];
        for (const member of Array.isArray(due) ? due : []) {
          taken++;
          const space = member.indexOf(" ");
          const tries = Number.parseInt(member, 10) || 1;
          const soon = member[space - 1] === "s" ? "s" : "";
          const id = member.slice(space + 1);
          try {
            if ((await handler(id)) === null) {
              // The backfill was busy: back on the queue a little later, a few times at most.
              this.options.onEvent?.("busy");
              if (tries < MAX_TRIES) {
                await this.redis.zadd(queue, now + (this.options.retryDelaySeconds ?? 600) * 1000, `${tries + 1}${soon} ${id}`);
              }
            } else {
              this.options.onEvent?.("run");
            }
          } catch (error) {
            // Not tried again: the backfill has its own retries and cooldowns, and a later reply starts it anyway.
            this.options.onEvent?.("failed");
            this.options.logger?.warn("conversation recheck: backfill failed", { error: error instanceof Error ? error.message : String(error) });
          }
        }
      }
      return taken;
    } catch (error) {
      this.options.logger?.warn("conversation recheck: poll failed", { error: error instanceof Error ? error.message : String(error) });
      return taken;
    } finally {
      this.polling = false;
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pollOnce(), this.options.pollMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
