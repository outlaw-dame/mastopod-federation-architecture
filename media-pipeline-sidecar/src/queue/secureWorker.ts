import { hostname } from 'node:os';
import { config } from '../config/config';
import { logger } from '../logger';
import { MediaStreams } from '../contracts/MediaStreams';
import { logJobDone, logJobFailed, type JobRef } from './jobOutcome';
import { ackOwnedAndDelete, moveOwnedToDlq, isStreamCapacityError, ensureSingleWorkGroup, readPendingTerminal, claimPendingWithCleanup } from './streamRetention';
import { initRedis, redis } from './redisClient';
import { assertPrivateMediaConfig } from '../storage/filebaseClient';
import { canScheduleRetry, drainDueRetries, retryAttemptForMessage, scheduleRetry } from './retryScheduler';
import { errorCode, errorMessage, errorStatusCode, isRetryableError, MediaPipelineError } from '../utils/errorHandling';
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

        const reclaimed = await claimPendingWithCleanup(
          params.stream,
          params.group,
          consumerId,
          config.pendingMinIdleMs,
          claimCursor,
          Math.max(readCount, config.pendingClaimBatchSize)
        );

        claimCursor = reclaimed.nextId;
        const reclaimedMessages = reclaimed.messages;

        if (reclaimedMessages.length > 0) {
          await processMessages({ ...params, consumer: consumerId }, reclaimedMessages, true);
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
  messages: WorkerEnvelope[],
  reclaimed = false
): Promise<void> {
  if (messages.length === 0) {
    return;
  }

  // Keep terminal entries out of any batch handler on reclaim. The current
  // origin fetch worker is single-message, but a later batch implementation
  // must not bypass a recorded terminal outcome.
  if (reclaimed && params.batchHandler && messages.length > 1) {
    const markers = await Promise.all(messages.map(envelope => readPendingTerminal(params.stream, envelope.id)));
    const remaining: WorkerEnvelope[] = [];
    for (const [index, envelope] of messages.entries()) {
      if (markers[index] !== undefined) {
        await processMessage(params.stream, params.group, params.consumer, envelope, params.handler, true);
      } else {
        remaining.push(envelope);
      }
    }
    messages = remaining;
    if (messages.length === 0) return;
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
        await processMessage(params.stream, params.group, params.consumer, failedMessage, params.handler, reclaimed);
      }
      return;
    }
  }

  for (const envelope of messages) {
    await processMessage(params.stream, params.group, params.consumer, envelope, params.handler, reclaimed);
  }
}

export async function processMessage(
  stream: string,
  group: string,
  consumer: string,
  envelope: WorkerEnvelope,
  handler: (message: Record<string, string>) => Promise<void>,
  reclaimed = false,
  dlq: { stream: string; capacity: number } = { stream: MediaStreams.DLQ, capacity: config.dlqMaxLen }
): Promise<void> {
  const startedAtMs = Date.now();
  const job = { stream, group, messageId: envelope.id, retryAttempt: retryAttemptForMessage(envelope.message) };
  // Fresh XREADGROUP '>' entries cannot have pending terminal metadata. Only
  // the reclaim path needs the read; the fetch worker has no batch handler.
  if (reclaimed) {
    const stored = await readPendingTerminal(stream, envelope.id);
    if (stored !== undefined) {
      const terminal = parsePendingTerminal(stored, job);
      await finishTerminal(job, consumer, envelope, terminal, dlq, stored);
      return;
    }
  }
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

    const terminal: DeadLetterMetadata = {
      stream,
      messageId: envelope.id,
      error: errorMessage(err),
      errorCode: errorCode(err),
      retryable: String(retryable),
      retryAttempts: String(retryAttempts),
      retriesExhausted: String(retryable && !canScheduleRetry(envelope.message)),
      statusCode: String(errorStatusCode(err) || ''),
      failedAt: new Date().toISOString()
    };
    const deadline = err instanceof MediaPipelineError ? err.retryNotBeforeMs : undefined;
    if (deadline !== undefined) {
      if (!Number.isSafeInteger(deadline) || deadline <= 0) throw Error('Invalid terminal origin retry deadline');
      terminal.retryNotBeforeMs = String(deadline);
    }
    // Store only terminal failure metadata (not a second copy of the source
    // payload) inside the owner-fenced transition. It survives a full DLQ.
    await finishTerminal(job, consumer, envelope, terminal, dlq,
      deadline === undefined ? undefined : JSON.stringify(terminal));
    return;
  }
  // Once the handler succeeds, ACK errors go to the loop's backoff, not to
  // the business retry/DLQ path. A pending entry may still be reclaimed.
  if (await ackOwnedAndDelete(stream, group, consumer, [envelope.id])) {
    logJobDone(logger, job, startedAtMs);
  }
}

interface DeadLetterMetadata {
  stream: string;
  messageId: string;
  error: string;
  errorCode: string;
  retryable: string;
  retryAttempts: string;
  retriesExhausted: string;
  statusCode: string;
  failedAt: string;
  retryNotBeforeMs?: string;
}

function parsePendingTerminal(raw: string, job: JobRef): DeadLetterMetadata {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw Error('Invalid pending terminal metadata');
  const terminal = parsed as DeadLetterMetadata;
  const required = ['stream', 'messageId', 'error', 'errorCode', 'retryable', 'retryAttempts', 'retriesExhausted',
    'statusCode', 'failedAt', 'retryNotBeforeMs'] as const;
  if (Object.keys(terminal).length !== required.length || required.some(key => typeof terminal[key] !== 'string') ||
      terminal.stream !== job.stream || terminal.messageId !== job.messageId ||
      terminal.retryAttempts !== String(job.retryAttempt) ||
      !['true', 'false'].includes(terminal.retryable) || !['true', 'false'].includes(terminal.retriesExhausted) ||
      !Number.isSafeInteger(Number(terminal.retryNotBeforeMs)) || Number(terminal.retryNotBeforeMs) <= 0) {
    throw Error('Invalid pending terminal metadata');
  }
  return terminal;
}

async function finishTerminal(
  job: JobRef,
  consumer: string,
  envelope: WorkerEnvelope,
  terminal: DeadLetterMetadata,
  dlq: { stream: string; capacity: number },
  persisted?: string
): Promise<void> {
  // A terminal source is never fetched again by reclaim, even when the
  // origin floor expires. Capacity may recover sooner; moving to DLQ does
  // not contact the origin. Explicit operator review remains separate.
  const dlqPayload = { ...terminal, payload: JSON.stringify(sanitizeMessageForDlq(envelope.message)) };
  if (!await moveOwnedToDlq(job.stream, job.group, consumer, envelope.id, dlq.stream, dlq.capacity, dlqPayload, persisted)) return;
  logJobFailed(logger, job, {
    error: terminal.error,
    errorCode: terminal.errorCode,
    statusCode: terminal.statusCode,
    retryable: terminal.retryable === 'true',
    retriesExhausted: terminal.retriesExhausted === 'true'
  });
}

function calculateBackoffMs(failureStreak: number): number {
  return calculateExponentialBackoffDelayMs(
    Math.max(0, failureStreak - 1),
    500,
    30_000
  );
}
