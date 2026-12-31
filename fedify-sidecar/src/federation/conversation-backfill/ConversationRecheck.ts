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
 * restart preserves in-flight work until its bounded lease expires, and replicas share the work.
 */
import { createHash } from "node:crypto";

export type RecheckProtocol = "ap" | "at";
/** Returns null when busy, or an explicit bounded delay for an existing thread cooldown. */
export type RecheckHandler = (id: string) => Promise<unknown>;
export interface RecheckCooldown { kind: "thread-cooldown"; retryAfterSeconds: number }
export const recheckCooldown = (retryAfterSeconds: number): RecheckCooldown => ({ kind: "thread-cooldown", retryAfterSeconds });
/** A retained AP frontier needs another actual pass, not a premature cooldown skip. */
export function apBackfillRecheckOutcome<T extends { skippedCooldown?: boolean; continuationPending?: boolean; incomplete?: boolean; truncated?: boolean; cooldownRetrySeconds?: number }>(
  result: T | null, defaultCooldownSeconds: number,
): T | RecheckCooldown | null {
  if (result?.skippedCooldown || result?.continuationPending) {
    return recheckCooldown(result.cooldownRetrySeconds ?? defaultCooldownSeconds);
  }
  return result?.incomplete && !result.truncated ? null : result;
}

function cooldownOf(result: unknown): number | null {
  if (!result || typeof result !== "object") return null;
  const value = result as Partial<RecheckCooldown>;
  return value.kind === "thread-cooldown" && typeof value.retryAfterSeconds === "number" &&
    Number.isSafeInteger(value.retryAfterSeconds) && value.retryAfterSeconds > 0 ? value.retryAfterSeconds : null;
}

export interface ConversationRecheckRedis {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

const QUEUE_PREFIX = "conversation-recheck:v2:due:";
const SEEN_PREFIX = "conversation-recheck:v1:seen:";
const RATE_PREFIX = "conversation-recheck:v1:rate:";
const MAX_ID_LENGTH = 2048;
const MAX_TRIES = 3;
const LEASE_MS = 120_000;

/**
 * KEYS[1] queue, KEYS[2] seen, KEYS[3] this minute's count.
 * ARGV[1] due time, ARGV[2] member, ARGV[3] per-minute cap, ARGV[4] backlog cap, ARGV[5] seen ttl, ARGV[6] attempt cap.
 * 1 scheduled, 0 already seen, -1 over the minute's cap, -2 queue full. Only a scheduled post is marked
 * seen, so one refused for rate or a full queue can be scheduled later.
 */
const SCHEDULE = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
local prefix, id = string.match(ARGV[2], '^([^ ]+) (.+)$')
local soon = string.find(prefix, 's', 1, true) and 's' or ''
for i = 1, tonumber(ARGV[6]) do
  if redis.call('ZSCORE', KEYS[1], tostring(i) .. soon .. ' ' .. id)
    or redis.call('ZSCORE', KEYS[1], tostring(i) .. 'l' .. soon .. ' ' .. id) then return 0 end
end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[4]) then return -2 end
local count = redis.call('INCR', KEYS[3])
if count == 1 then redis.call('EXPIRE', KEYS[3], 120) end
if count > tonumber(ARGV[3]) then return -1 end
redis.call('SET', KEYS[2], '1', 'EX', tonumber(ARGV[5]))
redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), ARGV[2])
return 1
`;

/**
 * One due item becomes a leased member in the same bounded sorted set. Score
 * is the lease expiry; a reclaimed lease consumes another attempt. Existing
 * unleased members remain readable, and the last prefix character still
 * denotes the "soon" kind for compatibility with the old queue format.
 */
const CLAIM_DUE = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1)
if #items == 0 then return {} end
local member = items[1]
local prefix, id = string.match(member, '^([^ ]+) (.+)$')
local tries = prefix and tonumber(string.match(prefix, '^%d+')) or nil
if not tries or tries < 1 then
  redis.call('ZREM', KEYS[1], member)
  return {'discarded'}
end
if string.find(prefix, 'l', 1, true) then tries = tries + 1 end
if tries > tonumber(ARGV[3]) then
  redis.call('ZREM', KEYS[1], member)
  return {'discarded'}
end
local soon = string.find(prefix, 's', 1, true) and 's' or ''
local leased = tostring(tries) .. 'l' .. soon .. ' ' .. id
-- Older releases could have queued two attempts for a single logical job.
-- Never overwrite another replica's current lease during that migration.
for i = 1, tonumber(ARGV[3]) do
  local other = tostring(i) .. 'l' .. soon .. ' ' .. id
  if other ~= member then
    local score = tonumber(redis.call('ZSCORE', KEYS[1], other))
    if score and score > tonumber(ARGV[1]) then
      redis.call('ZREM', KEYS[1], member)
      return {'discarded'}
    end
  end
end
redis.call('ZREM', KEYS[1], member)
redis.call('ZADD', KEYS[1], ARGV[2], leased)
return {leased, ARGV[2]}
`;

/** A lease can be renewed only by its current, unexpired owner. */
const RENEW = `
local score = tonumber(redis.call('ZSCORE', KEYS[1], ARGV[1]))
if not score or score ~= tonumber(ARGV[2]) or score <= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
return 1
`;

/** Ack or retry atomically and only while the same lease is current. */
const SETTLE = `
local score = tonumber(redis.call('ZSCORE', KEYS[1], ARGV[1]))
if not score or score ~= tonumber(ARGV[2]) or score <= tonumber(ARGV[3]) then return 0 end
redis.call('ZREM', KEYS[1], ARGV[1])
if ARGV[4] ~= '' then redis.call('ZADD', KEYS[1], 'NX', ARGV[5], ARGV[4]) end
return 1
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
  scheduleSoon(protocol: RecheckProtocol, id: string, minimumDelaySeconds?: number): Promise<boolean> {
    const minimum = typeof minimumDelaySeconds === "number" && Number.isSafeInteger(minimumDelaySeconds) && minimumDelaySeconds > 0
      ? minimumDelaySeconds : 0;
    const delay = Math.max(this.options.soonSeconds ?? 120, minimum);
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
        this.options.maxPerMinute ?? 30, this.options.maxBacklog ?? 5000, seenSeconds, MAX_TRIES));
      const event = result === 1 ? "scheduled" : result === 0 ? "duplicate" : result === -1 ? "over_rate" : "full";
      this.options.onEvent?.(event);
      return result === 1;
    } catch (error) {
      this.options.logger?.warn("conversation recheck: schedule failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** Runs due work for the protocols this replica implements, one leased item at a time. */
  async pollOnce(): Promise<number> {
    if (this.polling) return 0;
    this.polling = true;
    let taken = 0;
    try {
      for (const [protocol, handler] of this.handlers) {
        const queue = `${QUEUE_PREFIX}${protocol}`;
        for (let i = 0; i < (this.options.batch ?? 20); i++) {
          const now = this.now();
          const due = await this.redis.eval(CLAIM_DUE, 1, queue, now, now + LEASE_MS, MAX_TRIES) as string[];
          if (!Array.isArray(due) || !due.length) break;
          taken++;
          if (due[0] === "discarded") {
            this.options.onEvent?.("failed");
            this.options.logger?.warn("conversation recheck: discarded exhausted, malformed or duplicate member");
            continue;
          }
          const member = due[0]!;
          let expires = Number(due[1]);
          const space = member.indexOf(" ");
          const tries = Number.parseInt(member, 10);
          const soon = member[space - 1] === "s" ? "s" : "";
          const id = member.slice(space + 1);

          // Long backfills are renewed while running, but never after the
          // lease was lost. Await any in-flight heartbeat before settlement.
          let renewal: Promise<void> | null = null;
          let lost = false;
          const heartbeat = setInterval(() => {
            if (renewal || lost) return;
            const now = this.now();
            const next = now + LEASE_MS;
            renewal = this.redis.eval(RENEW, 1, queue, member, expires, now, next)
              .then(result => { if (Number(result) === 1) expires = next; else lost = true; })
              .catch(() => { lost = true; })
              .finally(() => { renewal = null; });
          }, LEASE_MS / 3);
          heartbeat.unref?.();
          let outcome: "busy" | "run" | "failed" = "failed";
          let delaySeconds = this.options.retryDelaySeconds ?? 600;
          try {
            const result = await handler(id);
            const cooldown = cooldownOf(result);
            outcome = result === null || cooldown !== null ? "busy" : "run";
            // Crash recovery can occur before the 15-minute thread claim
            // expires. Do not spend the final attempt on another guaranteed
            // cooldown skip: wait at least the configured claim duration.
            if (cooldown !== null) delaySeconds = Math.max(delaySeconds, cooldown);
          } catch (error) {
            this.options.logger?.warn("conversation recheck: backfill failed", { error: error instanceof Error ? error.message : String(error) });
          } finally {
            clearInterval(heartbeat);
            await renewal;
          }
          if (lost) continue;
          const settledAt = this.now();
          const retry = outcome === "busy" && tries < MAX_TRIES ? `${tries + 1}${soon} ${id}` : "";
          const settled = await this.redis.eval(SETTLE, 1, queue, member, expires, settledAt,
            retry, settledAt + delaySeconds * 1000);
          if (Number(settled) === 1) this.options.onEvent?.(outcome);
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

  private now(): number { return (this.options.now ?? Date.now)(); }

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
