/**
 * One log line for how each media job ended, so an upload's outcome can be seen without reading the DLQ.
 * Fields are ids, codes and timings only: never the message payload, which can hold URLs and tokens.
 */
export interface OutcomeLogger {
  info: (fields: Record<string, unknown>, message: string) => void;
  error: (fields: Record<string, unknown>, message: string) => void;
}

export interface JobRef {
  stream: string;
  group: string;
  messageId: string;
  retryAttempt: number;
}

export function logJobDone(log: OutcomeLogger, job: JobRef, startedAtMs: number, nowMs = Date.now()): void {
  log.info({ ...job, durationMs: Math.max(0, nowMs - startedAtMs) }, 'worker-message-done');
}

export function logJobFailed(
  log: OutcomeLogger,
  job: JobRef,
  failure: { error: string; errorCode: string; statusCode: string; retryable: boolean; retriesExhausted: boolean }
): void {
  log.error({ ...job, ...failure, error: safeErrorText(failure.error) }, 'worker-message-failed');
}

/** Drops query strings and fragments from URLs in an error (they can carry signatures) and caps its length. */
export function safeErrorText(text: string, max = 300): string {
  const cleaned = String(text ?? '').replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/g, '$1?…');
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}
