import { MediaPipelineError, NonRetryableMediaPipelineError, RetryableMediaPipelineError, isLikelyTransientError } from './errorHandling';
import { calculateExponentialBackoffDelayMs } from './retry';

/** Explicit origin-respect policy: a longer instruction is quarantined, never
 * shortened into a retry. A normal retry remains bounded by worker retry cap;
 * only a valid origin floor can extend that delay up to one hour. */
export const MAX_REMOTE_RETRY_AFTER_MS = 60 * 60_000;
export const MAX_REMOTE_QUARANTINE_MS = 7 * 24 * 60 * 60_000;

export function parseRemoteRetryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const imf = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const obsolete = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  const asctime = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value);
  if (!imf && !obsolete && !asctime) return undefined;
  const match = imf ?? obsolete ?? asctime!;
  const month = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].indexOf(match[asctime ? 2 : 3]!);
  const day = Number(match[asctime ? 3 : 2]);
  let year = Number(match[asctime ? 7 : 4]);
  if (obsolete) {
    const current = new Date(now).getUTCFullYear();
    year += Math.floor(current / 100) * 100;
    if (year > current + 50) year -= 100;
    else if (year < current - 49) year += 100;
  }
  const hour = Number(match[asctime ? 4 : 5]), minute = Number(match[asctime ? 5 : 6]), second = Number(match[asctime ? 6 : 7]);
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, second, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day ||
      date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second ||
      ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][date.getUTCDay()] !== match[1]!.slice(0,3)) return undefined;
  return Math.max(0, date.getTime() - now);
}

interface RemoteResponse {
  status: number;
  headers: { get(name: string): string | null };
  body?: { cancel(): Promise<unknown> } | null;
}

/** One source attempt per durable queue attempt. No nested remote HTTP
 * retry loop or waiting on an origin throttle while holding a worker slot. */
export async function fetchMediaResponseOnce<T extends RemoteResponse>(operation: () => Promise<T>, now = Date.now): Promise<T> {
  let response: T;
  try { response = await operation(); } catch (cause) {
    if (cause instanceof MediaPipelineError || (!isLikelyTransientError(cause) &&
      !(cause instanceof Error && isLikelyTransientError(cause.cause)))) throw cause;
    throw new RetryableMediaPipelineError({ code: 'FETCH_TRANSIENT_FAILURE', message: 'Transient remote fetch transport failure', cause });
  }
  if (response.status >= 500 || response.status === 429 || response.status === 408 || response.status === 425) {
    const observedAt = now();
    const delay = parseRemoteRetryAfterMs(response.headers.get('retry-after'), observedAt);
    await response.body?.cancel().catch(() => undefined);
    if (delay !== undefined && delay > MAX_REMOTE_RETRY_AFTER_MS) {
      throw new NonRetryableMediaPipelineError({
        code: 'FETCH_RETRY_AFTER_EXCEEDS_POLICY',
        message: 'Remote Retry-After exceeds one-hour automatic retry policy; retained for review',
        statusCode: response.status,
        retryNotBeforeMs: observedAt + Math.min(delay, MAX_REMOTE_QUARANTINE_MS)
      });
    }
    throw new RetryableMediaPipelineError({
      code: 'FETCH_TRANSIENT_FAILURE',
      message: `Transient fetch failure: ${response.status}`,
      statusCode: response.status,
      ...(delay !== undefined ? { retryNotBeforeMs: observedAt + delay } : {})
    });
  }
  return response;
}

export function scheduledMediaRetryDelayMs(attempt: number, base: number, max: number, error: unknown, now = Date.now()): number {
  const ordinary = calculateExponentialBackoffDelayMs(attempt, base, max);
  const notBefore = error instanceof MediaPipelineError ? error.retryNotBeforeMs : undefined;
  if (notBefore === undefined) return ordinary;
  const floor = Math.max(0, notBefore - now);
  if (!Number.isFinite(floor) || floor > MAX_REMOTE_RETRY_AFTER_MS) {
    // Only the typed fetch helper should supply this value. Don't silently
    // clamp unexpected instructions or accept an unbounded scheduled retry.
    throw Error('Invalid remote retry deadline');
  }
  const nominal = Math.max(ordinary, floor);
  const cap = floor > max ? Math.max(max, MAX_REMOTE_RETRY_AFTER_MS) : max;
  const spread = Math.min(60_000, Math.ceil(floor * 0.1), Math.max(0, cap - nominal));
  return nominal + Math.floor(Math.random() * (spread + 1));
}
