/**
 * V6.5 Phase 5.5: AT Firehose Consumer
 *
 * Standalone service responsible for connecting to external ATProto firehoses,
 * consuming CBOR frames, and publishing raw envelopes to RedPanda.
 *
 * Architecture:
 *   - Maintains a persistent WebSocket connection to the upstream relay/PDS.
 *   - Resumes from the durable committed cursor on startup.
 *   - Uses AtFirehoseDecoder to classify frames cheaply (header only).
 *   - Publishes the raw CBOR envelope to at.firehose.raw.v1.
 *   - Advances the hot cursor in Redis ONLY after the RedPanda ack.
 *   - With a prefilter, frames nobody here needs are dropped before RedPanda.
 *     Lookups run ahead for a window of frames; frames are still decided,
 *     published and acknowledged one by one in stream order.
 *
 * Resilience & Backoff:
 *   - Implements exponential backoff with jitter for WebSocket reconnects.
 *   - Handles ping/pong and connection timeouts.
 *   - Rate-limits periodic cursor commits to the durable store.
 *
 * Security:
 *   - Validates all source URLs before connecting.
 *   - Enforces a maximum frame size to prevent memory exhaustion (OOM).
 *   - Fails safe (reconnects) on unhandled errors rather than crashing the process.
 */

import { WebSocket } from 'ws';
import type { AtFirehoseDecoder, DecodedFirehoseHeader } from './AtFirehoseDecoder.js';
import type { AtFirehosePrefilter, PrefilterFrame } from './AtFirehosePrefilter.js';
import type { AtIngressRelevanceDecision } from './AtIngressRelevancePolicy.js';
import { AtFirehoseCursorManager } from './AtFirehoseCursorManager.js';
import type { FirehoseLease, FirehoseSourceFence } from './RedisAtFirehoseSourceFence.js';
import { AtFirehoseRawEnvelope } from './AtIngressEvents.js';
import { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import { AT_SYNC_MAX_FRAME_BYTES } from './AtExternalFirehosePayloadLimits.js';
import { withRedisFenceDeadline } from './RedisFenceDeadline.js';
import { metrics } from '../../metrics/index.js';

// ---------------------------------------------------------------------------
// Constants & Configuration
// ---------------------------------------------------------------------------

const RAW_FIREHOSE_TOPIC = 'at.firehose.raw.v1';

/** Complete Sync firehose WebSocket frame: exactly 5,000,000 bytes. */
const MAX_FRAME_SIZE_BYTES = AT_SYNC_MAX_FRAME_BYTES;

/** Interval to flush the hot cursor to the durable store. */
const CURSOR_COMMIT_INTERVAL_MS = 10_000;

/** WebSocket ping interval to detect dead connections. */
const WS_PING_INTERVAL_MS = 30_000;

/** Maximum time to wait for a pong before terminating the connection. */
// Heartbeat liveness is tracked with a single interval, avoiding per-ping timers.

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface AtFirehoseSource {
  id: string;
  url: string;
  sourceType: 'relay' | 'pds';
}

export interface AtFirehoseConsumer {
  /**
   * Start consuming from the specified source.
   * Returns immediately after initiating the connection loop.
   */
  start(source: AtFirehoseSource): Promise<void>;

  /**
   * Stop consuming and cleanly shut down the connection.
   */
  stop(sourceId: string): Promise<void>;

  /**
   * How long this source has sent nothing we could use. Frames that can't be
   * read or repeat old ones don't count, so a relay that refuses our cursor
   * or lost its sequence is noticed. Trouble on our side is not held against
   * it: 0 while another replica reads it or reads are paused because we are
   * behind, and a broker or Redis failure starts the count again.
   */
  idleMs?(sourceId: string): number;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

// A slow broker cannot cause overlapping frame handlers or unbounded process
// memory. A single source has one active publish; reads are paused while it
// runs. ws.pause() only stops new socket reads: frames already parsed from the
// same read are still delivered, so a burst of small frames must be queued,
// not treated as an overflow (terminating there loses the in-flight ack and
// can loop forever without checkpoint progress). The byte cap is the memory
// bound; the frame cap only guards against floods of tiny frames.
/** Reads pause at this many frames being looked up, and resume at half. */
const PREFILTER_WINDOW_FRAMES = 64;
const PREFILTER_WINDOW_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_FRAMES = 1024;
const MAX_PENDING_BYTES = 10 * 1024 * 1024;
const WS_RECONNECT_CEILING_MS = 30_000;
const LEGACY_CURSOR_READ_DEADLINE_MS = 4_000;

interface PendingFrame {
  frame: Buffer;
  /** Set with a prefilter: the decoded frame and its lookup, already running. */
  prepared?: {
    header: DecodedFirehoseHeader;
    filterFrame: PrefilterFrame;
    decision: Promise<AtIngressRelevanceDecision | null>;
  };
}

export class DefaultAtFirehoseConsumer implements AtFirehoseConsumer {
  private readonly activeConnections = new Map<string, FirehoseConnection>();

  constructor(
    private readonly decoder: AtFirehoseDecoder,
    private readonly cursorManager: AtFirehoseCursorManager,
    private readonly eventPublisher: EventPublisher,
    private readonly rawTopic = RAW_FIREHOSE_TOPIC,
    private readonly sourceFence?: FirehoseSourceFence,
    /**
     * Called when a source says our cursor is older than what it keeps
     * (#info OutdatedCursor): it replays from its oldest event, so whatever
     * came before that is missing and has to be recovered another way.
     */
    private readonly onOutdatedCursor?: (source: AtFirehoseSource) => void,
    /** Decides what is worth queueing; absent, every frame is queued. */
    private readonly prefilter?: AtFirehosePrefilter,
  ) {}

  async start(source: AtFirehoseSource): Promise<void> {
    if (this.activeConnections.has(source.id)) {
      throw new Error("External firehose source already running");
    }
    validateSourceUrl(source.url);
    if (!/^at\.firehose\.raw(?:\.[a-z0-9_-]+)*\.v[0-9]+$/.test(this.rawTopic)) {
      throw new Error("External firehose raw topic must remain in the untrusted raw namespace");
    }

    const connection = new FirehoseConnection(
      source, this.decoder, this.cursorManager, this.eventPublisher,
      this.rawTopic, this.sourceFence, this.onOutdatedCursor, this.prefilter,
    );
    this.activeConnections.set(source.id, connection);
    void connection.startLoop().catch((error: unknown) => {
      console.error("[AtFirehoseConsumer] Source loop failed", {
        sourceId: source.id,
        code: error instanceof Error ? error.name : "UNKNOWN",
      });
    }).finally(() => {
      if (this.activeConnections.get(source.id) === connection) {
        this.activeConnections.delete(source.id);
      }
    });
    try {
      await connection.waitForInitialConnection();
    } catch (error) {
      await connection.stop();
      this.activeConnections.delete(source.id);
      throw error;
    }
  }

  async stop(sourceId: string): Promise<void> {
    const connection = this.activeConnections.get(sourceId);
    if (!connection) return;
    try {
      await connection.stop();
    } finally {
      this.activeConnections.delete(sourceId);
    }
  }

  idleMs(sourceId: string): number {
    return this.activeConnections.get(sourceId)?.idleMs() ?? Number.POSITIVE_INFINITY;
  }
}

class FirehoseConnection {
  private ws: WebSocket | null = null;
  private isRunning = false;
  private reconnectAttempts = 0;
  private pingInterval: NodeJS.Timeout | null = null;
  private heartbeatSocket: WebSocket | null = null;
  private commitInterval: NodeJS.Timeout | null = null;
  /** Last frame done with: acknowledged by the broker, or not needed. */
  private lastAckedSeq: number | null = null;
  /** Last skipped frame whose cursor still has to be noted. */
  private skippedSeq: number | null = null;
  private lastCommittedSeq: number | null = null;
  private checkpointChain: Promise<void> = Promise.resolve();
  private stopReconnectWait: (() => void) | null = null;
  private resolveInitial: (() => void) | null = null;
  private rejectInitial: ((error: Error) => void) | null = null;
  private readonly initialConnection: Promise<void>;
  private activeLease: FirehoseLease | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  private renewingLease = false;
  private leaseReleasePromise: Promise<void> | null = null;
  private readonly sourceHost: string;
  private lastProgressAt = Date.now();
  /** Another replica owns this source, or did until our lease is set up. */
  private standby = false;
  /** Cursor found when we last took the source over. */
  private seenCursor: number | null | undefined;

  constructor(
    private readonly source: AtFirehoseSource,
    private readonly decoder: AtFirehoseDecoder,
    private readonly cursorManager: AtFirehoseCursorManager,
    private readonly eventPublisher: EventPublisher,
    private readonly rawTopic: string,
    private readonly sourceFence?: FirehoseSourceFence,
    private readonly onOutdatedCursor?: (source: AtFirehoseSource) => void,
    private readonly prefilter?: AtFirehosePrefilter,
  ) {
    // Sources are a configured list of at most eight, so the label is bounded.
    this.sourceHost = (() => {
      try { return new URL(source.url).host; } catch { return "invalid"; }
    })();
    this.initialConnection = new Promise<void>((resolve, reject) => {
      this.resolveInitial = resolve;
      this.rejectInitial = reject;
    });
  }

  idleMs(): number {
    return this.standby || this.ws?.isPaused ? 0 : Date.now() - this.lastProgressAt;
  }

  async waitForInitialConnection(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.initialConnection,
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => reject(new Error(
            "External verified firehose failed initial connection deadline",
          )), 10_000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private signalFirstConnection(error?: Error): void {
    const resolve = this.resolveInitial;
    const reject = this.rejectInitial;
    this.resolveInitial = null;
    this.rejectInitial = null;
    if (error) reject?.(error);
    else resolve?.();
  }

  async startLoop(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    // Cursor flushing must persist across reconnects, not be accidentally
    // destroyed by the socket's close handler.
    this.commitInterval = setInterval(() => { void this.commitCursorSafely(); },
      CURSOR_COMMIT_INTERVAL_MS);
    this.commitInterval.unref?.();
    try {
      while (this.isRunning) {
        try {
          if (this.sourceFence && !this.activeLease) {
            const lease = await this.ownFault(this.sourceFence.tryAcquire(this.source.id));
            if (!lease) {
              // A different live replica owns the upstream. Stay an idle
              // standby and retry; never open a second stream.
              this.standby = true;
              this.signalFirstConnection();
            } else {
              this.activeLease = lease;
              this.startLeaseRenewal();
            }
          }
          if (!this.sourceFence || this.activeLease) {
            await this.connectAndWait();
          }
        } catch (error) {
          if (!this.isRunning) break;
          this.signalFirstConnection(new Error("External verified firehose connection unavailable"));
          console.error("[FirehoseConnection] External source disconnected", {
            sourceId: this.source.id,
            code: error instanceof Error ? error.name : "UNKNOWN",
          });
        }
        await this.releaseLeaseSafely();
        if (!this.isRunning) break;
        this.reconnectAttempts = Math.min(16, this.reconnectAttempts + 1);
        await this.waitForReconnect();
      }
    } finally {
      this.cleanupSocket();
      await this.releaseLeaseSafely();
      if (this.commitInterval) clearInterval(this.commitInterval);
      this.commitInterval = null;
    }
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    this.signalFirstConnection(new Error("External firehose stopped before initial connection"));
    this.stopReconnectWait?.();
    this.stopReconnectWait = null;
    if (this.ws) this.ws.terminate();
    this.cleanupSocket();
    if (this.commitInterval) clearInterval(this.commitInterval);
    this.commitInterval = null;
    // Drain only completed, acknowledged messages. An outstanding broker
    // operation is deliberately not awaited: it cannot advance a closed
    // session's cursor and will be replayed after restart.
    await this.commitCursorSafely();
    await this.releaseLeaseSafely();
  }

  /** A failure of our Redis or broker: the relay did nothing wrong. */
  private async ownFault<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      this.lastProgressAt = Date.now();
      throw error;
    }
  }

  private startLeaseRenewal(): void {
    if (!this.sourceFence || !this.activeLease) return;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    const interval = Math.max(150, Math.floor(
      // The fence's TTL is server-side; implementations without an exposed
      // TTL use a conservative default.
      ("leaseTtlMs" in this.sourceFence &&
        typeof this.sourceFence.leaseTtlMs === "number"
          ? this.sourceFence.leaseTtlMs : 15000) / 3,
    ));
    this.leaseTimer = setInterval(() => { void this.renewLeaseSafely(); }, interval);
    this.leaseTimer.unref?.();
  }

  private async renewLeaseSafely(): Promise<void> {
    if (!this.sourceFence || !this.activeLease || this.renewingLease) return;
    const lease = this.activeLease;
    this.renewingLease = true;
    try {
      const valid = await this.sourceFence.renew(this.source.id, lease);
      if (!valid) this.dropLease(lease);
    } catch {
      // Unavailable Redis is a lost safety boundary, not a reason to
      // continue optimistic publishing.
      this.dropLease(lease);
    } finally {
      this.renewingLease = false;
    }
  }

  private dropLease(lease: FirehoseLease): void {
    if (this.activeLease !== lease) return;
    this.lastProgressAt = Date.now();
    this.activeLease = null;
    this.lastAckedSeq = null;
    this.skippedSeq = null;
    this.lastCommittedSeq = null;
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = null;
    // Inflight broker writes may complete later, but fenced cursor writes
    // will then reject the old token.
    this.ws?.terminate();
  }

  private async releaseLeaseSafely(): Promise<void> {
    if (!this.sourceFence) return;
    if (this.leaseReleasePromise) return this.leaseReleasePromise;
    this.leaseReleasePromise = (async () => {
      if (this.leaseTimer) clearInterval(this.leaseTimer);
      this.leaseTimer = null;
      const lease = this.activeLease;
      if (!lease) return;
      await this.commitCursorSafely();
      this.activeLease = null;
      this.lastAckedSeq = null;
      this.skippedSeq = null;
      this.lastCommittedSeq = null;
      try {
        await this.sourceFence!.release(this.source.id, lease);
      } catch {
        // TTL-based expiry is the fail-safe; never reuse a lease after
        // its release result is uncertain.
      }
    })();
    try { await this.leaseReleasePromise; }
    finally { this.leaseReleasePromise = null; }
  }

  private async connectAndWait(): Promise<void> {
    let cursor = await this.ownFault(this.sourceFence
      ? this.sourceFence.getResumeCursor(
          this.source.id, this.requireLease())
      : this.cursorManager.getResumeCursor(this.source.id));
    if (this.sourceFence && cursor === null) {
      // Deployments from before the source fence kept their checkpoint in
      // the cursor manager's keys. The fence never writes those keys, so
      // with no fenced checkpoint yet, resume from them instead of a cold
      // live tail that would skip the backlog. An older cursor only means
      // more inclusive replay. The first fenced ack supersedes it.
      cursor = await this.ownFault(withRedisFenceDeadline(
        this.cursorManager.getResumeCursor(this.source.id), LEGACY_CURSOR_READ_DEADLINE_MS,
      ));
    }
    // Taking over from another replica starts the count again only if that
    // one got somewhere: replicas can also take turns failing to connect.
    if (this.standby && cursor !== this.seenCursor) this.lastProgressAt = Date.now();
    this.standby = false;
    this.seenCursor = cursor;
    if (!this.isRunning) return;
    const url = new URL(this.source.url);
    if (url.pathname === "/") url.pathname = "/xrpc/com.atproto.sync.subscribeRepos";
    if (cursor !== null) {
      url.searchParams.set("cursor", String(cursor));
      // Inclusive cursors must not replay already broker-acknowledged frames
      // as new work during reconnects within this process.
      if (this.lastAckedSeq === null) this.lastAckedSeq = cursor;
    }
    return new Promise<void>((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url.toString(), {
          maxPayload: MAX_FRAME_SIZE_BYTES,
          perMessageDeflate: false,
          maxRedirects: 0,
          handshakeTimeout: 10_000,
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.ws = ws;
      let pendingFrames: PendingFrame[] = [];
      let pendingBytes = 0;
      let draining = false;
      let pongReceived = true;
      const stopPing = () => {
        if (this.heartbeatSocket !== ws) return;
        if (this.pingInterval) clearInterval(this.pingInterval);
        this.pingInterval = null;
        this.heartbeatSocket = null;
      };
      const drain = async (): Promise<void> => {
        if (draining) return;
        draining = true;
        try {
          while (this.isRunning && this.ws === ws &&
                 ws.readyState === WebSocket.OPEN && pendingFrames.length) {
            const pending = pendingFrames.shift()!;
            pendingBytes -= pending.frame.byteLength;
            await this.handleFrame(pending, ws);
            if (this.prefilter && ws.isPaused && this.ws === ws &&
                pendingFrames.length <= PREFILTER_WINDOW_FRAMES / 2 &&
                pendingBytes <= PREFILTER_WINDOW_BYTES / 2) ws.resume();
          }
        } catch (error) {
          console.error("[FirehoseConnection] Frame processing failed", {
            sourceId: this.source.id,
            code: error instanceof Error ? error.name : "UNKNOWN",
          });
          ws.terminate();
        } finally {
          draining = false;
          if (!this.isRunning || this.ws !== ws ||
              ws.readyState !== WebSocket.OPEN) {
            pendingFrames = [];
            pendingBytes = 0;
          } else if (pendingFrames.length) {
            void drain();
          } else {
            ws.resume();
          }
        }
      };

      ws.on("open", () => {
        if (!this.isRunning || this.ws !== ws) {
          ws.terminate();
          return;
        }
        this.signalFirstConnection();
        pongReceived = true;
        this.cleanupSocket();
        this.heartbeatSocket = ws;
        this.pingInterval = setInterval(() => {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          if (ws.isPaused) {
            // Reads are paused on purpose while the broker applies
            // backpressure, so a pong cannot be read. That is local delay,
            // not a dead upstream: skip this check and start a fresh ping
            // cycle once reads resume.
            pongReceived = true;
            return;
          }
          if (!pongReceived) {
            ws.terminate();
            return;
          }
          pongReceived = false;
          try { ws.ping(); } catch { ws.terminate(); }
        }, WS_PING_INTERVAL_MS);
        this.pingInterval.unref?.();
      });
      ws.on("pong", () => { pongReceived = true; });
      ws.on("message", (data, isBinary) => {
        if (!this.isRunning || this.ws !== ws || !isBinary) {
          ws.terminate();
          return;
        }
        const frame = Buffer.isBuffer(data) ? data :
          Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        if (pendingFrames.length >= MAX_PENDING_FRAMES ||
            frame.byteLength > MAX_FRAME_SIZE_BYTES ||
            frame.byteLength + pendingBytes > MAX_PENDING_BYTES) {
          ws.terminate();
          return;
        }
        try {
          pendingFrames.push(this.prepareFrame(frame));
        } catch {
          // handleFrame fails on it again and ends the session, but only once
          // the frames before it are done.
          pendingFrames.push({ frame });
        }
        pendingBytes += frame.byteLength;
        if (!this.prefilter || pendingFrames.length >= PREFILTER_WINDOW_FRAMES ||
            pendingBytes >= PREFILTER_WINDOW_BYTES) ws.pause();
        void drain();
      });
      ws.once("close", () => {
        this.signalFirstConnection(new Error("External firehose closed before first handshake"));
        stopPing();
        if (this.ws === ws) this.ws = null;
        pendingFrames = [];
        pendingBytes = 0;
        resolve();
      });
      ws.once("error", (error) => {
        stopPing();
        ws.terminate();
        reject(error);
      });
    });
  }

  private noteInfo(frame: Uint8Array): void {
    let name: unknown;
    try {
      const decoded = this.decoder.decodeFull(frame) as { body?: { name?: unknown } } | null;
      name = decoded?.body?.name;
    } catch {
      return;
    }
    if (name !== "OutdatedCursor") return;
    metrics.atFirehoseOutdatedCursor.inc({ source_host: this.sourceHost });
    console.warn("[AtFirehoseConsumer] Source no longer keeps our cursor; frames before its oldest are missing", {
      sourceHost: this.sourceHost,
    });
    try {
      this.onOutdatedCursor?.(this.source);
    } catch {
      // Recovery is best effort and must never stop the stream.
    }
  }

  private requireLease(): FirehoseLease {
    if (!this.activeLease) throw new Error("External firehose source lease unavailable");
    return this.activeLease;
  }

  /** With a prefilter, decodes the frame and starts its lookup. */
  private prepareFrame(frame: Buffer): PendingFrame {
    if (!this.prefilter) return { frame };
    let header: DecodedFirehoseHeader;
    let body: unknown;
    if (this.decoder.decodeHeaderAndBody) {
      ({ body, ...header } = this.decoder.decodeHeaderAndBody(frame));
    } else {
      header = this.decoder.decodeHeader(frame);
      body = (this.decoder.decodeFull(frame) as { body?: unknown } | null)?.body;
    }
    const filterFrame = { eventType: header.eventType, did: header.did, body };
    return { frame, prepared: { header, filterFrame, decision: this.prefilter.classify(filterFrame) } };
  }

  private async handleFrame({ frame, prepared }: PendingFrame, socket: WebSocket): Promise<void> {
    const header = prepared?.header ?? this.decoder.decodeHeader(frame);
    if (header.eventType === "#info") this.noteInfo(frame);
    if (header.seq > 0 && this.lastAckedSeq !== null &&
        header.seq <= this.lastAckedSeq) return;
    if (this.prefilter && prepared && header.seq > 0) {
      const decision = await prepared.decision;
      if (!this.isRunning || this.ws !== socket ||
          socket.readyState !== WebSocket.OPEN) return;
      if (!this.prefilter.shouldQueue(prepared.filterFrame, decision)) {
        metrics.atFirehoseFramesBySource.inc({ source_host: this.sourceHost, source_type: this.source.sourceType });
        // Nothing to lose by reading it again, so its cursor is noted with
        // the next checkpoint instead of one Redis write per skipped frame.
        this.lastAckedSeq = header.seq;
        this.skippedSeq = header.seq;
        this.reconnectAttempts = 0;
        this.lastProgressAt = Date.now();
        return;
      }
    }
    const envelope: AtFirehoseRawEnvelope = {
      seq: header.seq,
      source: this.source.url,
      sourceType: this.source.sourceType,
      receivedAt: new Date().toISOString(),
      eventType: header.eventType,
      did: header.did,
      rawCborBase64: Buffer.from(frame).toString("base64"),
    };
    // Strictly serial: a later sequence must never overtake an unacknowledged
    // frame during broker congestion or a partial network failure.
    const lease = this.sourceFence ? this.requireLease() : null;
    await this.ownFault(this.eventPublisher.publish(this.rawTopic, envelope as any));
    metrics.atFirehoseFramesBySource.inc({ source_host: this.sourceHost, source_type: this.source.sourceType });
    if (!this.isRunning || this.ws !== socket ||
        socket.readyState !== WebSocket.OPEN) return;
    if (header.seq > 0) {
      this.lastProgressAt = Date.now();
      if (this.sourceFence) {
        await this.sourceFence.markAcknowledged(
          this.source.id, lease!, header.seq);
      } else {
        await this.cursorManager.setHotCursor(this.source.id, header.seq);
      }
      this.lastAckedSeq = header.seq;
      this.skippedSeq = null;
    }
    this.reconnectAttempts = 0;
  }

  private async commitCursorSafely(): Promise<void> {
    const seq = this.lastAckedSeq;
    if (seq === null || (this.lastCommittedSeq !== null &&
        seq <= this.lastCommittedSeq)) return this.checkpointChain;
    // Serialize concurrent timer/shutdown flushes; an older checkpoint must
    // never overwrite a newer one on this single source.
    this.checkpointChain = this.checkpointChain.catch(() => undefined).then(async () => {
      if (this.lastCommittedSeq !== null && seq <= this.lastCommittedSeq) return;
      // Set only while the newest finished frame was a skipped one, so noting
      // it never moves the hot cursor back.
      const skipped = this.skippedSeq;
      if (this.sourceFence) {
        const lease = this.activeLease;
        if (!lease) return; // lost-owner writes are never allowed
        if (skipped !== null) await this.sourceFence.markAcknowledged(this.source.id, lease, skipped);
        await this.sourceFence.commit(this.source.id, lease, seq);
      } else {
        if (skipped !== null) await this.cursorManager.setHotCursor(this.source.id, skipped);
        await this.cursorManager.commitCursor(this.source.id, seq);
      }
      this.lastCommittedSeq = seq;
    });
    try {
      await this.checkpointChain;
    } catch (error) {
      console.error("[FirehoseConnection] Checkpoint save failed", {
        sourceId: this.source.id,
        code: error instanceof Error ? error.name : "UNKNOWN",
      });
    }
  }

  private async waitForReconnect(): Promise<void> {
    const max = Math.min(WS_RECONNECT_CEILING_MS,
      500 * 2 ** Math.min(10, this.reconnectAttempts - 1));
    const delay = Math.max(250, Math.floor(Math.random() * max));
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.stopReconnectWait = null;
        resolve();
      };
      const timer = setTimeout(done, delay);
      this.stopReconnectWait = done;
    });
  }

  private cleanupSocket(): void {
    if (this.pingInterval) clearInterval(this.pingInterval);
    this.pingInterval = null;
    this.heartbeatSocket = null;
  }
}

// ---------------------------------------------------------------------------
// Validation Helpers
// ---------------------------------------------------------------------------

function validateSourceUrl(source: string): void {
  let url: URL;
  try { url = new URL(source); }
  catch { throw new Error("External firehose source is not a valid URL"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "wss:" &&
      !(url.protocol === "ws:" && loopback && process.env["NODE_ENV"] === "test")) {
    throw new Error("External firehose requires WSS outside disposable loopback tests");
  }
  if (url.username || url.password || url.search || url.hash ||
      !["/", "/xrpc/com.atproto.sync.subscribeRepos"].includes(url.pathname)) {
    throw new Error("External firehose URL must have no credentials, query or non-sync path");
  }
}
