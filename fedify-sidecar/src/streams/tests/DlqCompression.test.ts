import { afterEach, describe, expect, it, vi } from "vitest";
import { CompressionTypes } from "kafkajs";
import { createSearchIndexerService } from "../../search/service/SearchIndexerService.js";
import {
  CANONICAL_NOTIFICATION_DEAD_LETTER_TOPIC,
  kafkaCanonicalDeadLetterPublisher,
} from "../../protocol-bridge/notifications/CanonicalNotificationConsumer.js";
import { ensureRedpandaCompressionCodec } from "../kafka-compression.js";

afterEach(() => vi.unstubAllEnvs());

describe("dead-letter sends use the configured Redpanda codec", () => {
  it("search indexer DLQ", async () => {
    vi.stubEnv("REDPANDA_COMPRESSION", "gzip");
    const service = createSearchIndexerService({ brokers: ["localhost:9092"], redis: null });
    const send = vi.fn(async (_record: Record<string, unknown>) => []);
    (service as any).producer = { send };
    await (service as any).publishDlq("ap.firehose.v1", 0, "3", "{}", undefined, "boom", 1);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toMatchObject({ compression: CompressionTypes.GZIP });
  });

  it("canonical notification DLQ", async () => {
    const send = vi.fn(async (_record: Record<string, unknown>) => []);
    vi.stubEnv("REDPANDA_COMPRESSION", "none");
    const compression = ensureRedpandaCompressionCodec();
    await kafkaCanonicalDeadLetterPublisher({ send } as any, compression).publish("k", Buffer.from("v"));
    expect(send).toHaveBeenCalledWith({
      topic: CANONICAL_NOTIFICATION_DEAD_LETTER_TOPIC,
      acks: -1, compression: CompressionTypes.None, messages: [{ key: "k", value: Buffer.from("v") }],
    });
  });
});
