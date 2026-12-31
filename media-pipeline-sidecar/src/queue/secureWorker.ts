import { hostname } from 'node:os';
import { config } from '../config/config';
import { logger } from '../logger';
import { MediaStreams } from '../contracts/MediaStreams';
import { logJobDone, logJobFailed } from './jobOutcome';
import { ackOwnedAndDelete, moveOwnedToDlq, isStreamCapacityError, ensureSingleWorkGroup } from './streamRetention';
import { initRedis, redis } from './redisClient';
import { assertPrivateMediaConfig } from '../storage/filebaseClient';
import { canScheduleRetry, drainDueRetries, retryAttemptForMessage, scheduleRetry } from './retryScheduler';
import { errorCode, errorMessage, errorStatusCode, isRetryableError } from '../utils/errorHandling';
import { sanitizeMessageForDlq } from '../utils/messageSanitization';
import { calculateExponentialBackoffDelayMs, sleep } from '../utils/retry';

interface WorkerEnvelope {
  id: string;
  message: Record<string, string>;
}

interface BatchHandlerResult {
  handledMessageIds?: string[];
  failedMessages?: WorkerEnvelope[];
}

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 */
export async function runSecureWorker(params: {
  stream: string;
  group: string;
  consumer: string;
  readCount?: number;
  blockMs?: number;
  stopSignal?: AbortSignal;
  handler: (message: Record<string, string>) => Promise<void>;
  batchHandler?: (messages: WorkerEnvelope[]) => Promise<BatchHandlerResult | void>;
}): Promise<void> {
  // Refuse to start a worker whose private-media settings would publish
  // private media (shared bucket, IPFS provider, missing signing secret).
  assertPrivateMediaConfig();
  await initRedis();
  await ensureSingleWorkGroup(params.stream, params.group);
  // Blocking reads get a connection of their own. XREADGROUP BLOCK holds the
  // connection it runs on, so on the shared client it would stall every other
  // command, and every other worker when several run in one process
  // (src/workers/allWorkers.ts).
  const blockingRedis = redis.duplicate();
  blockingRedis.on('error', (err) => {
    logger.error({ err, stream: params.stream }, 'redis-blocking-error');
  });
  await blockingRedis.connect();
  const consumerId = `${params.consumer}-${hostname()}-${process.pid}`;
  let failureStreak = 0;
  let claimCursor = '0-0';
  const readCount = params.readCount ?? config.workerReadCount;
  const blockMs = params.blockMs ?? config.workerBlockMs;

  try {
    while (!params.stopSignal?.aborted) {
      try {
        await drainDueRetries(params.stream, Math.max(readCount, config.pendingClaimBatchSize));

        const reclaimed = await redis.xAutoClaim(
          params.stream,
          params.group,
          consumerId,
          config.pendingMinIdleMs,
          claimCursor,
          { COUNT: Math.max(readCount, config.pendingClaimBatchSize) }
        );

        claimCursor = reclaimed.nextId;
        const reclaimedMessages = reclaimed.messages
          .filter((message): message is WorkerEnvelope => Boolean(message))
          .map((message) => ({ id: message.id, message: message.message }));

        if (reclaimedMessages.length > 0) {
          await processMessages({ ...params, consumer: consumerId }, reclaimedMessages);
        }

        const result = await blockingRedis.xReadGroup(
          params.group,
          consumerId,
          [{ key: params.stream, id: '>' }],
          { COUNT: readCount, BLOCK: blockMs }
        );

        if (!result) { failureStreak = 0; continue; }
        if (params.stopSignal?.aborted) {
          break;
        }

        for (const stream of result) {
          const streamMessages = stream.messages.map((message) => ({
            id: message.id,
            message: message.message
          }));
          if (streamMessages.length > 0) {
            await processMessages({ ...params, consumer: consumerId }, streamMessages);
          }
        }

        failureStreak = 0;
      } catch (err) {
        if (params.stopSignal?.aborted) {
          break;
        }
        failureStreak += 1;
        const backoffMs = calculateBackoffMs(failureStreak);
        logger.error({
          stream: params.stream,
          group: params.group,
          consumer: consumerId,
          backoffMs,
          failureStreak,
          err
        }, 'worker-loop-error');
        await sleep(backoffMs);
      }
    }
  } finally {
    await blockingRedis.quit().catch(() => undefined);
  }
}

async function processMessages(
  params: {
    stream: string;
    group: string;
    consumer: string;
    handler: (message: Record<string, string>) => Promise<void>;
    batchHandler?: (messages: WorkerEnvelope[]) => Promise<BatchHandlerResult | void>;
  },
  messages: WorkerEnvelope[]
): Promise<void> {
  if (messages.length === 0) {
    return;
  }

  if (params.batchHandler && messages.length > 1) {
    let result: BatchHandlerResult | void = undefined;
    let handled = false;
    try {
      result = await params.batchHandler(messages);
      handled = true;
    } catch (err) {
      // Backpressure must leave the original batch pending. Do not replay it
      // within the same pass or spend a business retry on capacity.
      if (isStreamCapacityError(err)) throw err;
      logger.warn({
        stream: params.stream,
        group: params.group,
        count: messages.length,
        error: errorMessage(err),
        code: errorCode(err)
      }, 'worker-batch-fallback-to-single');
    }
    if (handled) {
      const handledMessageIds = result?.handledMessageIds ?? messages.map((message) => message.id);
      const failedMessages = result?.failedMessages ?? [];
      // An uncertain ACK is infrastructure failure, not a handler failure.
      // Do not rerun a successfully handled batch in the same pass.
      await ackOwnedAndDelete(params.stream, params.group, params.consumer, handledMessageIds);
      for (const failedMessage of failedMessages) {
        await processMessage(params.stream, params.group, params.consumer, failedMessage, params.handler);
      }
      return;
    }
  }

  for (const envelope of messages) {
    await processMessage(params.stream, params.group, params.consumer, envelope, params.handler);
  }
}

async function processMessage(
  stream: string,
  group: string,
  consumer: string,
  envelope: WorkerEnvelope,
  handler: (message: Record<string, string>) => Promise<void>
): Promise<void> {
  const startedAtMs = Date.now();
  const job = { stream, group, messageId: envelope.id, retryAttempt: retryAttemptForMessage(envelope.message) };
  try {
    await handler(envelope.message);
  } catch (err) {
    if (isStreamCapacityError(err)) {
      // A downstream stream or the DLQ is full: backpressure, not a media
      // failure. Leave the source pending; the loop backs off and reclaims it.
      throw err;
    }
    const retryable = isRetryableError(err);
    const retryAttempts = retryAttemptForMessage(envelope.message);

    if (retryable && canScheduleRetry(envelope.message)) {
      // Parking and ACK are one owner-fenced operation. A transport failure
      // may mean it committed; propagate to the loop (never fall into DLQ).
      const scheduled = await scheduleRetry(stream, group, consumer, envelope.id, envelope.message, err);
      if (scheduled) {
        logger.warn({
          stream,
          group,
          messageId: envelope.id,
          retryAttempt: scheduled.attempt,
          dueAt: new Date(scheduled.dueAtMs).toISOString(),
          errorCode: errorCode(err)
        }, 'worker-message-scheduled-retry');
      }
      return;
    }

    const dlqPayload = {
      stream,
      messageId: envelope.id,
      error: errorMessage(err),
      errorCode: errorCode(err),
      retryable: String(retryable),
      retryAttempts: String(retryAttempts),
      retriesExhausted: String(retryable && !canScheduleRetry(envelope.message)),
      statusCode: String(errorStatusCode(err) || ''),
      failedAt: new Date().toISOString(),
      payload: JSON.stringify(sanitizeMessageForDlq(envelope.message))
    };

    if (!await moveOwnedToDlq(stream, group, consumer, envelope.id, MediaStreams.DLQ, config.dlqMaxLen, dlqPayload)) return;
    logJobFailed(logger, job, {
      error: dlqPayload.error,
      errorCode: dlqPayload.errorCode,
      statusCode: dlqPayload.statusCode,
      retryable,
      retriesExhausted: retryable && !canScheduleRetry(envelope.message)
    });
    return;
  }
  // Once the handler succeeds, ACK errors go to the loop's backoff, not to
  // the business retry/DLQ path. A pending entry may still be reclaimed.
  if (await ackOwnedAndDelete(stream, group, consumer, [envelope.id])) {
    logJobDone(logger, job, startedAtMs);
  }
}

function calculateBackoffMs(failureStreak: number): number {
  return calculateExponentialBackoffDelayMs(
    Math.max(0, failureStreak - 1),
    500,
    30_000
  );
}
