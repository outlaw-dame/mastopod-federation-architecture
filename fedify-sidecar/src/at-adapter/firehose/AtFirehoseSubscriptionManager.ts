/**
 * com.atproto.sync.subscribeRepos subscribers, fed from the Pod sequencer (Phase 3 contract §5).
 *
 * Every frame comes from the sequencer, already numbered and encoded, and is forwarded byte for byte. The sidecar
 * numbers nothing and keeps no replay store: a cursor is answered by reading the sequencer's `events` endpoint, then
 * the subscriber joins the live fan-out of the one PodSequencerTail loop of the process.
 *
 * Per subscriber:
 *   - No cursor: live frames from now on.
 *   - Cursor: backfill from the sequencer page by page (honouring Atproto-Outdated-Cursor, on whichever page it comes, by sending the
 *     `#info {name: "OutdatedCursor"}` frame) until the sequencer's head as it was at the start (Atproto-Seq-Head of
 *     the first page; a page may hold fewer frames than asked, as the sequencer caps pages by bytes), then the live
 *     frames that arrived meanwhile (buffered, de-duplicated by seq), then live. At most maxConcurrentBackfills
 *     backfills run at once; the others wait their turn before they start (and before their live queue starts). A cursor ahead of the head gets the `FutureCursor` error frame and is closed.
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
  /**
   * Backfills (subscribers with a cursor) running at once; the others wait their turn, in order, before they start.
   * Default 4 (AT_FIREHOSE_MAX_CONCURRENT_BACKFILLS).
   */
  maxConcurrentBackfills?: number;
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

/** A subscriber with a cursor that waits for a backfill slot (not registered for live frames yet). */
interface BackfillTicket {
  subscriber: FirehoseSubscriber;
  closed: boolean;
  /** Set while the ticket waits in the backfill queue: settles its wait (true: the slot is handed over). */
  wake?: (acquired: boolean) => void;
}

export const DEFAULT_MAX_CONCURRENT_BACKFILLS = 4;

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
  private readonly maxConcurrentBackfills: number;
  private runningBackfills = 0;
  private readonly backfillQueue: BackfillTicket[] = [];
  private readonly tickets = new Map<string, BackfillTicket>();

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
    this.maxConcurrentBackfills = Math.max(
      1,
      Math.trunc(options.maxConcurrentBackfills ?? DEFAULT_MAX_CONCURRENT_BACKFILLS) || DEFAULT_MAX_CONCURRENT_BACKFILLS,
    );
  }

  /** Subscribers registered for frames (live, or backfilling). */
  public get size(): number {
    return this.subscribers.size;
  }

  /** Backfills running now. */
  public get backfillsRunning(): number {
    return this.runningBackfills;
  }

  /** Subscribers with a cursor waiting for a backfill slot. */
  public get backfillsWaiting(): number {
    return this.tickets.size;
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

    if (cursor === undefined) {
      this.subscribers.set(subscriber.id, this.newState(subscriber, true, 0));
      return;
    }

    // A backfill reads the sequencer and queues live frames meanwhile: only a few run at once. A waiting subscriber is
    // not registered yet, so it queues nothing; it is registered when its turn comes, right before its backfill.
    const ticket: BackfillTicket = { subscriber, closed: false };
    this.tickets.set(subscriber.id, ticket);
    let acquired: boolean;
    try {
      acquired = await this.acquireBackfillSlot(ticket);
    } finally {
      if (this.tickets.get(subscriber.id) === ticket) this.tickets.delete(subscriber.id);
    }
    // Disconnected while waiting: its queue entry was removed and no slot was taken.
    if (!acquired) return;
    try {
      if (ticket.closed) return;
      const state = this.newState(subscriber, false, cursor);
      // Registered before the backfill starts, so every live frame from here on is either in the backfill or queued.
      this.subscribers.set(subscriber.id, state);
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
    } finally {
      this.releaseBackfillSlot();
    }
  }

  public async detach(subscriberId: string): Promise<void> {
    const ticket = this.tickets.get(subscriberId);
    if (ticket) {
      ticket.closed = true;
      this.tickets.delete(subscriberId);
      this.cancelWait(ticket);
    }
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

  /** Close every subscriber (shutdown), and those still waiting for a backfill slot. */
  public async closeAll(): Promise<void> {
    const waiting = [...this.tickets.values()];
    this.tickets.clear();
    for (const ticket of waiting) {
      ticket.closed = true;
      this.cancelWait(ticket);
    }
    await Promise.allSettled([
      ...[...this.subscribers.values()].map((state) => this.drop(state, 1001, 'Server shutting down')),
      ...waiting.map((ticket) => ticket.subscriber.close(1001, 'Server shutting down').catch(() => undefined)),
    ]);
  }

  // ---------------------------------------------------------------------------

  private newState(subscriber: FirehoseSubscriber, live: boolean, lastSeq: number): SubscriberState {
    return { subscriber, live, lastSeq, pending: [], pendingBytes: 0, closed: false };
  }

  /**
   * Resolves true once a backfill slot is the ticket's (first come, first served), or false when the ticket is
   * cancelled while it waits (its subscriber disconnected): a waiting ticket holds only its queue entry.
   */
  private acquireBackfillSlot(ticket: BackfillTicket): Promise<boolean> {
    if (this.runningBackfills < this.maxConcurrentBackfills) {
      this.runningBackfills += 1;
      return Promise.resolve(true);
    }
    // The slot is handed over by releaseBackfillSlot without being freed in between.
    return new Promise((resolve) => {
      ticket.wake = resolve;
      this.backfillQueue.push(ticket);
    });
  }

  /** Take a waiting ticket out of the queue and settle its wait without a slot. */
  private cancelWait(ticket: BackfillTicket): void {
    const index = this.backfillQueue.indexOf(ticket);
    if (index === -1) return;
    this.backfillQueue.splice(index, 1);
    const wake = ticket.wake;
    ticket.wake = undefined;
    wake?.(false);
  }

  private releaseBackfillSlot(): void {
    const next = this.backfillQueue.shift();
    if (next) {
      const wake = next.wake;
      next.wake = undefined;
      wake?.(true);
    } else {
      this.runningBackfills -= 1;
    }
  }

  private async backfill(state: SubscriberState, cursor: number): Promise<void> {
    let position = cursor;
    let outdatedSent = false;
    // The sequencer's head when the backfill started (Atproto-Seq-Head of the first page). Every frame after it reaches
    // this subscriber through the live queue (it was registered before that page was read), so the backfill must reach
    // it. A page can stop early for reasons of its own (the sequencer caps a page at about 8 MiB), so a short page is
    // not "caught up": only reaching this head is.
    let target: number | null = null;
    for (;;) {
      let returned = 0;
      for (let attempt = 1; ; attempt += 1) {
        this.assertOpen(state);
        returned = 0;
        try {
          const page = await this.source.openEvents({ cursor: position, limit: this.backfillPageLimit, waitMs: 0 });
          try {
            if (state.closed) throw new SubscriberGone();
            // Retention can pass the position on any page, not only the first (a long backfill races the sweep):
            // frames were skipped either way, so the subscriber hears it (once).
            if (page.outdated && !outdatedSent) {
              outdatedSent = true;
              await this.sendBackfill(
                state,
                encodeInfoFrame('OutdatedCursor', 'Requested cursor exceeded limit. Possibly missing events'),
              );
            }
            if (target === null) target = page.head;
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
      // Done once the start head is reached. An empty page also ends it: nothing after the position is retained (the
      // frames up to the start head were swept meanwhile), and the live queue carries everything newer.
      if (position >= (target ?? 0) || returned === 0) return;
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
