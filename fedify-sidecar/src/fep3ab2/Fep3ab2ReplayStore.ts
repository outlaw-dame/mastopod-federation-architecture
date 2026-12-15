import type { Redis } from "ioredis";
import { z } from "zod";
import { metrics } from "../metrics/index.js";
import { logger } from "../utils/logger.js";
import {
  FepPublishedTopicSchema,
  FepSseEventNameSchema,
  type FepDispatchEvent,
  type FepPublishedTopic,
  type FepSseEventName,
  type FepSubscriptionTopic,
} from "./contracts.js";
import { isPrivateStaticTopic, isReplayableTopic, topicMatches } from "./topics.js";

const REPLAY_EVENT_ID_PREFIX = "fep3ab2-replay-";

const PersistedReplayEventSchema = z.object({
  sequence: z.number().int().positive(),
  wireId: z.string().trim().min(1).max(128),
  topic: FepPublishedTopicSchema,
  event: FepSseEventNameSchema,
  data: z.record(z.string(), z.unknown()),
});

export type FepStoredReplayEvent = z.infer<typeof PersistedReplayEventSchema>;

export interface Fep3ab2ReplayStoreOptions {
  prefix?: string;
  ttlSec?: number;
  maxIndexSize?: number;
  maxReplayEvents?: number;
  maxPayloadBytes?: number;
  scanBatchSize?: number;
  maxScanEvents?: number;
}

export class FepReplayGapError extends Error {
  constructor(public readonly reason: "cursor_invalid" | "retention_gap" | "replay_budget" | "record_missing") {
    super("Replay requires snapshot reconciliation");
    this.name = "FepReplayGapError";
  }
}

export class Fep3ab2ReplayStore {
  private readonly prefix: string;
  private readonly ttlSec: number;
  private readonly maxIndexSize: number;
  private readonly maxReplayEventsValue: number;
  private readonly maxPayloadBytes: number;
  private readonly scanBatchSize: number;
  private readonly maxScanEvents: number;
  private gapGeneration = 0;
  private fencedGeneration = 0;

  public constructor(
    private readonly redis: Redis,
    options: Fep3ab2ReplayStoreOptions = {},
  ) {
    this.prefix = options.prefix ?? "fep3ab2";
    this.ttlSec = Math.max(60, Math.min(options.ttlSec ?? 900, 7_200));
    this.maxIndexSize = Math.max(128, Math.min(options.maxIndexSize ?? 10_000, 100_000));
    this.maxReplayEventsValue = Math.max(1, Math.min(options.maxReplayEvents ?? 500, 5_000));
    this.maxPayloadBytes = Math.max(1_024, Math.min(options.maxPayloadBytes ?? 262_144, 1_048_576));
    this.scanBatchSize = Math.max(16, Math.min(options.scanBatchSize ?? 128, 1_024));
    this.maxScanEvents = Math.max(
      this.maxReplayEventsValue,
      Math.min(options.maxScanEvents ?? this.maxReplayEventsValue * 10, this.maxIndexSize),
    );
  }

  public get maxReplayEvents(): number {
    return this.maxReplayEventsValue;
  }

  public shouldPersist(event: FepDispatchEvent): boolean {
    return !event.principal && isReplayableTopic(event.topic);
  }

  /** Block local resume while a known publication discontinuity is not
   * recorded. Redis sequence fencing is shared; this in-memory guard is not
   * a distributed availability guarantee. */
  public invalidateReplay(): void {
    this.gapGeneration += 1;
  }

  /** Reserve a missing sequence position so older cursors require reconciliation. */
  public async markGap(): Promise<void> {
    this.invalidateReplay();
    const generation = this.gapGeneration;
    const sequence = await this.redis.incr(this.sequenceKey());
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid replay sequence");
    this.fencedGeneration = Math.max(this.fencedGeneration, generation);
  }

  private assertReplayReady(): void {
    if (this.fencedGeneration !== this.gapGeneration) {
      throw new FepReplayGapError("retention_gap");
    }
  }

  public async append(event: FepDispatchEvent): Promise<FepStoredReplayEvent | null> {
    if (!this.shouldPersist(event)) {
      return null;
    }

    const sequence = await this.redis.incr(this.sequenceKey());
    const record: FepStoredReplayEvent = {
      sequence,
      wireId: buildReplayEventId(sequence),
      topic: event.topic,
      event: event.event,
      data: event.data,
    };

    const serialized = JSON.stringify(record);
    if (Buffer.byteLength(serialized, "utf8") > this.maxPayloadBytes) {
      logger.warn("FEP-3ab2 replay persistence skipped oversized event", {
        topic: event.topic,
        event: event.event,
        sequence,
      });
      metrics.fepStreamingReplayEventsTotal.inc({ action: "skipped_oversized" });
      return null;
    }

    const committed = await this.redis
      .multi()
      .set(this.eventKey(sequence), serialized, "EX", this.ttlSec)
      .zadd(this.indexKey(), sequence, String(sequence))
      .zremrangebyrank(this.indexKey(), 0, -(this.maxIndexSize + 1))
      .expire(this.indexKey(), this.ttlSec)
      .exec();
    if (!committed || committed.some(entry => Array.isArray(entry) && entry[0] instanceof Error)) {
      throw new Error("Replay persistence transaction failed");
    }

    metrics.fepStreamingReplayEventsTotal.inc({ action: "stored" });
    return record;
  }

  public async replayAfter(
    lastEventId: string | undefined,
    subscriptions: readonly FepSubscriptionTopic[],
  ): Promise<FepStoredReplayEvent[]> {
    if (!subscriptions.some(topic => !isPrivateStaticTopic(topic))) return [];
    this.assertReplayReady();
    const generation = this.gapGeneration;
    const lastSequence = parseReplayEventId(lastEventId);
    if (lastSequence === null) throw new FepReplayGapError("cursor_invalid");

    // Pin a high-water boundary before reading. Live delivery is paused by
    // the caller; new events belong to its bounded live buffer.
    const rawHigh = await this.redis.get(this.sequenceKey());
    const high = rawHigh === null ? 0 : Number(rawHigh);
    if (!Number.isSafeInteger(high) || high < lastSequence) {
      throw new FepReplayGapError("retention_gap");
    }
    if (high - lastSequence > this.maxScanEvents) throw new FepReplayGapError("replay_budget");

    const results: FepStoredReplayEvent[] = [];
    let through = lastSequence;
    while (through < high) {
      const members = await this.redis.zrangebyscore(
        this.indexKey(), `(${through}`, String(high), "LIMIT", 0, this.scanBatchSize,
      );
      if (!members.length) throw new FepReplayGapError("retention_gap");
      for (const member of members) {
        const sequence = Number(member);
        // Do not skip gaps even when the next surviving record is on a
        // different topic: the missing event's topic is no longer known.
        if (!Number.isSafeInteger(sequence) || String(sequence) !== member || sequence !== through + 1) {
          throw new FepReplayGapError("retention_gap");
        }
        const stored = await this.readPersistedRecord(sequence);
        if (!stored) throw new FepReplayGapError("record_missing");
        through = sequence;
        if (!subscriptions.some(subscription => topicMatches(subscription, stored.topic))) continue;
        if (results.length >= this.maxReplayEventsValue) throw new FepReplayGapError("replay_budget");
        results.push(stored);
      }
    }
    this.assertReplayReady();
    if (generation !== this.gapGeneration) throw new FepReplayGapError("retention_gap");
    return results;
  }

  private async readPersistedRecord(sequence: number): Promise<FepStoredReplayEvent | null> {
    const raw = await this.redis.get(this.eventKey(sequence));
    if (!raw) {
      return null;
    }

    try {
      const record = PersistedReplayEventSchema.parse(JSON.parse(raw));
      return record.sequence === sequence && record.wireId === buildReplayEventId(sequence) &&
        isReplayableTopic(record.topic) ? record : null;
    } catch (error) {
      logger.warn("FEP-3ab2 replay record parse failed", {
        sequence,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.redis.del(this.eventKey(sequence));
      return null;
    }
  }

  private sequenceKey(): string {
    return `${this.prefix}:replay:sequence`;
  }

  private indexKey(): string {
    return `${this.prefix}:replay:index`;
  }

  private eventKey(sequence: number): string {
    return `${this.prefix}:replay:event:${sequence}`;
  }
}

export function buildReplayEventId(sequence: number): string {
  return `${REPLAY_EVENT_ID_PREFIX}${sequence}`;
}

export function parseReplayEventId(eventId: string | undefined): number | null {
  if (!eventId || typeof eventId !== "string") {
    return null;
  }

  if (!eventId.startsWith(REPLAY_EVENT_ID_PREFIX)) return null;
  const raw = eventId.slice(REPLAY_EVENT_ID_PREFIX.length);
  if (!/^[1-9][0-9]{0,15}$/u.test(raw)) return null;
  const sequence = Number(raw);
  return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : null;
}

export function isReplayEventId(eventId: string | undefined): boolean {
  return parseReplayEventId(eventId) !== null;
}
