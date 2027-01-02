/**
 * Copies the public part of each offered topic from this provider's broker to
 * the public broker, as `public.<stream>.v1`. One consumer group across every
 * replica; a failed write to the public broker throws, so the record is read
 * again rather than lost.
 */
import { Kafka, logLevel, type Admin, type Consumer, type Producer, type SASLOptions } from "kafkajs";
import { followReader } from "../../streams/StreamReaderWatch.js";
import { ensureRedpandaCompressionCodec } from "../../streams/kafka-compression.js";
import { logger } from "../../utils/logger.js";
import { PUBLIC_STREAM_NAMES, toPublicRecord, type PublicStreamName, type PublicStreamRecord } from "../catalog.js";
import { publicTopicName, type PublicFirehoseConfig } from "./config.js";

export function publicBrokerClient(config: PublicFirehoseConfig, clientId: string): Kafka {
  const sasl: SASLOptions = { mechanism: "scram-sha-512", username: config.superuser, password: config.superuserPassword };
  // The private-network listener: Railway's private network is encrypted, and SCRAM never sends the password.
  return new Kafka({ clientId, brokers: config.brokers, sasl, logLevel: logLevel.WARN, retry: { initialRetryTime: 200, retries: 8 } });
}

/** The record as it is written to a public topic. */
export function publicMessage(stream: PublicStreamName, record: PublicStreamRecord): { key: string; value: string; headers: Record<string, string> } {
  return {
    key: record.eventId,
    value: JSON.stringify({ stream, eventId: record.eventId, occurredAt: new Date(record.occurredAtMs).toISOString(), schema: record.schema, payload: record.payload }),
    headers: { schema: record.schema },
  };
}

export class PublicFirehoseMirror {
  private readonly consumer: Consumer;
  private readonly producer: Producer;
  private readonly admin: Admin;
  private readonly topicToStream = new Map<string, PublicStreamName>();
  private running = false;
  private readonly compression;

  constructor(
    private readonly config: PublicFirehoseConfig,
    internal: { brokers: string[]; topics: Readonly<Record<PublicStreamName, string>> },
  ) {
    this.compression = ensureRedpandaCompressionCodec(process.env["REDPANDA_COMPRESSION"] ?? "zstd");
    const source = new Kafka({ clientId: "fedify-public-firehose-mirror", brokers: internal.brokers, logLevel: logLevel.WARN, retry: { initialRetryTime: 200, retries: 8 } });
    this.consumer = followReader(config.mirrorGroupId, source.consumer({ groupId: config.mirrorGroupId, sessionTimeout: 30_000, heartbeatInterval: 3_000 }));
    const target = publicBrokerClient(config, "fedify-public-firehose-writer");
    this.producer = target.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
    this.admin = target.admin();
    for (const name of PUBLIC_STREAM_NAMES) this.topicToStream.set(internal.topics[name], name);
  }

  /** Create any public topic that is missing, with the short retention. Existing topics are left as they are. */
  async ensureTopics(): Promise<void> {
    await this.admin.connect();
    try {
      const existing = new Set(await this.admin.listTopics());
      const missing = PUBLIC_STREAM_NAMES.map(publicTopicName).filter((t) => !existing.has(t));
      if (missing.length === 0) return;
      await this.admin.createTopics({
        waitForLeaders: true,
        topics: missing.map((topic) => ({
          topic,
          numPartitions: 1, // One partition: subscribers read each stream in order.
          replicationFactor: 1,
          configEntries: [
            { name: "cleanup.policy", value: "delete" },
            { name: "retention.ms", value: String(this.config.retentionMs) },
            { name: "retention.bytes", value: String(this.config.retentionBytes) },
            { name: "compression.type", value: "producer" },
            { name: "max.message.bytes", value: "1048576" },
          ],
        })),
      });
      logger.info({ topics: missing }, "[PublicFirehose] Created public topics");
    } finally {
      await this.admin.disconnect();
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.ensureTopics();
    await this.producer.connect();
    await this.consumer.connect();
    await this.consumer.subscribe({ topics: [...this.topicToStream.keys()], fromBeginning: false });
    await this.consumer.run({
      eachMessage: async ({ topic, message }) => {
        const stream = this.topicToStream.get(topic);
        const value = message.value;
        if (!stream || !value || value.length > 1_048_576) return;
        let parsed: unknown;
        try { parsed = JSON.parse(value.toString("utf8")); } catch { return; }
        const record = toPublicRecord(stream, parsed);
        if (!record) return;
        const out = publicMessage(stream, record);
        if (Buffer.byteLength(out.value) > 1_000_000) return;
        await this.producer.send({ topic: publicTopicName(stream), compression: this.compression, acks: -1, messages: [out] });
      },
    });
    logger.info({ groupId: this.config.mirrorGroupId }, "[PublicFirehose] Mirror started");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await Promise.allSettled([this.consumer.disconnect(), this.producer.disconnect()]);
  }
}
