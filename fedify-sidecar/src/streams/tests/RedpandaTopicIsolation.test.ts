import { afterEach, describe, expect, it, vi } from "vitest";
import { CompressionTypes } from "kafkajs";
import { buildTopicDefinitions } from "../redpanda-topic-governance.js";
import { RedPandaProducer, type RedPandaConfig } from "../redpanda-producer.js";

afterEach(() => vi.unstubAllEnvs());

describe("Redpanda topic role isolation", () => {
  it("governs explicitly renamed producer topics with original role policies", () => {
    vi.stubEnv("STREAM1_TOPIC", "paper.test.local.v1");
    vi.stubEnv("FIREHOSE_TOPIC", "paper.test.firehose.v1");
    vi.stubEnv("REDPANDA_FIREHOSE_TOPIC", "paper.test.firehose.v1");
    const topics = buildTopicDefinitions("production");
    expect(topics.find(t => t.topic === "paper.test.local.v1")).toMatchObject({
      partitions: 3, replicationFactor: 3, retentionMs: 7 * 86400000
    });
    expect(topics.find(t => t.topic === "paper.test.firehose.v1")).toMatchObject({
      partitions: 1, replicationFactor: 3, retentionMs: 30 * 86400000
    });
    expect(topics.some(t => t.topic === "ap.stream1.local-public.v1")).toBe(false);
  });

  it("refuses a public stream aliasing a restricted or unrelated role", () => {
    vi.stubEnv("STREAM1_TOPIC", "canonical.v1");
    expect(() => buildTopicDefinitions("production")).toThrow(/role collision/);
  });

  it("refuses an AT raw ingress topic aliasing a public log", () => {
    vi.stubEnv("AT_EXTERNAL_FIREHOSE_RAW_TOPIC", "ap.firehose.v1");
    expect(() => buildTopicDefinitions("production")).toThrow(/role collision/);
  });

  it("refuses a renamed firehose without matching indexer configuration", () => {
    vi.stubEnv("FIREHOSE_TOPIC", "paper.test.firehose.v1");
    expect(() => buildTopicDefinitions("production")).toThrow(/alias REDPANDA_FIREHOSE_TOPIC/);
  });

  it("refuses a producer-only legacy stream override", () => {
    vi.stubEnv("REDPANDA_STREAM1_TOPIC", "paper.test.local.v1");
    expect(() => buildTopicDefinitions("production")).toThrow(/alias REDPANDA_STREAM1_TOPIC/);
  });

  it("refuses custom tombstone aliases that disagree", () => {
    vi.stubEnv("TOMBSTONE_TOPIC", "paper.test.deletes.v1");
    vi.stubEnv("REDPANDA_TOMBSTONE_TOPIC", "paper.test.deletes.v1");
    vi.stubEnv("TOMBSTONES_TOPIC", "ap.tombstones.v1");
    expect(() => buildTopicDefinitions("production")).toThrow(/alias TOMBSTONES_TOPIC/);
  });

  it("refuses duplicate producer destinations even with governance bypassed", () => {
    const config: RedPandaConfig = {
      brokers: ["127.0.0.1:19092"], clientId: "topic-isolation-test",
      connectionTimeout: 1000, requestTimeout: 1000,
      stream1Topic: "ap.stream1.local-public.v1", stream2Topic: "ap.stream2.remote-public.v1",
      firehoseTopic: "ap.firehose.v1", tombstoneTopic: "ap.tombstones.v1",
      compressionType: CompressionTypes.GZIP, batchSize: 16384, lingerMs: 5,
    };
    expect(() => new RedPandaProducer({...config, tombstoneTopic: config.firehoseTopic}))
      .toThrow(/roles must be distinct/);
    expect(() => new RedPandaProducer({...config, firehoseTopic: " bad "}))
      .toThrow(/Invalid ActivityPub event topic/);
  });
});
