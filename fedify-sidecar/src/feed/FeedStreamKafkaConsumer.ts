/**
 * FeedStreamKafkaConsumer
 *
 * Bridges the three ActivityPods Kafka topics into the
 * DurableStreamSubscriptionService fan-out, making their events available
 * to SSE and WebSocket clients via GET /internal/feed/stream.
 *
 * Topic → DurableStreamName mapping:
 *   ap.stream1.local-public.v1   → "stream1"
 *   ap.stream2.remote-public.v1  → "stream2"
 *   canonical.v1                 → "canonical" (admitted public subset only)
 *
 * Firehose is intentionally excluded from the default set because it contains
 * the same messages as Stream1 + Stream2 combined.
 */

import { Kafka, logLevel, type Consumer } from "kafkajs";
import { logger } from "../utils/logger.js";
import type { DurableStreamSubscriptionService } from "./DurableStreamSubscriptionService.js";
import { StreamEnvelopeSchema, type DurableStreamName, type StreamEnvelope } from "./DurableStreamContracts.js";
import { encodeBrokerObservationPosition, type BrokerObservationSource } from "./BrokerObservationPosition.js";
import { buildPublicCanonicalEnvelope } from "./PublicCanonicalObservation.js";
import { ensureRedpandaCompressionCodec } from "../streams/kafka-compression.js";

export interface FeedStreamKafkaConsumerOptions {
  brokers: string[];
  clientId: string;
  groupId: string;
  stream1Topic: string;
  stream2Topic: string;
  canonicalTopic: string;
  firehoseTopic: string;
  enabledStreams?: ReadonlyArray<DurableStreamName>;
}

export function buildActivityEnvelope(
  stream: Exclude<BrokerObservationSource, "canonical">,
  partition: number,
  offset: string,
  parsed: unknown,
): StreamEnvelope | null {
  const cursor = encodeBrokerObservationPosition(stream, partition, offset);
  if (cursor === null || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const ev = parsed as Record<string, unknown>;
  const activity = ev["activity"];
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) return null;
  const eventId = (activity as Record<string, unknown>)["id"];
  // Never fabricate an observation timestamp from the consumer's clock.
  // A missing or invalid producer timestamp is not evidence of freshness.
  const ts = ev["streamTimestamp"] ?? ev["receivedAt"] ?? ev["publishedAt"];
  if (typeof ts !== "number" || !Number.isFinite(ts) || Math.abs(ts) > 8.64e15) return null;
  const envelope = StreamEnvelopeSchema.safeParse({
    stream, eventId, cursor, occurredAt: new Date(ts).toISOString(), schema: "ap.activity.v1", payload: parsed,
  });
  return envelope.success ? envelope.data : null;
}

export function buildCanonicalEnvelope(
  partition: number,
  offset: string,
  parsed: unknown,
): StreamEnvelope | null {
  const cursor = encodeBrokerObservationPosition("canonical", partition, offset);
  return cursor === null ? null : buildPublicCanonicalEnvelope(parsed, "canonical", cursor);
}

export class FeedStreamKafkaConsumer {
  private readonly consumer: Consumer;
  private readonly service: DurableStreamSubscriptionService;
  private readonly topicToStream: ReadonlyMap<string, BrokerObservationSource>;
  private readonly groupId: string;
  private running = false;

  constructor(
    options: FeedStreamKafkaConsumerOptions,
    service: DurableStreamSubscriptionService,
  ) {
    this.service = service;
    this.groupId = options.groupId;

    // KafkaJS compression codecs are process-global. Register the configured
    // codec in consumer-only processes too; otherwise a valid Zstd batch would
    // fail during decode even though this process never produces a message.
    ensureRedpandaCompressionCodec(process.env["REDPANDA_COMPRESSION"] ?? "zstd");

    const kafka = new Kafka({
      clientId: options.clientId,
      brokers: options.brokers,
      logLevel: logLevel.WARN,
      retry: {
        initialRetryTime: 100,
        retries: 8,
      },
    });

    this.consumer = kafka.consumer({
      groupId: options.groupId,
      sessionTimeout: 30_000,
      heartbeatInterval: 3_000,
    });

    const enabled: ReadonlyArray<DurableStreamName> =
      options.enabledStreams ?? ["stream1", "stream2", "canonical"];

    const topicToStream = new Map<string, BrokerObservationSource>();
    if (enabled.includes("stream1")) topicToStream.set(options.stream1Topic, "stream1");
    if (enabled.includes("stream2")) topicToStream.set(options.stream2Topic, "stream2");
    if (enabled.includes("canonical")) topicToStream.set(options.canonicalTopic, "canonical");
    if (enabled.includes("firehose")) topicToStream.set(options.firehoseTopic, "firehose");

    this.topicToStream = topicToStream;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    await this.consumer.connect();

    for (const topic of this.topicToStream.keys()) {
      await this.consumer.subscribe({ topic, fromBeginning: false });
    }

    await this.consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        const stream = this.topicToStream.get(topic);
        if (!stream) return;

        const rawValue = message.value?.toString("utf8");
        if (!rawValue) return;

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawValue);
        } catch {
          logger.warn("FeedStreamKafkaConsumer: invalid JSON in message", {
            topic,
            partition,
            offset: message.offset,
          });
          return;
        }

        const envelope =
          stream === "canonical"
            ? buildCanonicalEnvelope(partition, message.offset, parsed)
            : buildActivityEnvelope(stream, partition, message.offset, parsed);

        if (envelope) {
          this.service.publish(envelope);
        }
      },
    });

    logger.info("FeedStreamKafkaConsumer started", {
      groupId: this.groupId,
      topics: [...this.topicToStream.keys()],
      streams: [...this.topicToStream.values()],
    });
  }

  async shutdown(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    try {
      await this.consumer.disconnect();
      logger.info("FeedStreamKafkaConsumer stopped");
    } catch (err) {
      logger.warn("FeedStreamKafkaConsumer: error during shutdown", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}