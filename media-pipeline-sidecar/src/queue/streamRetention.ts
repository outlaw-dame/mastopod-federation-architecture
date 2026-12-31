import { redis } from './redisClient';

/**
 * Portable work-queue retention for Valkey and Redis (issue #144 / #152).
 *
 * Media work streams are never trimmed by count: `XADD MAXLEN ~` can delete
 * pending or never-read jobs. Producers are admitted only while the stream
 * has room, and each single-group stream deletes an entry when it is
 * acknowledged, so XLEN equals real backlog. Every command used here exists
 * on Redis >= 6.2 and on all Valkey releases (no Redis 8.2 ACKED option).
 */
export const STREAM_AT_CAPACITY = 'REDIS_STREAM_AT_CAPACITY';

export class StreamCapacityError extends Error {
  readonly code = STREAM_AT_CAPACITY;
  constructor(readonly stream: string, detail?: string) {
    super(`${STREAM_AT_CAPACITY}: ${stream}${detail ? ` (${detail})` : ''}`);
    this.name = 'StreamCapacityError';
  }
}

export function isStreamCapacityError(error: unknown): boolean {
  if (error instanceof StreamCapacityError) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes(STREAM_AT_CAPACITY);
}

const ADMIT_AND_APPEND = `
local capacity = tonumber(ARGV[1])
local length = redis.call('XLEN', KEYS[1])
if length + 1 > capacity then
  return redis.error_reply('${STREAM_AT_CAPACITY} length=' .. length .. ' capacity=' .. capacity)
end
local args = { KEYS[1], '*' }
for i = 2, #ARGV do args[#args + 1] = ARGV[i] end
return redis.call('XADD', unpack(args))
`;

const ACK_AND_DELETE = `
for i = 2, #ARGV do
  if redis.call('HEXISTS', KEYS[2], ARGV[i]) == 1 then
    return redis.error_reply('ERR pending terminal entry requires DLQ transition')
  end
end
local acked = redis.call('XACK', KEYS[1], ARGV[1], unpack(ARGV, 2))
redis.call('XDEL', KEYS[1], unpack(ARGV, 2))
return acked
`;

/** Atomically append one record if the stream is below capacity. */
export async function appendWithAdmission(
  stream: string,
  payload: Record<string, string>,
  capacity: number
): Promise<string> {
  const fields = Object.entries(payload);
  if (fields.length === 0) throw new Error('Stream record must have at least one field');
  const args = [String(capacity)];
  for (const [field, value] of fields) args.push(field, String(value));
  try {
    return String(await redis.eval(ADMIT_AND_APPEND, { keys: [stream], arguments: args }));
  } catch (error) {
    if (isStreamCapacityError(error)) {
      throw new StreamCapacityError(stream, error instanceof Error ? error.message : undefined);
    }
    throw error;
  }
}

/** Acknowledge and delete entries of a single-group work stream. */
export async function ackAndDelete(stream: string, group: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await redis.eval(ACK_AND_DELETE, { keys: [stream, pendingTerminalKey(stream)], arguments: [group, ...ids] });
}

/** Enforce single-group deletion semantics before starting any worker.
 * The check and creation share one server operation, including concurrent startup. */
export async function ensureSingleWorkGroup(stream: string, group: string): Promise<void> {
  await redis.eval(`
if redis.call('EXISTS', KEYS[1]) == 1 then
  local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
  if #groups > 0 then
    if #groups ~= 1 then return redis.error_reply('ERR media work stream has multiple consumer groups') end
    for i = 1, #groups[1], 2 do
      if groups[1][i] == 'name' and groups[1][i+1] == ARGV[1] then return 1 end
    end
    return redis.error_reply('ERR media work stream has a different consumer group')
  end
  if redis.call('HLEN', KEYS[2]) > 0 then
    return redis.error_reply('ERR media work stream lost its group with pending terminal metadata')
  end
else
  -- No source stream exists: its metadata cannot belong to live source IDs.
  redis.call('DEL', KEYS[2])
end
redis.call('XGROUP', 'CREATE', KEYS[1], ARGV[1], '0', 'MKSTREAM')
return 1
`, { keys: [stream, pendingTerminalKey(stream)], arguments: [group] });
}

// All owner-checked transitions inspect the exact pending ID, not merely the
// group. A stale worker must not ACK/delete work reclaimed by another replica.
const OWNERSHIP_GUARD = `
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[3], ARGV[3], 1)
if #pending ~= 1 or pending[1][1] ~= ARGV[3] or pending[1][2] ~= ARGV[2] then
  return 0
end
`;
const OWNED_ACK = `
local count = 0
local hasTerminal = redis.call('EXISTS', KEYS[2]) == 1
for i = 3, #ARGV do
  local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[i], ARGV[i], 1)
  if #pending == 1 and pending[1][1] == ARGV[i] and pending[1][2] == ARGV[2] and
     (not hasTerminal or redis.call('HEXISTS', KEYS[2], ARGV[i]) == 0) then
    redis.call('XACK', KEYS[1], ARGV[1], ARGV[i])
    redis.call('XDEL', KEYS[1], ARGV[i])
    count = count + 1
  end
end
return count
`;
const OWNED_PARK = OWNERSHIP_GUARD + `
if redis.call('HEXISTS', KEYS[3], ARGV[3]) == 1 then return 0 end
redis.call('ZADD', KEYS[2], ARGV[4], ARGV[5])
redis.call('XACK', KEYS[1], ARGV[1], ARGV[3])
redis.call('XDEL', KEYS[1], ARGV[3])
return 1
`;
const OWNED_DLQ = OWNERSHIP_GUARD + `
-- Persist a terminal origin deadline before testing DLQ capacity or writing
-- the DLQ. A full DLQ or uncertain response must not re-run the HTTP attempt.
-- This is metadata of the existing pending ID, not another work queue.
local prior = redis.call('HGET', KEYS[3], ARGV[3])
if prior and prior ~= ARGV[5] then
  return redis.error_reply('ERR pending terminal evidence mismatch')
end
if not prior and ARGV[5] ~= '' then
  redis.call('HSET', KEYS[3], ARGV[3], ARGV[5])
end
if redis.call('XLEN', KEYS[2]) + 1 > tonumber(ARGV[4]) then
  return redis.error_reply('${STREAM_AT_CAPACITY} DLQ full')
end
local args = { KEYS[2], '*' }
for i = 6, #ARGV do args[#args + 1] = ARGV[i] end
redis.call('XADD', unpack(args))
redis.call('XACK', KEYS[1], ARGV[1], ARGV[3])
redis.call('XDEL', KEYS[1], ARGV[3])
redis.call('HDEL', KEYS[3], ARGV[3])
return 1
`;

export async function ackOwnedAndDelete(stream: string, group: string, consumer: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  return Number(await redis.eval(OWNED_ACK, { keys: [stream, pendingTerminalKey(stream)], arguments: [group, consumer, ...ids] }));
}

/** Park a retry, ACK and delete in one broker transition. A lost response may
 * mean it committed; replaying the same source ID is harmless. */
export async function parkOwnedRetry(
  stream: string, group: string, consumer: string, id: string, retrySet: string, dueAt: number, member: string
): Promise<boolean> {
  return Number(await redis.eval(OWNED_PARK, {
    keys: [stream, retrySet, pendingTerminalKey(stream)], arguments: [group, consumer, id, String(dueAt), member]
  })) === 1;
}

export async function moveOwnedToDlq(
  stream: string, group: string, consumer: string, id: string, dlq: string, capacity: number,
  payload: Record<string, string>, terminalMetadata?: string
): Promise<boolean> {
  const fields = Object.entries(payload);
  if (!fields.length || !Number.isSafeInteger(capacity) || capacity < 1) throw Error('Invalid DLQ admission');
  const args = [group, consumer, id, String(capacity), terminalMetadata ?? ''];
  for (const [field, value] of fields) args.push(field, String(value));
  return Number(await redis.eval(OWNED_DLQ, { keys: [stream, dlq, pendingTerminalKey(stream)], arguments: args })) === 1;
}

/** One field per terminal pending source entry; retained until its owner-fenced
 * source transition succeeds. No TTL can expire it while the DLQ remains full. */
export function pendingTerminalKey(stream: string): string {
  return `${stream}:pending-terminal`;
}

export async function readPendingTerminal(stream: string, id: string): Promise<string | undefined> {
  return (await redis.hGet(pendingTerminalKey(stream), id)) ?? undefined;
}

/** Preserve the XAUTOCLAIM cursor and remove metadata for exact deleted IDs
 * reported by the broker. node-redis 4.7 discards the third reply element, so
 * handle it server-side in the same claim operation; never scan unrelated keys.
 * Redis 6.2 replies with two elements; its missing-entry payloads are checked
 * against the source stream before removing metadata. */
export async function claimPendingWithCleanup(
  stream: string, group: string, consumer: string, idleMs: number, cursor: string, count: number
): Promise<{ nextId: string; messages: { id: string; message: Record<string, string> }[]; removedMetadata: number }> {
  const result = await redis.eval(`
local claimed = redis.call('XAUTOCLAIM', KEYS[1], ARGV[1], ARGV[2], ARGV[3], ARGV[4], 'COUNT', ARGV[5])
local removed = 0
if claimed[3] then
  for _, id in ipairs(claimed[3]) do
    removed = removed + redis.call('HDEL', KEYS[2], id)
  end
else
  for _, entry in ipairs(claimed[2]) do
    if entry[2] == false and #redis.call('XRANGE', KEYS[1], entry[1], entry[1], 'COUNT', 1) == 0 then
      removed = removed + redis.call('HDEL', KEYS[2], entry[1])
    end
  end
end
return { claimed[1], claimed[2], removed }
`, { keys: [stream, pendingTerminalKey(stream)], arguments: [group, consumer, String(idleMs), cursor, String(count)] });
  if (!Array.isArray(result) || typeof result[0] !== 'string' || !Array.isArray(result[1])) {
    throw Error('Invalid media pending claim reply');
  }
  const messages: { id: string; message: Record<string, string> }[] = [];
  for (const entry of result[1] as unknown[]) {
    if (entry === null) continue;
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') throw Error('Invalid media pending claim entry');
    const fields: unknown = entry[1];
    if (fields === null || fields === false) continue;
    if (!Array.isArray(fields) || fields.length % 2 !== 0 || fields.some(value => typeof value !== 'string')) {
      throw Error('Invalid media pending claim fields');
    }
    const pairs: [string, string][] = [];
    for (let index = 0; index < fields.length; index += 2) pairs.push([fields[index] as string, fields[index + 1] as string]);
    messages.push({ id: entry[0], message: Object.fromEntries(pairs) });
  }
  return { nextId: result[0], messages, removedMetadata: Number(result[2]) };
}

/**
 * Atomically promote due retries while the stream has room. Due retries that
 * do not fit stay in the retry set. Malformed members are discarded (as before).
 */
const PROMOTE_DUE_RETRIES = `
-- Check due work before inspecting stream capacity. Do not fetch
-- scheduled payloads when the ready stream has no admission room.
if redis.call('ZCOUNT', KEYS[1], '-inf', ARGV[1]) == 0 then return 0 end
local room = tonumber(ARGV[2]) - redis.call('XLEN', KEYS[2])
if room <= 0 then return 0 end
local limit = math.min(room, tonumber(ARGV[3]))
local members = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, limit)
local promoted = 0
for _, member in ipairs(members) do
  local ok, parsed = pcall(cjson.decode, member)
  if ok and type(parsed) == 'table' and type(parsed.message) == 'table' then
    local args = { KEYS[2], '*' }
    for field, value in pairs(parsed.message) do
      if type(field) == 'string' and type(value) == 'string' then
        args[#args + 1] = field
        args[#args + 1] = value
      end
    end
    if #args > 2 then
      redis.call('XADD', unpack(args))
      promoted = promoted + 1
    end
  end
  redis.call('ZREM', KEYS[1], member)
end
return promoted
`;

export async function promoteDueRetries(
  retrySet: string,
  stream: string,
  capacity: number,
  limit: number,
  nowMs = Date.now()
): Promise<number> {
  const result = await redis.eval(PROMOTE_DUE_RETRIES, {
    keys: [retrySet, stream],
    arguments: [String(nowMs), String(capacity), String(limit)]
  });
  return typeof result === 'number' ? result : Number(result ?? 0);
}
