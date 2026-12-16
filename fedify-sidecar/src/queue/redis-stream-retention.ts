/**
 * Portable Redis Streams work-queue retention for Valkey and Redis.
 *
 * Work streams are never trimmed by count. `XADD ... MAXLEN ~` can delete
 * entries that are still pending or have never been read (issue #144), so it
 * is not a safe way to bound memory for a work queue. Instead:
 *
 *  1. Admission: every producer appends through one Lua script that checks
 *     `XLEN + count <= capacity` before `XADD`. A full stream refuses the
 *     write with REDIS_STREAM_AT_CAPACITY, which callers surface as transient
 *     backpressure (HTTP 503 / leave the source pending), never as data loss.
 *  2. Delete-on-ack: each work stream has exactly one consumer group, so an
 *     acknowledged entry is no longer needed by anyone. `XACK` and `XDEL` run
 *     in one script, so `XLEN` equals real backlog plus in-flight work.
 *  3. History sweep: entries acknowledged by older builds (XACK only) are
 *     removed with `XTRIM MINID` below a safe floor computed from every
 *     group's oldest pending ID and last-delivered ID. Unread and pending
 *     entries are never below the floor.
 *
 * Every command used here exists in Redis >= 6.2 and in all Valkey releases,
 * so the same code runs on Valkey 9.x (BSD-3-Clause) and on Redis 7/8. It
 * deliberately does not depend on Redis 8.2's `ACKED` trim option, which
 * Valkey's XADD/XTRIM do not implement.
 */

export const REDIS_STREAM_AT_CAPACITY = "REDIS_STREAM_AT_CAPACITY";
export const REDIS_STREAM_GROUP_CARDINALITY = "REDIS_STREAM_GROUP_CARDINALITY";

/** Thrown (and matched) when a bounded stream refuses new work. */
export class RedisStreamCapacityError extends Error {
  readonly code = REDIS_STREAM_AT_CAPACITY;
  constructor(readonly streamKey: string, detail?: string) {
    super(`${REDIS_STREAM_AT_CAPACITY}: ${streamKey}${detail ? ` (${detail})` : ""}`);
    this.name = "RedisStreamCapacityError";
  }
}

/** A capacity refusal is infrastructure backpressure, not a business failure. */
export function isRedisStreamCapacityError(error: unknown): boolean {
  if (error instanceof RedisStreamCapacityError) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes(REDIS_STREAM_AT_CAPACITY);
}

/** Seconds a producer should wait before retrying a refused enqueue. */
export const REDIS_STREAM_RETRY_AFTER_SECONDS = 30;

/**
 * Lua: KEYS[1] stream; ARGV[1] capacity; ARGV[2] record count; then for each
 * record its field count followed by field/value pairs. Returns the new IDs.
 * The capacity check and every XADD run atomically.
 */
export const ADMIT_AND_APPEND_SCRIPT = String.raw`
local capacity = tonumber(ARGV[1])
local count = tonumber(ARGV[2])
if not capacity or capacity < 1 or not count or count < 1 then
  return redis.error_reply('ERR invalid stream admission arguments')
end
local length = redis.call('XLEN', KEYS[1])
if length + count > capacity then
  return redis.error_reply('${REDIS_STREAM_AT_CAPACITY} length=' .. length .. ' adding=' .. count .. ' capacity=' .. capacity)
end
local offset = 3
local ids = {}
for i = 1, count do
  local fieldCount = tonumber(ARGV[offset])
  if not fieldCount or fieldCount < 1 or fieldCount > 64 then
    return redis.error_reply('ERR invalid stream record field count')
  end
  offset = offset + 1
  local args = { KEYS[1], '*' }
  for f = 1, fieldCount do
    args[#args + 1] = ARGV[offset]
    args[#args + 1] = ARGV[offset + 1]
    offset = offset + 2
  end
  ids[i] = redis.call('XADD', unpack(args))
end
return ids
`;

/** Lua: KEYS[1] stream; ARGV[1] group; ARGV[2] entry ID. Returns XACK's count. */
export const ACK_AND_DELETE_SCRIPT = String.raw`
local acked = redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
redis.call('XDEL', KEYS[1], ARGV[2])
return acked
`;

/**
 * Lua fragment shared by scripts that must acknowledge inside a larger atomic
 * transition (delayed parking). Same contract as ACK_AND_DELETE_SCRIPT.
 */
export const LUA_ACK_AND_DELETE_FN = String.raw`
local function ackAndDelete(streamKey, group, id)
  local acked = redis.call('XACK', streamKey, group, id)
  redis.call('XDEL', streamKey, id)
  return acked
end
`;

/**
 * Lua: KEYS[1] stream; ARGV[1] LIMIT for approximate MINID trimming.
 * Computes the lowest ID any consumer group may still need and trims strictly
 * below it. With no consumer group nothing is trimmed (unread work could not
 * be told apart). Returns { trimmedCount, floorId or '' }.
 */
export const RECLAIM_ACKNOWLEDGED_HISTORY_SCRIPT = String.raw`
local function parseId(id)
  local ms, seq = string.match(id, '^(%d+)%-(%d+)$')
  if not ms then return nil end
  return tonumber(ms), tonumber(seq)
end
local function lessThan(a, b)
  local ams, aseq = parseId(a)
  local bms, bseq = parseId(b)
  if ams ~= bms then return ams < bms end
  return aseq < bseq
end
local function nextId(id)
  local ms, seq = parseId(id)
  return string.format('%.0f-%.0f', ms, seq + 1)
end
if redis.call('EXISTS', KEYS[1]) == 0 then return { 0, '' } end
local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
if #groups == 0 then return { 0, '' } end
local floor = nil
for _, group in ipairs(groups) do
  local name, lastDelivered = nil, nil
  for i = 1, #group, 2 do
    if group[i] == 'name' then name = group[i + 1] end
    if group[i] == 'last-delivered-id' then lastDelivered = group[i + 1] end
  end
  if not name or not lastDelivered or not parseId(lastDelivered) then
    return { 0, '' }
  end
  local candidate = nextId(lastDelivered)
  local summary = redis.call('XPENDING', KEYS[1], name)
  local oldestPending = summary[2]
  if oldestPending and oldestPending ~= false and parseId(oldestPending) and lessThan(oldestPending, candidate) then
    candidate = oldestPending
  end
  if floor == nil or lessThan(candidate, floor) then floor = candidate end
end
if floor == nil or floor == '0-1' then return { 0, floor or '' } end
local trimmed = redis.call('XTRIM', KEYS[1], 'MINID', '~', floor, 'LIMIT', ARGV[1])
return { trimmed, floor }
`;

/** Minimal eval surface shared by node-redis v4/v5 clients. */
export interface StreamEvalClient {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

export const MAX_ADMISSION_BATCH = 250;

/** Atomically append records if, and only if, the stream has room for all. */
export async function appendWithAdmission(
  redis: StreamEvalClient,
  streamKey: string,
  records: Array<Record<string, string>>,
  capacity: number,
): Promise<string[]> {
  if (records.length === 0) return [];
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new Error(`Invalid Redis Stream capacity for ${streamKey}`);
  }
  if (records.length > MAX_ADMISSION_BATCH) {
    throw new Error(`Redis Stream admission batch exceeds ${MAX_ADMISSION_BATCH} records`);
  }
  const args = [String(capacity), String(records.length)];
  for (const record of records) {
    const fields = Object.entries(record);
    if (fields.length < 1 || fields.length > 64) {
      throw new Error("Redis Stream record must have 1-64 fields");
    }
    args.push(String(fields.length));
    for (const [field, value] of fields) {
      if (typeof value !== "string") {
        throw new Error(`Redis Stream field ${field} must be a string`);
      }
      args.push(field, value);
    }
  }
  let result: unknown;
  try {
    result = await redis.eval(ADMIT_AND_APPEND_SCRIPT, { keys: [streamKey], arguments: args });
  } catch (error) {
    if (isRedisStreamCapacityError(error)) {
      throw new RedisStreamCapacityError(streamKey, error instanceof Error ? error.message : undefined);
    }
    throw error;
  }
  if (!Array.isArray(result) || result.length !== records.length ||
      !result.every((id) => typeof id === "string")) {
    throw new Error(`Unexpected Redis Stream admission result for ${streamKey}`);
  }
  return result as string[];
}

/** Admit exactly one record and return its stream ID. */
export async function appendOneWithAdmission(
  redis: StreamEvalClient,
  streamKey: string,
  records: [Record<string, string>],
  capacity: number,
): Promise<string> {
  const [id] = await appendWithAdmission(redis, streamKey, records, capacity);
  if (id === undefined) {
    throw new Error(`Unexpected Redis Stream admission result for ${streamKey}`);
  }
  return id;
}

/** Acknowledge and delete one entry of a single-group work stream. */
export async function ackAndDelete(
  redis: StreamEvalClient,
  streamKey: string,
  group: string,
  messageId: string,
): Promise<number> {
  const result = await redis.eval(ACK_AND_DELETE_SCRIPT, {
    keys: [streamKey],
    arguments: [group, messageId],
  });
  return typeof result === "number" ? result : Number(result ?? 0);
}

/** Remove entries every consumer group has already passed and acknowledged. */
export async function reclaimAcknowledgedHistory(
  redis: StreamEvalClient,
  streamKey: string,
  limit = 10_000,
): Promise<{ trimmed: number; floor: string }> {
  const result = await redis.eval(RECLAIM_ACKNOWLEDGED_HISTORY_SCRIPT, {
    keys: [streamKey],
    arguments: [String(limit)],
  });
  if (!Array.isArray(result)) return { trimmed: 0, floor: "" };
  return { trimmed: Number(result[0] ?? 0), floor: String(result[1] ?? "") };
}

/**
 * Remove metadata for a specifically identified, externally confirmed stopped
 * consumer. This is NOT an idle-consumer detector or automatic sweeper.
 * XPENDING and DELCONSUMER must execute together: DELCONSUMER alone discards
 * pending ownership, preventing normal XAUTOCLAIM recovery.
 * A missing consumer is an idempotent no-op; missing group/errors propagate.
 */
export const RETIRE_EMPTY_CONSUMER_SCRIPT = String.raw`
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], '-', '+', 1, ARGV[2])
if #pending ~= 0 then return 0 end
redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], ARGV[2])
return 1
`;

export async function retireConfirmedStoppedConsumer(
  redis: StreamEvalClient,
  streamKey: string,
  group: string,
  stoppedConsumer: string,
): Promise<"pending-preserved" | "empty-or-absent"> {
  if (!streamKey || !group || !stoppedConsumer) {
    throw new Error("Retirement requires an exact stream, group and stopped consumer identity");
  }
  const result = await redis.eval(RETIRE_EMPTY_CONSUMER_SCRIPT, {
    keys: [streamKey],
    arguments: [group, stoppedConsumer],
  });
  if (result === 0) return "pending-preserved";
  if (result === 1) return "empty-or-absent";
  throw new Error("Unexpected stopped-consumer retirement result");
}
