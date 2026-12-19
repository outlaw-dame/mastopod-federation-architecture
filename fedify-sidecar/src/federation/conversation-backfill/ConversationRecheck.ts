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
 * Bounded: each post is scheduled at most once a day, at most
 * `maxPerMinute` posts are scheduled a minute, and each poll takes at most
 * `batch` due posts. Kept in Valkey (a sorted set by due time), so a restart
 * loses nothing and replicas share the work.
 */
import { createHash } from "node:crypto";

export type RecheckProtocol = "ap" | "at";
export type RecheckHandler = (id: string) => Promise<unknown>;

export interface ConversationRecheckRedis {
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

const QUEUE_KEY = "conversation-recheck:v1:due";
const SEEN_PREFIX = "conversation-recheck:v1:seen:";
const RATE_PREFIX = "conversation-recheck:v1:rate:";
const MAX_ID_LENGTH = 2048;

/** Takes up to ARGV[2] members due by ARGV[1] and removes them, in one step (replicas never take the same one). */
const POP_DUE = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #items > 0 then redis.call('ZREM', KEYS[1], unpack(items)) end
return items
`;

export interface ConversationRecheckOptions {
  delaySeconds?: number;
  maxPerMinute?: number;
  batch?: number;
  pollMs?: number;
  now?: () => number;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  onEvent?: (event: "scheduled" | "duplicate" | "over_rate" | "run" | "failed") => void;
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
  async schedule(protocol: RecheckProtocol, id: string): Promise<boolean> {
    if (!id || id.length > MAX_ID_LENGTH) return false;
    try {
      const member = `${protocol} ${id}`;
      const seen = await this.redis.set(`${SEEN_PREFIX}${createHash("sha256").update(member).digest("hex")}`, "1", "EX", 24 * 60 * 60, "NX");
      if (seen !== "OK") {
        this.options.onEvent?.("duplicate");
        return false;
      }
      const now = (this.options.now ?? Date.now)();
      const minute = Math.floor(now / 60_000);
      const rateKey = `${RATE_PREFIX}${minute}`;
      const count = await this.redis.incr(rateKey);
      if (count === 1) await this.redis.expire(rateKey, 120);
      if (count > (this.options.maxPerMinute ?? 120)) {
        this.options.onEvent?.("over_rate");
        return false;
      }
      await this.redis.zadd(QUEUE_KEY, now + (this.options.delaySeconds ?? 3600) * 1000, member);
      this.options.onEvent?.("scheduled");
      return true;
    } catch (error) {
      this.options.logger?.warn("conversation recheck: schedule failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** Runs the second looks that are due. Exported for tests; start() calls it on a timer. */
  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    try {
      const now = (this.options.now ?? Date.now)();
      const due = await this.redis.eval(POP_DUE, 1, QUEUE_KEY, now, this.options.batch ?? 20) as string[];
      for (const member of Array.isArray(due) ? due : []) {
        const space = member.indexOf(" ");
        const protocol = member.slice(0, space) as RecheckProtocol;
        const handler = this.handlers.get(protocol);
        if (!handler) continue;
        try {
          await handler(member.slice(space + 1));
          this.options.onEvent?.("run");
        } catch (error) {
          // Not tried again: the backfill has its own retries and cooldowns, and a later reply starts it anyway.
          this.options.onEvent?.("failed");
          this.options.logger?.warn("conversation recheck: backfill failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return Array.isArray(due) ? due.length : 0;
    } catch (error) {
      this.options.logger?.warn("conversation recheck: poll failed", { error: error instanceof Error ? error.message : String(error) });
      return 0;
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
