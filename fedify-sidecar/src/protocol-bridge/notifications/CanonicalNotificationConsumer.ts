/**
 * CanonicalNotificationConsumer
 *
 * KafkaJS consumer that subscribes to `canonical.v1` and fans out in-app
 * notifications to ActivityPods for local actor recipients.
 *
 * Notification-class intents handled:
 *   ReactionAdd   — someone liked a local user's post
 *   ShareAdd      — someone boosted a local user's post
 *   FollowAdd     — someone followed a local user
 *   PostCreate    — someone created a post that mentions a local user
 *
 * For each matching event this consumer calls ActivityPods:
 *   POST /api/internal/bridge/canonical-notification
 *
 * ActivityPods is responsible for:
 *   1. Checking whether the recipient is a local actor
 *   2. Resolving notification content (actor display name, object preview)
 *   3. Creating the in-app notification record
 *   4. Optionally triggering push (WebPush / SSE)
 *
 * Design goals:
 *   - Replayable: HTTP delivery errors propagate, so Kafka offsets are not
 *     committed before ActivityPods acknowledges processing.
 *   - Protocol-neutral: no ActivityPub or ATProto parsing logic here
 *   - At-least-once: ActivityPods still needs durable per-recipient dedupe
 */

import { Kafka, logLevel } from "kafkajs";
import { createHash } from "node:crypto";
import type { Consumer, EachBatchPayload, Producer } from "kafkajs";
import { followReader } from "../../streams/StreamReaderWatch.js";
import { request } from "undici";
import type { CanonicalV1Event } from "../../streams/v6-topology.js";
import { ensureRedpandaCompressionCodec } from "../../streams/kafka-compression.js";

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface CanonicalNotificationConsumerConfig {
  brokers: string[];
  clientId: string;
  consumerGroupId: string;
  canonicalTopic: string;
  activityPodsBaseUrl: string;
  activityPodsBearerToken: string;
  /** Timeout for each ActivityPods notification call. Default: 10_000 ms. */
  notifyTimeoutMs?: number;
  /** Maximum notification calls in parallel per batch. Default: 4. */
  concurrency?: number;
  /** Source-controlled rollout control; default FALSE until DLQ ACLs exist. */
  enableDeadLetter?: boolean;
  /** Verify the ActivityPods ledger committed before acknowledging Kafka. */
  requireDurablePgAck?: boolean;
  /** Must exist in governed Redpanda topics before enableDeadLetter=true. */
  deadLetterTopic?: string;
}

export interface CanonicalNotificationDeadLetter {
  publish(key: string, value: Buffer): Promise<void>;
}


export interface CanonicalNotificationLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const NOOP_LOGGER: CanonicalNotificationLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

// The set of intent kinds that generate actionable notifications.
export const CANONICAL_NOTIFICATION_DEAD_LETTER_TOPIC = "canonical.notifications.dlq.v1";

/** The DLQ publisher over a Kafka producer, written with the configured Redpanda codec. */
export function kafkaCanonicalDeadLetterPublisher(
  producer: Pick<Producer, "send">,
  compression: ReturnType<typeof ensureRedpandaCompressionCodec>,
): CanonicalNotificationDeadLetter {
  return {
    publish: async (key: string, value: Buffer) => {
      await producer.send({
        topic: CANONICAL_NOTIFICATION_DEAD_LETTER_TOPIC,
        acks: -1, compression, messages: [{ key, value }],
      });
    },
  };
}

const MAX_QUARANTINE_RAW_BYTES = 262144;
/**
 * Upper bound on mention recipients forwarded to ActivityPods for one event.
 * The canonical producer does not cap mentions, so a larger list is valid
 * producer output: it is bounded here (first N distinct mentions, in producer
 * order) instead of being rejected, which would hold the partition when the
 * quarantine is disabled. Matches the durable receipt's queuedRecipients bound.
 */
export const MAX_NOTIFICATION_MENTIONS = 64;
/** Characters of post text sent with a notification: enough for an excerpt, never the whole post. */
export const MAX_NOTIFICATION_TEXT = 1000;
const DEAD_LETTER_REASON = new Set([
  "EMPTY_RECORD", "INVALID_JSON", "INVALID_EVENT",
  "INVALID_PAYLOAD", "PERMANENT_HTTP_REJECTION"
]);
const CANONICAL_KINDS = new Set<CanonicalV1Event["kind"]>([
  "PostCreate", "PostEdit", "PostDelete", "PostInteractionPolicyUpdate",
  "PollCreate", "PollEdit", "PollDelete", "PollVoteAdd",
  "ReactionAdd", "ReactionRemove", "ShareAdd", "ShareRemove",
  "PinAdd", "PinRemove",
  "FollowAdd", "FollowRemove", "ProfileUpdate", "AccountState",
  "ReportCreate", "DirectMessage",
]);
const NOTIFICATION_KINDS = new Set<CanonicalV1Event["kind"]>([
  "ReactionAdd",
  "ShareAdd",
  "FollowAdd",
  "PostCreate",
]);

// ---------------------------------------------------------------------------
// Notification payload sent to ActivityPods
// ---------------------------------------------------------------------------

/**
 * POST /api/internal/bridge/canonical-notification
 *
 * ActivityPods uses this payload to:
 *   - Look up the relevant local actor (via object owner or follow subject)
 *   - Build the in-app notification
 *   - Optionally send push
 *
 * ActivityPods MUST implement this endpoint. A 404 or temporary outage is
 * NOT successful delivery; keep the Kafka offset unresolved until recovered.
 */
export interface CanonicalNotificationPayload {
  /** Unique intent ID — ActivityPods deduplicates on this. */
  canonicalIntentId: string;
  /** Type of notification. */
  kind: CanonicalV1Event["kind"];
  /** Protocol the action originated from. */
  sourceProtocol: CanonicalV1Event["sourceProtocol"];
  /**
   * The event's own id where it came from. For ATProto, the at:// URI of the like, repost, follow or post, which
   * ActivityPods keeps so Bluesky apps can be given the notification.
   */
  sourceEventId?: string;
  /** The actor who performed the action. */
  actor: CanonicalV1Event["actor"];
  /**
   * Object being acted on (for reactions, shares, post with mentions).
   * Absent for FollowAdd.
   */
  object?: CanonicalV1Event["object"];
  /**
   * Actor being followed (for FollowAdd — the local user receiving the follow).
   */
  subject?: CanonicalV1Event["subject"];
  /**
   * AP actor URIs mentioned in the post (PostCreate only).
   * ActivityPods sends a mention notification to each.
   */
  mentions?: string[];
  /** The post a PostCreate replies to: ActivityPods notifies its owner. */
  inReplyTo?: CanonicalV1Event["inReplyTo"];
  /** The post a PostCreate quotes: ActivityPods notifies its owner. */
  quoteOf?: CanonicalV1Event["quoteOf"];
  /** A plain-text excerpt for the notification (bounded). */
  content?: { text: string };
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Consumer class
// ---------------------------------------------------------------------------

export class CanonicalNotificationConsumer {
  private consumer: Consumer | null = null;
  private running = false;
  private readonly notifyTimeoutMs: number;
  private readonly concurrency: number;
  private readonly endpointUrl: string;
  private deadLetterProducer: Producer | null = null;
  private deadLetterPublisher: CanonicalNotificationDeadLetter | null;

  constructor(
    private readonly config: CanonicalNotificationConsumerConfig,
    private readonly logger: CanonicalNotificationLogger = NOOP_LOGGER,
    deadLetterPublisher: CanonicalNotificationDeadLetter | null = null,
  ) {
    this.deadLetterPublisher = deadLetterPublisher;
    if (config.deadLetterTopic &&
        config.deadLetterTopic !== CANONICAL_NOTIFICATION_DEAD_LETTER_TOPIC) {
      throw new Error("Unsupported canonical notification quarantine topic");
    }
    const requestedTimeout = config.notifyTimeoutMs ?? 10_000;
    const requestedConcurrency = config.concurrency ?? 4;
    if (!Number.isSafeInteger(requestedTimeout) || requestedTimeout < 500 ||
        requestedTimeout > 30_000 || !Number.isSafeInteger(requestedConcurrency) ||
        requestedConcurrency < 1 || requestedConcurrency > 8) {
      throw new Error("Invalid canonical notification consumer timeout/concurrency budget");
    }
    this.notifyTimeoutMs = requestedTimeout;
    this.concurrency = requestedConcurrency;
    this.endpointUrl = buildEndpointUrl(
      config.activityPodsBaseUrl,
      "/api/internal/bridge/canonical-notification",
    );
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // canonical.v1 can contain producer-compressed Zstd batches. This consumer
    // is independently constructible, so register the decoder here rather than
    // relying on another sidecar component to have initialized KafkaJS first.
    const compression = ensureRedpandaCompressionCodec();

    const kafka = new Kafka({
      clientId: `${this.config.clientId}-canonical-notifications`,
      brokers: this.config.brokers,
      logLevel: logLevel.WARN,
      retry: { initialRetryTime: 100, retries: 8 },
    });

    this.consumer = followReader(this.config.consumerGroupId, kafka.consumer({
      groupId: this.config.consumerGroupId,
      allowAutoTopicCreation: false,
    }));

    try {
      if (this.config.enableDeadLetter === true && !this.deadLetterPublisher) {
        // Explicit opt-in only. The DLQ topic must be provisioned with a
        // restricted ACL before enabling it for private notification events.
        this.deadLetterProducer = kafka.producer({
          allowAutoTopicCreation: false, idempotent: true,
          maxInFlightRequests: 1,
        });
        await this.deadLetterProducer.connect();
        this.deadLetterPublisher = kafkaCanonicalDeadLetterPublisher(this.deadLetterProducer, compression);
      }
      await this.consumer.connect();
      await this.consumer.subscribe({ topic: this.config.canonicalTopic });
      await this.consumer.run({
        autoCommit: false,
        eachBatchAutoResolve: false,
        eachBatch: async (payload) => {
          await this.processBatch(payload);
        },
      });
    } catch (error) {
      await this.consumer.disconnect().catch(() => undefined);
      await this.deadLetterProducer?.disconnect().catch(() => undefined);
      this.consumer = null;
      this.deadLetterProducer = null;
      this.running = false;
      throw error;
    }

    this.logger.info("CanonicalNotificationConsumer started", {
      topic: this.config.canonicalTopic,
      groupId: this.config.consumerGroupId,
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.consumer) {
      try { await this.consumer.stop(); } catch { /* best-effort */ }
      try { await this.consumer.disconnect(); } catch { /* best-effort */ }
      this.consumer = null;
    }
    if (this.deadLetterProducer) {
      await this.deadLetterProducer.disconnect();
      this.deadLetterProducer = null;
      this.deadLetterPublisher = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Batch processing
  // ---------------------------------------------------------------------------

  private async processBatch(payload: EachBatchPayload): Promise<void> {
    const {
      batch, resolveOffset, heartbeat, isRunning, isStale,
    } = payload;
    const pending: Array<{ offset: string; promise: Promise<void> }> = [];
    const drain = async (): Promise<void> => {
      // Wait for ALL in-flight effects before acting on one Kafka offset.
      // Promise.all would reject early and leave unobserved in-flight calls.
      const results = await Promise.allSettled(pending.map(item => item.promise));
      const failure = results.find(
        (item): item is PromiseRejectedResult => item.status === "rejected",
      );
      if (failure) {
        // No offset is advanced across this window. Successful operations
        // replay and must be idempotent at the PostgreSQL notification ledger.
        throw failure.reason;
      }
      if (!isRunning() || isStale()) return;
      for (const item of pending) resolveOffset(item.offset);
      // KafkaJS with autoCommit:false does NOT persist progress through
      // commitOffsetsIfNecessary(). Commit the next offset explicitly only
      // after every webhook/DLQ write in this contiguous window has succeeded.
      const lastOffset = pending[pending.length - 1]?.offset;
      if (typeof lastOffset !== "string" || !/^(0|[1-9][0-9]{0,18})$/u.test(lastOffset)) {
        throw new Error("Invalid Kafka notification offset");
      }
      const consumer = this.consumer;
      if (!consumer) throw new Error("Canonical notification consumer unavailable during commit");
      await consumer.commitOffsets([{
        topic: batch.topic,
        partition: batch.partition,
        offset: (BigInt(lastOffset) + 1n).toString(),
      }]);
      await heartbeat();
      pending.length = 0;
    };

    for (const message of batch.messages) {
      if (!isRunning() || isStale()) break;
      const key = `${batch.topic}:${batch.partition}:${message.offset}`;
      pending.push({
        offset: message.offset,
        promise: this.processRecord({
          key, raw: message.value ? Buffer.from(message.value) : null,
          sourceTopic: batch.topic, sourcePartition: batch.partition,
          sourceOffset: message.offset,
        }),
      });
      if (pending.length >= this.concurrency) await drain();
    }
    if (pending.length > 0) await drain();
  }

  private async processRecord({
    key, raw, sourceTopic, sourcePartition, sourceOffset,
  }: {
    key: string;
    raw: Buffer | null;
    sourceTopic: string;
    sourcePartition: number;
    sourceOffset: string;
  }): Promise<void> {
    if (!raw || raw.byteLength === 0) {
      await this.quarantine(key, raw, "EMPTY_RECORD", sourceTopic, sourcePartition, sourceOffset);
      return;
    }
    if (raw.byteLength > MAX_QUARANTINE_RAW_BYTES) {
      // Large private events cannot be safely duplicated to the DLQ.
      // Keep the original Kafka offset open for manual remediation.
      throw new Error("Canonical notification record exceeds the bounded quarantine size");
    }
    let event: unknown;
    try {
      event = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      await this.quarantine(key, raw, "INVALID_JSON", sourceTopic, sourcePartition, sourceOffset);
      return;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      await this.quarantine(key, raw, "INVALID_EVENT", sourceTopic, sourcePartition, sourceOffset);
      return;
    }
    const value = event as Record<string, unknown>;
    if (typeof value["kind"] !== "string" ||
        value["kind"].length < 1 || value["kind"].length > 64) {
      await this.quarantine(key, raw, "INVALID_EVENT", sourceTopic, sourcePartition, sourceOffset);
      return;
    }
    if (!CANONICAL_KINDS.has(value["kind"] as CanonicalV1Event["kind"])) {
      await this.quarantine(key, raw, "INVALID_EVENT",
        sourceTopic, sourcePartition, sourceOffset);
      return;
    }
    // Known non-notification canonical events never enter this route.
    if (!NOTIFICATION_KINDS.has(value["kind"] as CanonicalV1Event["kind"])) return;
    if (typeof value["canonicalIntentId"] !== "string" ||
        value["canonicalIntentId"].length < 1 ||
        value["canonicalIntentId"].length > 512 ||
        typeof value["createdAt"] !== "string" ||
        !Number.isFinite(Date.parse(value["createdAt"])) ||
        (value["sourceProtocol"] !== "activitypub" &&
         value["sourceProtocol"] !== "atproto" &&
         value["sourceProtocol"] !== "activitypods") ||
        (value["mentions"] !== undefined &&
         (!Array.isArray(value["mentions"]) ||
           !value["mentions"].every((x: unknown) =>
             typeof x === "string" && x.length > 0 && x.length <= 2048))) ||
        !value["actor"] || typeof value["actor"] !== "object" ||
        Array.isArray(value["actor"])) {
      await this.quarantine(key, raw, "INVALID_PAYLOAD", sourceTopic, sourcePartition, sourceOffset);
      return;
    }
    try {
      await this.fanOut(event as CanonicalV1Event);
    } catch (error) {
      // Retry dependency outages and all ambiguous responses. Only a
      // deterministic 400/413/422 rejection is eligible for quarantine.
      if (error instanceof CanonicalPermanentNotificationError) {
        await this.quarantine(key, raw, "PERMANENT_HTTP_REJECTION",
          sourceTopic, sourcePartition, sourceOffset);
        return;
      }
      throw error;
    }
  }

  private async quarantine(
    key: string, raw: Buffer | null, reason: string,
    sourceTopic: string, sourcePartition: number, sourceOffset: string,
  ): Promise<void> {
    if (!DEAD_LETTER_REASON.has(reason)) throw new Error("Invalid quarantine reason");
    if (raw && raw.byteLength > MAX_QUARANTINE_RAW_BYTES) {
      throw new Error("Oversized event cannot be quarantined");
    }
    if (this.config.enableDeadLetter !== true || !this.deadLetterPublisher) {
      // Never silently resolve a broken canonical event merely because the
      // quarantine producer is unavailable or disabled.
      throw new Error("Canonical notification quarantine not enabled; Kafka offset retained");
    }
    const record = Buffer.from(JSON.stringify({
      schema: "paper.canonical.notification.quarantine.v1",
      reason, sourceTopic, sourcePartition, sourceOffset,
      payloadSha256: createHash("sha256").update(raw || Buffer.alloc(0)).digest("hex"),
      // DLQ topic requires restricted read ACLs and short retention: this may
      // contain private notification payloads and must not be a public feed.
      rawBase64: raw ? raw.toString("base64") : "",
    }));
    await this.deadLetterPublisher.publish(key, record);
    this.logger.warn("Canonical notification parked in durable quarantine", {
      reason, sourceTopic, sourcePartition, sourceOffset,
    });
  }

  // ---------------------------------------------------------------------------
  // Notification fan-out
  // ---------------------------------------------------------------------------

  private async fanOut(event: CanonicalV1Event): Promise<void> {
    const payload: CanonicalNotificationPayload = {
      canonicalIntentId: event.canonicalIntentId,
      kind: event.kind,
      sourceProtocol: event.sourceProtocol,
      actor: event.actor,
      createdAt: event.createdAt,
    };
    if (typeof event.sourceEventId === "string" && event.sourceEventId.length <= 2048) {
      payload.sourceEventId = event.sourceEventId;
    }

    if (event.object) payload.object = event.object;
    if (event.subject) payload.subject = event.subject;
    if (event.inReplyTo) payload.inReplyTo = event.inReplyTo;
    if (event.quoteOf) payload.quoteOf = event.quoteOf;
    const plaintext = event.content?.plaintext;
    if (typeof plaintext === "string" && plaintext.length > 0) {
      payload.content = { text: plaintext.slice(0, MAX_NOTIFICATION_TEXT) };
    }
    if (event.mentions && event.mentions.length > 0) {
      const distinct = [...new Set(event.mentions)];
      if (distinct.length > MAX_NOTIFICATION_MENTIONS) {
        this.logger.warn("Canonical notification mention list bounded", {
          canonicalIntentId: event.canonicalIntentId,
          mentionCount: distinct.length,
          forwardedMentions: MAX_NOTIFICATION_MENTIONS,
        });
      }
      payload.mentions = distinct.slice(0, MAX_NOTIFICATION_MENTIONS);
    }

    await this.callActivityPods(payload);
  }

  private async callActivityPods(payload: CanonicalNotificationPayload): Promise<void> {
    let statusCode: number;
    let durableReceipt: unknown = null;

    try {
      const res = await request(this.endpointUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.config.activityPodsBearerToken}`,
        },
        body: JSON.stringify(payload),
        bodyTimeout: this.notifyTimeoutMs,
        headersTimeout: this.notifyTimeoutMs,
      });
      statusCode = res.statusCode;
      if (statusCode === 409 ||
          (this.config.requireDurablePgAck === true && statusCode === 202)) {
        durableReceipt = await readBoundedCanonicalReceipt(res.body);
      } else {
        await res.body.dump({ limit: 262144 });
      }
    } catch (err) {
      this.logger.error("ActivityPods canonical-notification HTTP error", {
        canonicalIntentId: payload.canonicalIntentId,
        kind: payload.kind,
        error: err instanceof Error ? err.name : "UNKNOWN_HTTP_ERROR",
      });
      throw new Error("Canonical notification transport failed; Kafka offset remains unresolved");
    }

    if (this.config.requireDurablePgAck === true &&
        (statusCode === 202 || statusCode === 409) &&
        !validateDurableCanonicalReceipt(statusCode, durableReceipt, payload.canonicalIntentId)) {
      throw new Error("ActivityPods response does not prove committed PostgreSQL notification");
    }

    if (statusCode === 409) {
      const receipt = durableReceipt && typeof durableReceipt === "object" &&
        !Array.isArray(durableReceipt)
        ? durableReceipt as Record<string, unknown> : null;
      // 409 is also used for conflicting manifests. Do not silently
      // commit the Kafka offset for one of those conflicts.
      if (receipt?.["ok"] !== true || receipt["duplicate"] !== true ||
          (receipt["canonicalIntentId"] !== undefined &&
           receipt["canonicalIntentId"] !== payload.canonicalIntentId)) {
        throw new CanonicalPermanentNotificationError(409);
      }
      this.logger.info("Canonical notification already delivered (idempotent)", {
        canonicalIntentId: payload.canonicalIntentId,
      });
      return;
    }

    if (statusCode !== 202) {
      // The ActivityPods bridge documents durable processing acknowledgment
      // as 202 and duplicate completion as 409. 404, 429, 500 and even a
      // generic 200 must not be treated as a successful handoff.
      this.logger.error("ActivityPods canonical notification not accepted", {
        canonicalIntentId: payload.canonicalIntentId,
        kind: payload.kind,
        statusCode,
      });
      if (statusCode === 400 || statusCode === 413 || statusCode === 422) {
        throw new CanonicalPermanentNotificationError(statusCode);
      }
      throw new Error("Canonical notification not accepted; Kafka offset remains unresolved");
    }

    this.logger.info("Canonical notification delivered", {
      canonicalIntentId: payload.canonicalIntentId,
      kind: payload.kind,
      sourceProtocol: payload.sourceProtocol,
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function validateDurableCanonicalReceipt(
  status: number, raw: unknown, expectedIntentId: string,
): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (status === 202 || status === 409) &&
    r["ok"] === true && r["durable"] === true &&
    typeof expectedIntentId === "string" &&
    r["canonicalIntentId"] === expectedIntentId &&
    r["duplicate"] === (status === 409) && r["delivered"] === false &&
    Number.isSafeInteger(r["queuedRecipients"]) &&
    (r["queuedRecipients"] as number) >= 0 &&
    (r["queuedRecipients"] as number) <= 64;
}

async function readBoundedCanonicalReceipt(
  body: AsyncIterable<Uint8Array> & { destroy?: () => unknown },
): Promise<unknown> {
  const buffers: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > 4096) {
      body.destroy?.();
      throw new Error("Canonical notification receipt exceeded 4 KiB");
    }
    buffers.push(Buffer.from(chunk));
  }
  try {
    return JSON.parse(Buffer.concat(buffers, total).toString("utf8")) as unknown;
  } catch {
    throw new Error("Invalid canonical notification JSON receipt");
  }
}


class CanonicalPermanentNotificationError extends Error {
  constructor(public readonly statusCode: number) {
    super("Permanent canonical notification payload rejection");
    this.name = "CanonicalPermanentNotificationError";
  }
}

function buildEndpointUrl(base: string, path: string): string {
  return base.replace(/\/$/, "") + path;
}