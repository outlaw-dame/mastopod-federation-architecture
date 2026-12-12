/**
 * Reads the Pod sequencer's frames (Phase 3 contract §4, activity-pods `repo-http.mts`):
 *
 *   GET /internal/atproto/repo/events?cursor=<seq>&limit=<n<=1000>&wait=<ms<=25000>
 *     200 application/vnd.atproto.frames: per event a 4-byte big-endian length, then the frame bytes, in seq order,
 *         every seq > cursor. No cursor: from the newest (no backlog). Long-polls up to `wait` ms when nothing is newer.
 *         Headers: Atproto-Seq-Head (latest seq), Atproto-Seq-Oldest (oldest retained seq),
 *         Atproto-Outdated-Cursor: true when the cursor was below the oldest retained seq (answered from the oldest).
 *     400 {"error":"FutureCursor"} for a cursor above the head.
 *
 * served by the shard named by ATPROTO_SEQUENCER_SHARD (default "0") with the same Bearer ACTIVITYPODS_TOKEN as every
 * other internal repository call (through HttpPodRepoClient, which refuses redirects and keeps the token out of
 * errors).
 *
 * The frames are complete subscribeRepos WebSocket messages, numbered by the sequencer. The sidecar never re-encodes
 * or renumbers them: it only reads each frame's `seq` to keep its place, and refuses (fails closed on) anything that
 * is not a well-formed, increasing sequence.
 *
 * PodSequencerTail is the one long-poll loop per process: it follows the head and hands every frame to the
 * subscription manager, which fans out to all subscribers. While the sequencer is unreachable it backs off and
 * subscribers simply wait; nothing is invented.
 */

import { DefaultAtFirehoseDecoder } from '../ingress/AtFirehoseDecoder.js';
import { AT_SYNC_MAX_FRAME_BYTES } from '../ingress/AtExternalFirehosePayloadLimits.js';
import { PodRepoError, type PodRepoClient } from '../repo/PodRepoClient.js';

export const SEQUENCER_FRAMES_CONTENT_TYPE = 'application/vnd.atproto.frames';
export const SEQUENCER_MAX_LIMIT = 1000;
export const SEQUENCER_MAX_WAIT_MS = 25_000;

export interface SequencerFrame {
  seq: number;
  /** The complete WebSocket message, exactly as the sequencer stored it. */
  bytes: Uint8Array;
}

export interface SequencerEventsPage {
  /** Atproto-Seq-Head. */
  head: number;
  /** Atproto-Seq-Oldest, when given. */
  oldest: number | null;
  /** Atproto-Outdated-Cursor: the cursor was older than the retained window. */
  outdated: boolean;
  /** The page's frames as they arrive; read once. Throws SequencerProtocolError on a malformed answer. */
  frames(): AsyncGenerator<SequencerFrame>;
  /** Stop reading and release the request. */
  cancel(): void;
}

export interface SequencerEventsRequest {
  cursor?: number;
  limit?: number;
  waitMs?: number;
  signal?: AbortSignal;
}

/** What the subscription manager reads backfill from. */
export interface SequencerEventSource {
  openEvents(request: SequencerEventsRequest): Promise<SequencerEventsPage>;
}

/** The cursor is ahead of the sequencer's head. */
export class FutureCursorError extends Error {
  public constructor() {
    super('Cursor is ahead of the sequencer head');
    this.name = 'FutureCursorError';
  }
}

/** The sequencer's answer broke the contract (bad framing, a seq out of order, missing headers). */
export class SequencerProtocolError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SequencerProtocolError';
  }
}

export interface PodSequencerClientOptions {
  podRepo: Pick<PodRepoClient, 'openShardRequest'>;
  /** ATPROTO_SEQUENCER_SHARD. */
  shardId: string;
  /** Largest single frame accepted (bytes). Default: the Sync 1.1 frame cap, 5,000,000. */
  maxFrameBytes?: number;
  /** Time allowed beyond `wait` for the answer's headers (ms). Default 15 s. */
  headersGraceMs?: number;
  /** Longest a page's body may take to arrive, beyond `wait` (ms). Default 120 s. */
  bodyMaxMs?: number;
}

export class PodSequencerClient implements SequencerEventSource {
  private readonly decoder = new DefaultAtFirehoseDecoder();
  private readonly maxFrameBytes: number;
  private readonly headersGraceMs: number;
  private readonly bodyMaxMs: number;

  public constructor(private readonly options: PodSequencerClientOptions) {
    this.maxFrameBytes = options.maxFrameBytes ?? AT_SYNC_MAX_FRAME_BYTES;
    this.headersGraceMs = options.headersGraceMs ?? 15_000;
    this.bodyMaxMs = options.bodyMaxMs ?? 120_000;
  }

  public get shardId(): string {
    return this.options.shardId;
  }

  public async openEvents(request: SequencerEventsRequest): Promise<SequencerEventsPage> {
    const cursor = request.cursor;
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
      throw new RangeError('cursor must be a non-negative integer');
    }
    const limit = clampInt(request.limit ?? SEQUENCER_MAX_LIMIT, 1, SEQUENCER_MAX_LIMIT);
    const waitMs = clampInt(request.waitMs ?? 0, 0, SEQUENCER_MAX_WAIT_MS);

    // One controller for the whole exchange: the caller going away, the headers deadline, or the body cap.
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (request.signal?.aborted) controller.abort();
    request.signal?.addEventListener('abort', onCallerAbort, { once: true });
    const headersTimer = setTimeout(() => controller.abort(), waitMs + this.headersGraceMs);
    const bodyTimer = setTimeout(() => controller.abort(), waitMs + this.bodyMaxMs);
    bodyTimer.unref?.();
    const release = () => {
      clearTimeout(headersTimer);
      clearTimeout(bodyTimer);
      request.signal?.removeEventListener('abort', onCallerAbort);
    };

    let response: Response;
    try {
      response = await this.options.podRepo.openShardRequest(this.options.shardId, 'events', {
        query: {
          ...(cursor !== undefined ? { cursor: String(cursor) } : {}),
          limit: String(limit),
          wait: String(waitMs),
        },
        signal: controller.signal,
        accept: SEQUENCER_FRAMES_CONTENT_TYPE,
      });
    } catch (error) {
      release();
      if (error instanceof PodRepoError && error.status === 400 && error.error === 'FutureCursor') {
        throw new FutureCursorError();
      }
      throw error;
    } finally {
      clearTimeout(headersTimer);
    }

    const fail = (message: string): never => {
      controller.abort();
      release();
      void response.body?.cancel().catch(() => undefined);
      throw new SequencerProtocolError(message);
    };
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!type.startsWith(SEQUENCER_FRAMES_CONTENT_TYPE)) fail('Sequencer answered events with an unexpected content type');
    const head = parseSeqHeader(response.headers.get('atproto-seq-head'));
    if (head === null) fail('Sequencer answered events without a valid Atproto-Seq-Head');
    const oldest = parseSeqHeader(response.headers.get('atproto-seq-oldest'));
    const outdated = (response.headers.get('atproto-outdated-cursor') ?? '').trim().toLowerCase() === 'true';

    const body = response.body;
    const decoder = this.decoder;
    const maxFrameBytes = this.maxFrameBytes;
    let consumed = false;

    async function* frames(): AsyncGenerator<SequencerFrame> {
      if (consumed) throw new Error('A sequencer page can be read once');
      consumed = true;
      let completed = false;
      try {
        if (!body) {
          completed = true;
          return;
        }
        const reader = body.getReader();
        let buffer: Uint8Array = new Uint8Array(0);
        let previous = cursor ?? -1;
        let count = 0;
        try {
          for (;;) {
            // Emit every complete frame in the buffer.
            for (;;) {
              if (buffer.length < 4) break;
              const length = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0, false);
              if (length === 0 || length > maxFrameBytes) {
                throw new SequencerProtocolError(`Sequencer frame length ${length} is out of bounds`);
              }
              if (buffer.length < 4 + length) break;
              const bytes = buffer.slice(4, 4 + length);
              buffer = buffer.subarray(4 + length);
              let seq: number;
              try {
                seq = decoder.decodeHeader(bytes).seq;
              } catch {
                throw new SequencerProtocolError('Sequencer frame is not a well-formed firehose message');
              }
              if (!Number.isSafeInteger(seq) || seq <= 0 || seq <= previous) {
                throw new SequencerProtocolError('Sequencer frames are not in increasing seq order after the cursor');
              }
              count += 1;
              if (count > limit) throw new SequencerProtocolError('Sequencer answered more frames than the limit');
              previous = seq;
              yield { seq, bytes };
            }
            const next = await reader.read();
            if (next.done) break;
            buffer = buffer.length === 0 ? next.value : concat(buffer, next.value);
            if (buffer.length > maxFrameBytes + 4 + next.value.length) {
              // Never hold more than one frame and one chunk.
              throw new SequencerProtocolError('Sequencer frame exceeds the frame cap');
            }
          }
          if (buffer.length !== 0) throw new SequencerProtocolError('Sequencer answer ended inside a frame');
          completed = true;
        } finally {
          if (!completed) {
            controller.abort();
            void reader.cancel().catch(() => undefined);
          }
        }
      } catch (error) {
        if (error instanceof SequencerProtocolError) throw error;
        if (controller.signal.aborted && !request.signal?.aborted) {
          throw new PodRepoError(503, 'ShardUnavailable', 'Sequencer did not finish the answer in time', true);
        }
        throw error;
      } finally {
        release();
      }
    }

    return {
      head: head as number,
      oldest,
      outdated,
      frames,
      cancel: () => {
        controller.abort();
        release();
        if (!consumed) void body?.cancel().catch(() => undefined);
      },
    };
  }
}

// ---------------------------------------------------------------------------
// The tail loop
// ---------------------------------------------------------------------------

export interface PodSequencerTailLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface PodSequencerTailOptions {
  source: SequencerEventSource;
  /** Every new frame, in seq order. Called synchronously; must not block. */
  onFrame(frame: SequencerFrame): void;
  /**
   * The tail lost its place (the sequencer's head went below it, or it fell out of the retained window): live
   * subscribers may have a gap and must reconnect with their cursor.
   */
  onReset?(reason: 'future-cursor' | 'outdated-cursor'): void;
  logger?: PodSequencerTailLogger;
  /** Long-poll wait per request (ms). Default 25 s, the contract's maximum. */
  waitMs?: number;
  /** Frames per request. Default 1000. */
  limit?: number;
  /** First backoff delay after a failure (ms). Default 500 ms; doubles to backoffMaxMs, ±20 % jitter. */
  backoffBaseMs?: number;
  /** Longest backoff delay (ms). Default 30 s. */
  backoffMaxMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const NOOP_LOGGER: PodSequencerTailLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

export class PodSequencerTail {
  private readonly logger: PodSequencerTailLogger;
  private readonly waitMs: number;
  private readonly limit: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private cursor: number | null = null;
  private healthy = false;
  private failures = 0;
  private readyWaiters: Array<() => void> = [];
  private everReady = false;

  public constructor(private readonly options: PodSequencerTailOptions) {
    this.logger = options.logger ?? NOOP_LOGGER;
    this.waitMs = clampInt(options.waitMs ?? SEQUENCER_MAX_WAIT_MS, 0, SEQUENCER_MAX_WAIT_MS);
    this.limit = clampInt(options.limit ?? SEQUENCER_MAX_LIMIT, 1, SEQUENCER_MAX_LIMIT);
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    this.backoffMaxMs = options.backoffMaxMs ?? 30_000;
    this.sleep = options.sleep ?? abortableSleep;
  }

  /** The last seq handed on (or the head it started from); null before the first answer. */
  public get position(): number | null {
    return this.cursor;
  }

  /** Whether the last request to the sequencer succeeded. */
  public get isHealthy(): boolean {
    return this.healthy;
  }

  /** Resolves once the sequencer has answered for the first time (never rejects; stays pending while it is down). */
  public whenReady(): Promise<void> {
    if (this.everReady) return Promise.resolve();
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  public start(): void {
    if (this.loop) return;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.loop = this.run(signal).catch((error: unknown) => {
      // run() handles every error itself; this is only a last guard so the loop can never crash the process.
      this.logger.error('ATProto sequencer tail stopped unexpectedly', { error: errorMessage(error) });
    });
  }

  public async stop(): Promise<void> {
    this.controller?.abort();
    const loop = this.loop;
    this.loop = null;
    this.controller = null;
    await loop;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.pollOnce(signal);
        if (!this.healthy) {
          this.logger.info('ATProto sequencer reachable; firehose is live', {
            position: this.cursor,
            afterFailures: this.failures,
          });
        }
        this.healthy = true;
        this.failures = 0;
        this.markReady();
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof FutureCursorError) {
          // The sequencer's head is below our position: it was reset or restored from an older copy. Seqs we handed
          // out may now mean other events, so start again from its newest and have every subscriber reconnect with
          // its own cursor (which then gets FutureCursor or a correct backfill).
          this.logger.error('ATProto sequencer head is behind the firehose position; following its newest again', {
            position: this.cursor,
          });
          this.cursor = null;
          this.options.onReset?.('future-cursor');
          await this.backoff(signal);
          continue;
        }
        this.healthy = false;
        this.failures += 1;
        // One line on the first failure and then every 10th, so an outage does not flood the log.
        if (this.failures === 1 || this.failures % 10 === 0) {
          this.logger.warn('ATProto sequencer unavailable; firehose subscribers wait (fail closed)', {
            failures: this.failures,
            position: this.cursor,
            error: errorMessage(error),
          });
        }
        await this.backoff(signal);
      }
    }
  }

  private async pollOnce(signal: AbortSignal): Promise<void> {
    // Without a position, ask once without waiting: the answer's head is where following starts (no backlog), and
    // the sequencer counts as answering at once rather than after a full long-poll.
    const page = await this.options.source.openEvents({
      ...(this.cursor !== null ? { cursor: this.cursor } : {}),
      limit: this.limit,
      waitMs: this.cursor === null ? 0 : this.waitMs,
      signal,
    });
    try {
      if (this.cursor !== null && page.outdated) {
        // We fell out of the retained window (a long outage): there is a gap for live subscribers.
        this.logger.error('ATProto firehose fell behind the sequencer window; live subscribers must reconnect', {
          position: this.cursor,
          oldest: page.oldest,
        });
        this.options.onReset?.('outdated-cursor');
      }
      const startedEmpty = this.cursor === null;
      let sawFrame = false;
      for await (const frame of page.frames()) {
        sawFrame = true;
        this.cursor = frame.seq;
        try {
          this.options.onFrame(frame);
        } catch (error) {
          this.logger.error('Firehose fan-out failed for a frame', { seq: frame.seq, error: errorMessage(error) });
        }
      }
      // With no cursor the sequencer answers only what is newer than its head: start from that head.
      if (startedEmpty && !sawFrame) this.cursor = page.head;
    } finally {
      page.cancel();
    }
  }

  private async backoff(signal: AbortSignal): Promise<void> {
    const attempt = Math.max(1, this.failures);
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(attempt - 1, 16));
    const jittered = Math.round(delay * (0.8 + Math.random() * 0.4));
    await this.sleep(jittered, signal).catch(() => undefined);
  }

  private markReady(): void {
    if (this.everReady) return;
    this.everReady = true;
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseSeqHeader(value: string | null): number | null {
  if (value === null || !/^\s*\d{1,16}\s*$/.test(value)) return null;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
