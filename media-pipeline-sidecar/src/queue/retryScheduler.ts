import { randomUUID } from 'node:crypto';
import { config } from '../config/config';
import { errorCode, errorMessage } from '../utils/errorHandling';
import { scheduledMediaRetryDelayMs } from '../utils/remoteFetchRetry';
import { parkOwnedRetry, promoteDueRetries } from './streamRetention';

const RETRY_ATTEMPT_FIELD = '_retryAttempt';
const RETRY_AT_FIELD = '_retryAt';
const RETRY_FIRST_FAILED_AT_FIELD = '_retryFirstFailedAt';
const RETRY_LAST_ERROR_CODE_FIELD = '_retryLastErrorCode';
const RETRY_LAST_ERROR_MESSAGE_FIELD = '_retryLastErrorMessage';
const MAX_RETRY_ERROR_MESSAGE_LENGTH = 256;

interface ScheduledRetryMember {
  id: string;
  message: Record<string, string>;
}

export function retryAttemptForMessage(message: Record<string, string>): number {
  const parsed = Number.parseInt(message[RETRY_ATTEMPT_FIELD] || '0', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export function canScheduleRetry(message: Record<string, string>): boolean {
  return retryAttemptForMessage(message) < config.workerMaxScheduledRetries;
}

export async function scheduleRetry(
  stream: string,
  group: string,
  consumer: string,
  sourceId: string,
  message: Record<string, string>,
  error: unknown
): Promise<{ attempt: number; dueAtMs: number } | null> {
  if (!canScheduleRetry(message)) return null;
  const nextAttempt = retryAttemptForMessage(message) + 1;
  const now = Date.now();
  const delayMs = scheduledMediaRetryDelayMs(
    nextAttempt - 1,
    config.workerRetryBaseDelayMs,
    config.workerRetryMaxDelayMs,
    error,
    now
  );
  const dueAtMs = now + delayMs;
  const scheduledMessage = {
    ...message,
    [RETRY_ATTEMPT_FIELD]: String(nextAttempt),
    [RETRY_AT_FIELD]: new Date(dueAtMs).toISOString(),
    [RETRY_FIRST_FAILED_AT_FIELD]: message[RETRY_FIRST_FAILED_AT_FIELD] || new Date().toISOString(),
    [RETRY_LAST_ERROR_CODE_FIELD]: errorCode(error),
    [RETRY_LAST_ERROR_MESSAGE_FIELD]: truncateRetryErrorMessage(errorMessage(error))
  };

  const parked = await parkOwnedRetry(stream, group, consumer, sourceId, retrySetKey(stream), dueAtMs,
    JSON.stringify({ id: randomUUID(), message: scheduledMessage } satisfies ScheduledRetryMember));
  if (!parked) return null;

  return {
    attempt: nextAttempt,
    dueAtMs
  };
}

export async function drainDueRetries(stream: string, limit: number): Promise<number> {
  if (limit <= 0) {
    return 0;
  }
  // Atomic promotion (ZREM + XADD in one script) under stream admission, so a
  // crash or a full stream can no longer lose a popped retry.
  return promoteDueRetries(retrySetKey(stream), stream, config.streamMaxLen, limit);
}

function retrySetKey(stream: string): string {
  return `${stream}:retry`;
}


function truncateRetryErrorMessage(message: string): string {
  if (message.length <= MAX_RETRY_ERROR_MESSAGE_LENGTH) {
    return message;
  }

  return `${message.slice(0, MAX_RETRY_ERROR_MESSAGE_LENGTH - 3)}...`;
}
