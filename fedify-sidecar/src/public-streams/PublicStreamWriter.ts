/**
 * Copies the public part of each offered topic into the replay buffer.
 *
 * One consumer group across every sidecar replica, so each record is written
 * once. Readers on every replica then follow the buffer, not Redpanda, so a
 * subscriber on any replica sees every record.
 */
import { Kafka, logLevel, type Consumer } from "kafkajs";
import { followReader } from "../streams/StreamReaderWatch.js";
import { ensureRedpandaCompressionCodec } from "../streams/kafka-compression.js";
import { logger } from "../utils/logger.js";
import { toPublicRecord, type PublicStreamName } from "./catalog.js";
import type { PublicStreamBuffer } from "./PublicStreamBuffer.js";

export interface PublicStreamWriterOptions {
  brokers: string[];
  groupId: string;
  topics: Readonly<Partial<Record<PublicStreamName, string>>>;
  /** Largest raw topic record read, in bytes. Larger ones are skipped. */
  maxMessageBytes?: number;
}

export class PublicStreamWriter {
  private readonly consumer: Consumer;
  private readonly topicToStream = new Map<string, PublicStreamName>();
  private readonly maxMessageBytes: number;
  private trimTimer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastReport = Date.now();
  private readonly counts = new Map<PublicStreamName, { written: number; skipped: number }>();

  constructor(private readonly buffer: PublicStreamBuffer, private readonly options: PublicStreamWriterOptions) {
    ensureRedpandaCompressionCodec(process.env["REDPANDA_COMPRESSION"] ?? "zstd");
    const kafka = new Kafka({ clientId: "fedify-public-streams-writer", brokers: options.brokers, logLevel: logLevel.WARN, retry: { initialRetryTime: 200, retries: 8 } });
    this.consumer = followReader(options.groupId, kafka.consumer({ groupId: options.groupId, sessionTimeout: 30_000, heartbeatInterval: 3_000 }));
    for (const [stream, topic] of Object.entries(options.topics) as Array<[PublicStreamName, string | undefined]>) {
      if (topic) this.topicToStream.set(topic, stream);
    }
    this.maxMessageBytes = Math.min(Math.max(options.maxMessageBytes ?? 1_048_576, 16_384), 4_194_304);
  }

  async start(): Promise<void> {
    if (this.running || this.topicToStream.size === 0) return;
    this.running = true;
    await this.consumer.connect();
    // New subscribers start from now; replay covers only what arrived since this started.
    await this.consumer.subscribe({ topics: [...this.topicToStream.keys()], fromBeginning: false });
    await this.consumer.run({
      eachMessage: async ({ topic, message }) => {
        const stream = this.topicToStream.get(topic);
        const value = message.value;
        if (!stream || !value) return;
        const count = this.counts.get(stream) ?? { written: 0, skipped: 0 };
        this.counts.set(stream, count);
        if (value.length > this.maxMessageBytes) { count.skipped++; return; }
        let parsed: unknown;
        try { parsed = JSON.parse(value.toString("utf8")); } catch { count.skipped++; return; }
        const record = toPublicRecord(stream, parsed);
        if (!record) { count.skipped++; return; }
        // A Redis failure throws, so Redpanda redelivers rather than the record being lost.
        const id = await this.buffer.append(stream, record);
        if (id) count.written++; else count.skipped++;
      },
    });
    const trimAll = () => {
      for (const stream of this.topicToStream.values()) {
        void this.buffer.trim(stream).catch((error) => logger.warn({ stream, error: String(error) }, "[PublicStreams] Trim failed"));
      }
      if (Date.now() - this.lastReport >= 3_600_000) {
        this.lastReport = Date.now();
        const summary = Object.fromEntries(this.counts);
        if (Object.keys(summary).length) logger.info({ counts: summary }, "[PublicStreams] Records written to the replay buffer in the last hour");
        this.counts.clear();
      }
    };
    this.trimTimer = setInterval(trimAll, 60_000);
    this.trimTimer.unref?.();
    logger.info({ groupId: this.options.groupId, topics: [...this.topicToStream.keys()] }, "[PublicStreams] Writer started");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.trimTimer) clearInterval(this.trimTimer);
    try { await this.consumer.disconnect(); } catch { /* best effort */ }
  }
}
