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
  await redis.eval(ACK_AND_DELETE, { keys: [stream], arguments: [group, ...ids] });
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
