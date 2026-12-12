/**
 * com.atproto.sync.subscribeRepos subscribers, fed from the Pod sequencer (Phase 3 contract §5).
 *
 * Every frame comes from the sequencer, already numbered and encoded, and is forwarded byte for byte. The sidecar
 * numbers nothing and keeps no replay store: a cursor is answered by reading the sequencer's `events` endpoint, then
 * the subscriber joins the live fan-out of the one PodSequencerTail loop of the process.
 *
 * Per subscriber:
 *   - No cursor: live frames from now on.
 *   - Cursor: backfill from the sequencer page by page (honouring Atproto-Outdated-Cursor by first sending the
 *     `#info {name: "OutdatedCursor"}` frame), then the live frames that arrived meanwhile (buffered, de-duplicated
 *     by seq), then live. A cursor ahead of the head gets the `FutureCursor` error frame and is closed.
 *   - A consumer that cannot keep up (its socket buffer or its backfill-time queue grows past the caps, or one send
 *     does not complete in time) gets the `ConsumerTooSlow` error frame and is closed. One slow subscriber never
 *     holds up the others: live sends are queued on each socket, not awaited.
 *   - While the sequencer is unreachable, subscribers wait (fail closed). A backfill whose reads keep failing is
 *     closed with 1011 so the client reconnects with its cursor later; no frame is ever invented.
 */

import { encodeErrorFrame, encodeInfoFrame } from './FirehoseControlFrames.js';
import {
  FutureCursorError,
  SEQUENCER_MAX_LIMIT,
  type SequencerEventSource,
  type SequencerFrame,
} from './PodSequencerClient.js';

export interface FirehoseSubscriber {
  id: string;
  cursor?: number;
  /** Queue one message on the socket; resolves once it is handed to the OS (that is the backpressure signal). */
  send(data: Uint8Array): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
  /** Bytes queued on the socket and not yet sent (ws `bufferedAmount`). */
  bufferedAmount?(): number;
}

export interface AtFirehoseSubscriptionManager {
  attach(subscriber: FirehoseSubscriber): Promise<void>;
  detach(subscriberId: string): Promise<void>;
}

export interface SequencerFirehoseLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface SequencerFirehoseOptions {
  /** Frames per backfill read. Default 1000. */
  backfillPageLimit?: number;
  /** Live frames queued for one subscriber while it backfills, at most. Default 10,000. */
  maxPendingFrames?: number;
  /** Bytes of live frames queued for one subscriber while it backfills, at most. Default 64 MB. */
  maxPendingBytes?: number;
  /** Bytes buffered on a live subscriber's socket, at most. Default 16 MB. */
  maxBufferedBytes?: number;
  /** Longest one backfill send may wait for the socket (ms). Default 30 s. */
  sendTimeoutMs?: number;
  /** Attempts to read one backfill page before giving up on the subscriber. Default 3. */
  backfillAttempts?: number;
  /** First retry delay of a backfill read (ms), doubled per attempt. Default 500 ms. */
  backfillRetryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: SequencerFirehoseLogger;
}

const WS_CLOSE_POLICY_VIOLATION = 1008;
const WS_CLOSE_TRY_AGAIN_LATER = 1013;
const WS_CLOSE_INTERNAL_ERROR = 1011;

interface SubscriberState {
  subscriber: FirehoseSubscriber;
  live: boolean;
  /** Highest seq sent to this subscriber (or its cursor). */
  lastSeq: number;
  pending: SequencerFrame[];
  pendingBytes: number;
  closed: boolean;
}

class SubscriberGone extends Error {}

export class SequencerFirehoseSubscriptionManager implements AtFirehoseSubscriptionManager {
  private readonly subscribers = new Map<string, SubscriberState>();
  private readonly backfillPageLimit: number;
  private readonly maxPendingFrames: number;
  private readonly maxPendingBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly sendTimeoutMs: number;
  private readonly backfillAttempts: number;
  private readonly backfillRetryBaseMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger?: SequencerFirehoseLogger;

  public constructor(
    private readonly source: SequencerEventSource,
    options: SequencerFirehoseOptions = {},
  ) {
    this.backfillPageLimit = Math.min(SEQUENCER_MAX_LIMIT, Math.max(1, Math.trunc(options.backfillPageLimit ?? SEQUENCER_MAX_LIMIT)));
    this.maxPendingFrames = options.maxPendingFrames ?? 10_000;
    this.maxPendingBytes = options.maxPendingBytes ?? 64 * 1024 * 1024;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 16 * 1024 * 1024;
    this.sendTimeoutMs = options.sendTimeoutMs ?? 30_000;
    this.backfillAttempts = Math.max(1, options.backfillAttempts ?? 3);
    this.backfillRetryBaseMs = options.backfillRetryBaseMs ?? 500;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.logger = options.logger;
  }

  public get size(): number {
    return this.subscribers.size;
  }

  public async attach(subscriber: FirehoseSubscriber): Promise<void> {
    if (!subscriber.id || typeof subscriber.id !== 'string') {
      throw new Error('Subscriber id must be a non-empty string');
    }
    const cursor = subscriber.cursor;
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
      await subscriber.close(WS_CLOSE_POLICY_VIOLATION, 'Invalid cursor: must be a non-negative integer');
      return;
    }

    const state: SubscriberState = {
      subscriber,
      live: cursor === undefined,
      lastSeq: cursor ?? 0,
      pending: [],
      pendingBytes: 0,
      closed: false,
    };
    // Registered before the backfill starts, so every live frame from here on is either in the backfill or queued.
    this.subscribers.set(subscriber.id, state);
    if (cursor === undefined) return;

    try {
      await this.backfill(state, cursor);
      await this.goLive(state);
    } catch (error) {
      if (error instanceof SubscriberGone) return;
      this.logger?.warn('subscribeRepos backfill failed; closing the subscriber', {
        subscriber: subscriber.id,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.drop(state, WS_CLOSE_INTERNAL_ERROR, 'Event stream temporarily unavailable; reconnect with your cursor');
    }
  }

  public async detach(subscriberId: string): Promise<void> {
    const state = this.subscribers.get(subscriberId);
    if (state) state.closed = true;
    this.subscribers.delete(subscriberId);
  }

  /** One live frame from the tail, in seq order. Never awaits a subscriber. */
  public publish(frame: SequencerFrame): void {
    for (const state of this.subscribers.values()) {
      if (state.closed) continue;
      if (!state.live) {
        state.pending.push(frame);
        state.pendingBytes += frame.bytes.byteLength;
        if (state.pending.length > this.maxPendingFrames || state.pendingBytes > this.maxPendingBytes) {
          void this.tooSlow(state);
        }
        continue;
      }
      if (frame.seq <= state.lastSeq) continue;
      state.lastSeq = frame.seq;
      state.subscriber.send(frame.bytes).catch(() => {
        void this.drop(state);
      });
      if ((state.subscriber.bufferedAmount?.() ?? 0) > this.maxBufferedBytes) {
        void this.tooSlow(state);
      }
    }
  }

  /**
   * The tail lost its place in the sequence: live subscribers may have missed frames. Close them so they reconnect
   * with their cursor (and get a correct backfill, OutdatedCursor or FutureCursor from the sequencer itself).
   */
  public reset(reason: string): void {
    const states = [...this.subscribers.values()];
    if (states.length > 0) {
      this.logger?.warn('Closing subscribeRepos subscribers after a sequencer reset', { reason, subscribers: states.length });
    }
    for (const state of states) {
      void this.drop(state, WS_CLOSE_TRY_AGAIN_LATER, 'Event stream reset; reconnect with your cursor');
    }
  }

  /** Close every subscriber (shutdown). */
  public async closeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.subscribers.values()].map((state) => this.drop(state, 1001, 'Server shutting down')),
    );
  }

  // ---------------------------------------------------------------------------

  private async backfill(state: SubscriberState, cursor: number): Promise<void> {
    let position = cursor;
    let first = true;
    for (;;) {
      let returned = 0;
      for (let attempt = 1; ; attempt += 1) {
        this.assertOpen(state);
        returned = 0;
        try {
          const page = await this.source.openEvents({ cursor: position, limit: this.backfillPageLimit, waitMs: 0 });
          try {
            if (state.closed) throw new SubscriberGone();
            if (first && page.outdated) {
              await this.sendBackfill(
                state,
                encodeInfoFrame('OutdatedCursor', 'Requested cursor exceeded limit. Possibly missing events'),
              );
            }
            first = false;
            for await (const frame of page.frames()) {
              returned += 1;
              if (frame.seq <= state.lastSeq) continue;
              await this.sendBackfill(state, frame.bytes);
              state.lastSeq = frame.seq;
              position = frame.seq;
            }
          } finally {
            page.cancel();
          }
          break;
        } catch (error) {
          if (error instanceof SubscriberGone) throw error;
          if (error instanceof FutureCursorError) {
            await this.sendQuietly(state, encodeErrorFrame('FutureCursor', 'Cursor in the future.'));
            await this.drop(state, WS_CLOSE_POLICY_VIOLATION, 'FutureCursor');
            throw new SubscriberGone();
          }
          if (attempt >= this.backfillAttempts) throw error;
          // Resume after the last frame sent, whatever this attempt got through.
          position = Math.max(position, state.lastSeq);
          await this.sleep(this.backfillRetryBaseMs * 2 ** (attempt - 1));
        }
      }
      // A short page means the backfill reached the head as it was when the page was read.
      if (returned < this.backfillPageLimit) return;
    }
  }

  private async goLive(state: SubscriberState): Promise<void> {
    // Live frames that arrived during the backfill; more may arrive while these are sent, so drain until empty and
    // switch to live in the same tick as the last check.
    while (state.pending.length > 0) {
      const frame = state.pending.shift()!;
      state.pendingBytes -= frame.bytes.byteLength;
      if (frame.seq <= state.lastSeq) continue;
      await this.sendBackfill(state, frame.bytes);
      state.lastSeq = frame.seq;
    }
    this.assertOpen(state);
    state.live = true;
    state.pendingBytes = 0;
  }

  /** A send that waits for the socket, bounded in time: a consumer that stops reading is too slow. */
  private async sendBackfill(state: SubscriberState, bytes: Uint8Array): Promise<void> {
    this.assertOpen(state);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.sendTimeoutMs);
    });
    try {
      const outcome = await Promise.race([state.subscriber.send(bytes).then(() => 'sent' as const), timedOut]);
      if (outcome === 'timeout') {
        await this.tooSlow(state);
        throw new SubscriberGone();
      }
    } catch (error) {
      if (error instanceof SubscriberGone) throw error;
      await this.drop(state);
      throw new SubscriberGone();
    } finally {
      clearTimeout(timer);
    }
    this.assertOpen(state);
  }

  private assertOpen(state: SubscriberState): void {
    if (state.closed) throw new SubscriberGone();
  }

  private async tooSlow(state: SubscriberState): Promise<void> {
    if (state.closed) return;
    this.logger?.warn('subscribeRepos consumer too slow; closing', {
      subscriber: state.subscriber.id,
      pendingFrames: state.pending.length,
      bufferedBytes: state.subscriber.bufferedAmount?.() ?? null,
    });
    await this.drop(state, WS_CLOSE_POLICY_VIOLATION, 'ConsumerTooSlow', encodeErrorFrame('ConsumerTooSlow', 'Stream consumer too slow'));
  }

  private async drop(state: SubscriberState, code?: number, reason?: string, lastFrame?: Uint8Array): Promise<void> {
    if (state.closed) return;
    state.closed = true;
    state.pending = [];
    state.pendingBytes = 0;
    if (this.subscribers.get(state.subscriber.id) === state) this.subscribers.delete(state.subscriber.id);
    if (lastFrame) await this.sendQuietly(state, lastFrame, true);
    try {
      await state.subscriber.close(code ?? 1000, reason);
    } catch {
      // Already gone.
    }
  }

  /** Queue a final frame without waiting for a socket that may never drain. */
  private async sendQuietly(state: SubscriberState, bytes: Uint8Array, ignoreClosed = false): Promise<void> {
    if (state.closed && !ignoreClosed) return;
    void state.subscriber.send(bytes).catch(() => undefined);
  }
}
