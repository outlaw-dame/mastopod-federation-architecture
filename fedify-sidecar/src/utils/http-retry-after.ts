/** Shared HTTP Retry-After policy for native and Fedify adapter delivery.
 * Up to twelve hours is a supported automatic origin floor. A valid longer
 * instruction is represented by a bounded sentinel, not truncated into an
 * early retry; the worker retains it for expiry-only terminal disposition.
 */
export const MAX_ACCEPTED_RETRY_AFTER_MS = 12 * 60 * 60 * 1000;
export const RETRY_AFTER_EXCEEDS_POLICY_MS = MAX_ACCEPTED_RETRY_AFTER_MS + 1;

function boundedOriginFloor(ms: number): number {
  return ms > MAX_ACCEPTED_RETRY_AFTER_MS ? RETRY_AFTER_EXCEEDS_POLICY_MS : ms;
}

export function parseRetryAfterMs(
  retryAfterHeader: string | string[] | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  const raw = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
  if (typeof raw !== "string" || !raw) return undefined;

  const value = raw.trim();
  // HTTP delay-seconds is an integer, not a parseInt prefix. Do not let JS
  // Date.parse reinterpret malformed numeric forms as calendar dates.
  if (/^[0-9]+$/.test(value)) {
    return boundedOriginFloor(Number(value) * 1000);
  }
  const imf = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), ([0-9]{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT$/.exec(value);
  const rfc850 = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), ([0-9]{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT$/.exec(value);
  const asctime = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [0-9]|[0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})$/.exec(value);
  if (!imf && !rfc850 && !asctime) return undefined;

  // HTTP obsolete two-digit years use a rolling 50-year window. asctime
  // is also UTC, regardless of the runtime's local timezone.
  const parts = imf ?? rfc850 ?? asctime!;
  const day = Number(parts[asctime ? 3 : 2]);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(parts[asctime ? 2 : 3]!);
  let year = Number(parts[asctime ? 7 : 4]);
  if (rfc850) {
    const currentYear = new Date(nowMs).getUTCFullYear();
    year += Math.floor(currentYear / 100) * 100;
    if (year > currentYear + 50) year -= 100;
    else if (year < currentYear - 49) year += 100;
  }
  const hour = Number(parts[asctime ? 4 : 5]);
  const minute = Number(parts[asctime ? 5 : 6]);
  const second = Number(parts[asctime ? 6 : 7]);
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month, day);
  parsed.setUTCHours(hour, minute, second, 0);
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month || parsed.getUTCDate() !== day ||
      parsed.getUTCHours() !== hour || parsed.getUTCMinutes() !== minute || parsed.getUTCSeconds() !== second ||
      ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][parsed.getUTCDay()] !== parts[1]!.slice(0, 3)) return undefined;
  const asDateMs = parsed.getTime();

  const delta = Math.max(0, asDateMs - nowMs);
  return boundedOriginFloor(delta);
}

