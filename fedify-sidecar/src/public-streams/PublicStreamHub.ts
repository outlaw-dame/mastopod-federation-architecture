/**
 * Delivers public streams to subscribers on this replica: replay from the
 * buffer first, then live entries as the buffer grows, without a gap or a
 * repeat between the two.
 */
import type { Redis } from "ioredis";
import { logger } from "../utils/logger.js";
import type { PublicStreamName } from "./catalog.js";
import { compareEntryIds, encodeCursor, type StreamPositions } from "./cursor.js";
import type { BufferedEntry, PublicStreamBuffer, ReadEntry } from "./PublicStreamBuffer.js";

export interface SubscriberSink {
  /** Write one SSE event. False means the connection is gone or too far behind to keep. */
  send(event: string, data: string, id?: string): boolean;
  /** True while the client has not yet taken what was written. */
  pressured(): boolean;
  /** Resolves once the client has taken what was written, false if it went away first. */
  drained(timeoutMs: number): Promise<boolean>;
  close(): void;
}

export interface SubscribeRequest {
  grantId: string;
  maxConnectionsForGrant: number;
  streams: PublicStreamName[];
  positions?: StreamPositions;
  sinceMs?: number;
}

export class PublicStreamError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

interface Subscriber {
  id: number;
  grantId: string;
  streams: PublicStreamName[];
  positions: Map<PublicStreamName, string>;
  sink: SubscriberSink;
  catchingUp: boolean;
  pending: Array<[PublicStreamName, ReadEntry]>;
  closed: boolean;
}

export interface PublicStreamHubOptions {
  maxConnections: number;
  /** Most entries one connection replays before it is asked to reconnect from its cursor. */
  maxReplayPerConnection?: number;
  heartbeatMs?: number;
  /** How often each connection's grant is checked again, so a revoke takes effect. */
  grantRecheckMs?: number;
  isGrantLive: (grantId: string) => Promise<boolean>;
}

const PENDING_LIMIT = 5_000;
const BLOCK_MS = 2_000;
const READ_COUNT = 200;

export class PublicStreamHub {
  private readonly subscribers = new Map<number, Subscriber>();
  private readonly hubPositions = new Map<PublicStreamName, string>();
  private nextId = 1;
  private loopRunning = false;
  private stopped = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private recheckTimer: ReturnType<typeof setInterval> | null = null;
  private readonly maxReplay: number;

  constructor(
    private readonly buffer: PublicStreamBuffer,
    private readonly blocking: Redis,
    private readonly options: PublicStreamHubOptions,
  ) {
    this.maxReplay = Math.min(Math.max(options.maxReplayPerConnection ?? 10_000, 100), 100_000);
  }

  start(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const sub of this.subscribers.values()) if (!sub.catchingUp && !sub.sink.send("", "", undefined)) this.drop(sub, "slow");
    }, this.options.heartbeatMs ?? 25_000);
    this.heartbeatTimer.unref?.();
    this.recheckTimer = setInterval(() => { void this.recheckGrants(); }, this.options.grantRecheckMs ?? 60_000);
    this.recheckTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    for (const sub of [...this.subscribers.values()]) this.drop(sub, "shutdown");
    this.blocking.disconnect();
  }

  get connectionCount(): number {
    return this.subscribers.size;
  }

  connectionsForGrant(grantId: string): number {
    let n = 0;
    for (const sub of this.subscribers.values()) if (sub.grantId === grantId) n++;
    return n;
  }

  /** Check the limits before the response starts. */
  admit(request: SubscribeRequest): void {
    if (this.subscribers.size >= this.options.maxConnections) {
      throw new PublicStreamError("This provider has reached its stream connection limit", 503, "capacity_exceeded");
    }
    if (this.connectionsForGrant(request.grantId) >= request.maxConnectionsForGrant) {
      throw new PublicStreamError("This token already has its most connections open", 429, "too_many_connections");
    }
  }

  /** Start a subscription. Returns a function that ends it. */
  async subscribe(request: SubscribeRequest, sink: SubscriberSink): Promise<() => void> {
    this.admit(request);
    const sub: Subscriber = {
      id: this.nextId++,
      grantId: request.grantId,
      streams: request.streams,
      positions: new Map(),
      sink,
      catchingUp: true,
      pending: [],
      closed: false,
    };
    this.subscribers.set(sub.id, sub);
    const end = () => this.drop(sub, "client");
    try {
      // Follow each stream from its newest entry before replay starts, so anything
      // written during replay is queued for this subscriber rather than missed.
      for (const name of sub.streams) {
        if (!this.hubPositions.has(name)) this.hubPositions.set(name, await this.buffer.newestId(name));
      }
      this.ensureLoop();
      const truncated = await this.replay(sub, request);
      if (sub.closed) return end;
      if (truncated) {
        sub.sink.send("reconnect", JSON.stringify({ reason: "replay_limit", cursor: this.cursor(sub) }), this.cursor(sub));
        this.drop(sub, "replay_limit");
        return end;
      }
      sub.catchingUp = false;
      // Every stream's position, so a client that hears nothing more can still resume exactly here.
      if (!sub.sink.send("ready", JSON.stringify({ streams: sub.streams, cursor: this.cursor(sub) }), this.cursor(sub))) {
        this.drop(sub, "slow");
        return end;
      }
      const queued = sub.pending;
      sub.pending = [];
      for (const [name, entry] of queued) if (!this.deliver(sub, name, entry)) break;
    } catch (error) {
      logger.warn({ error: String(error) }, "[PublicStreams] Subscription failed to start");
      this.drop(sub, "error");
    }
    return end;
  }

  private cursor(sub: Subscriber): string {
    return encodeCursor(Object.fromEntries(sub.positions) as StreamPositions);
  }

  /** Replay from the request's position. True when the replay limit was reached. */
  private async replay(sub: Subscriber, request: SubscribeRequest): Promise<boolean> {
    let sent = 0;
    const windowStart = Date.now() - this.buffer.windowMs;
    for (const name of sub.streams) {
      const given = request.positions?.[name];
      let from: { afterId: string } | { startId: string } | null = null;
      if (given) {
        const trimmed = await this.buffer.maxTrimmedId(name);
        if (trimmed && compareEntryIds(given, trimmed) < 0) {
          // Entries after the cursor were trimmed before this client came back.
          const oldest = await this.buffer.oldestId(name);
          sub.sink.send("replay_gap", JSON.stringify({ stream: name, oldestAvailable: oldest }));
        }
        from = { afterId: given };
        sub.positions.set(name, given);
      } else if (request.sinceMs !== undefined) {
        // Positioned just before `since`, so a resume never replays from the start of the buffer.
        const start = `${Math.max(Math.floor(request.sinceMs), windowStart) - 1}-0`;
        from = { afterId: start };
        sub.positions.set(name, start);
      } else {
        // Live only: start after the newest entry.
        sub.positions.set(name, this.hubPositions.get(name) ?? (await this.buffer.newestId(name)));
      }
      while (from && !sub.closed) {
        const page: BufferedEntry[] = await this.buffer.range(name, from, 500);
        if (page.length === 0) break;
        for (const entry of page) {
          if (!this.deliver(sub, name, entry)) { this.drop(sub, "slow"); return false; }
          if (sub.sink.pressured() && !(await sub.sink.drained(30_000))) { this.drop(sub, "slow"); return false; }
          sent++;
          if (sent >= this.maxReplay) return true;
        }
        from = { afterId: page[page.length - 1]!.id };
      }
    }
    return false;
  }

  /** Send one entry if it is past the subscriber's position. False when the client is not keeping up. */
  private deliver(sub: Subscriber, name: PublicStreamName, entry: ReadEntry): boolean {
    if (sub.closed) return false;
    const at = sub.positions.get(name);
    if (at && compareEntryIds(entry.id, at) <= 0) return true;
    sub.positions.set(name, entry.id);
    if (!entry.record) return true;
    const data = JSON.stringify({
      stream: name,
      id: entry.id,
      eventId: entry.record.eventId,
      occurredAt: new Date(entry.record.occurredAtMs).toISOString(),
      schema: entry.record.schema,
      payload: entry.record.payload,
    });
    return sub.sink.send(name, data, this.cursor(sub));
  }

  private drop(sub: Subscriber, reason: string): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subscribers.delete(sub.id);
    try { sub.sink.close(); } catch { /* already gone */ }
    if (reason !== "client" && reason !== "shutdown") logger.info({ reason, grantId: sub.grantId }, "[PublicStreams] Closed a subscription");
    const still = new Set<PublicStreamName>();
    for (const other of this.subscribers.values()) for (const name of other.streams) still.add(name);
    for (const name of [...this.hubPositions.keys()]) if (!still.has(name)) this.hubPositions.delete(name);
  }

  private async recheckGrants(): Promise<void> {
    const ids = new Set([...this.subscribers.values()].map((sub) => sub.grantId));
    for (const id of ids) {
      let live = true;
      try { live = await this.options.isGrantLive(id); } catch { continue; }
      if (!live) for (const sub of [...this.subscribers.values()]) if (sub.grantId === id) this.drop(sub, "revoked");
    }
  }

  private ensureLoop(): void {
    if (this.loopRunning || this.stopped) return;
    this.loopRunning = true;
    void this.loop().finally(() => {
      this.loopRunning = false;
      // A subscriber may have joined just as the loop found nothing to follow.
      if (!this.stopped && this.hubPositions.size > 0) this.ensureLoop();
    });
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopped && this.hubPositions.size > 0) {
      try {
        const batches = await this.buffer.read(this.blocking, new Map(this.hubPositions), BLOCK_MS, READ_COUNT);
        failures = 0;
        for (const [name, entries] of batches) {
          if (entries.length === 0) continue;
          if (this.hubPositions.has(name)) this.hubPositions.set(name, entries[entries.length - 1]!.id);
          for (const sub of [...this.subscribers.values()]) {
            if (!sub.streams.includes(name)) continue;
            for (const entry of entries) {
              if (sub.catchingUp) {
                if (sub.pending.length >= PENDING_LIMIT) { this.drop(sub, "slow"); break; }
                sub.pending.push([name, entry]);
              } else if (!this.deliver(sub, name, entry)) {
                // A live client that cannot keep up reconnects from its cursor.
                this.drop(sub, "slow");
                break;
              }
            }
          }
        }
      } catch (error) {
        if (this.stopped) break;
        failures++;
        if (failures === 1 || failures % 30 === 0) logger.warn({ error: String(error), failures }, "[PublicStreams] Reading the replay buffer failed");
        await new Promise((resolve) => setTimeout(resolve, Math.min(30_000, 500 * 2 ** Math.min(failures, 6))));
      }
    }
  }
}
