import { describe, expect, it, vi } from "vitest";
import {
  RedpandaEventPublisher, type KafkaProducerLike,
} from "../../core-domain/events/RedpandaEventPublisher.js";
import {
  AT_EVENT_JSON_LIMITS,
  AT_RECORD_JSON_LIMITS,
  AT_SYNC_MAX_FRAME_BYTES,
  AT_SYNC_RAW_MAX_EVENT_BYTES,
  AT_SYNC_RAW_TOPIC_MAX_MESSAGE_BYTES,
  AT_SYNC_RAW_FETCH_BYTES_PER_PARTITION,
  AT_SYNC_RAW_FETCH_BYTES,
} from "../ingress/AtExternalFirehosePayloadLimits.js";
import { sanitizeJsonObject } from "../../utils/safe-json.js";
import { buildTopicDefinitions, buildConfigEntries } from "../../streams/redpanda-topic-governance.js";

const rawTopic = "at.firehose.raw.v1";
function mockProducer(): KafkaProducerLike {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue([]),
  };
}
function rawEvent(rawCborBase64: string) {
  return {
    seq: 1, eventType: "#commit", did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
    source: "wss://relay.example.test/xrpc/com.atproto.sync.subscribeRepos",
    receivedAt: "2026-11-12T12:00:00Z", rawCborBase64,
  };
}

describe("external Sync full-frame Redpanda payload limits", () => {
  it("uses the normative decimal 5 MB frame ceiling, not 5 MiB", () => {
    expect(AT_SYNC_MAX_FRAME_BYTES).toBe(5_000_000);
    expect(AT_SYNC_MAX_FRAME_BYTES).toBeLessThan(5 * 1024 * 1024);
  });

  it("supports a maximum-sized raw CBOR frame without raising ordinary event limits", async () => {
    const producer = mockProducer();
    const publisher = new RedpandaEventPublisher({
      brokers: ["localhost:9092"], clientId: "large-sync-test",
      compression: "none", largeRawFirehoseTopic: rawTopic,
    }, producer);
    const encoded = Buffer.alloc(AT_SYNC_MAX_FRAME_BYTES, 0x7b).toString("base64");
    const body = rawEvent(encoded);
    await publisher.publish(rawTopic, body as any);
    expect(producer.send).toHaveBeenCalledTimes(1);
    const call = (producer.send as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    const serialized = call.messages[0].value as string;
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(AT_SYNC_RAW_MAX_EVENT_BYTES);
    expect(JSON.parse(serialized).rawCborBase64).toBe(encoded);
    expect(call.topic).toBe(rawTopic);
    expect(AT_SYNC_RAW_TOPIC_MAX_MESSAGE_BYTES).toBeGreaterThan(AT_SYNC_RAW_MAX_EVENT_BYTES);
    expect(AT_SYNC_RAW_FETCH_BYTES_PER_PARTITION).toBeGreaterThan(AT_SYNC_RAW_TOPIC_MAX_MESSAGE_BYTES);
    expect(AT_SYNC_RAW_FETCH_BYTES).toBeGreaterThan(AT_SYNC_RAW_FETCH_BYTES_PER_PARTITION);
    await expect(publisher.publish("at.ingress.v1", body as any))
      .rejects.toMatchObject({code: "SAFE_JSON_TOO_LARGE"});
    expect(producer.send).toHaveBeenCalledTimes(1);
  }, 20000);

  it("does not allow a large raw topic without explicit verified source configuration", async () => {
    const producer = mockProducer();
    const publisher = new RedpandaEventPublisher({
      brokers: ["localhost:9092"], clientId: "small-sync-test",
      compression: "none",
    }, producer);
    await expect(publisher.publish(rawTopic, rawEvent("X".repeat(600_000)) as any))
      .rejects.toMatchObject({code: "SAFE_JSON_TOO_LARGE"});
    expect(producer.send).not.toHaveBeenCalled();
  });

  it("publishes any record the commit verifier accepts, however deeply it nests", async () => {
    const nested = (levels: number): Record<string, unknown> => {
      let node: Record<string, unknown> = { plaintext: "deepest" };
      for (let i = 0; i < levels; i++) node = { children: node };
      return node;
    };
    const record = {
      $type: "site.standard.document",
      content: nested(AT_RECORD_JSON_LIMITS.maxDepth - 2),
      blocks: Array.from({ length: AT_RECORD_JSON_LIMITS.maxArrayLength }, (_, i) => i),
    };
    // At the verifier's limits, and refused just past them.
    expect(() => sanitizeJsonObject(record, AT_RECORD_JSON_LIMITS)).not.toThrow();
    expect(() => sanitizeJsonObject({ content: nested(AT_RECORD_JSON_LIMITS.maxDepth) }, AT_RECORD_JSON_LIMITS)).toThrow();

    const producer = mockProducer();
    const publisher = new RedpandaEventPublisher({
      brokers: ["localhost:9092"], clientId: "deep-record-test", compression: "none",
    }, producer);
    await publisher.publish("at.ingress.v1", { did: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", commit: { record } } as any);
    const call = (producer.send as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(JSON.parse(call.messages[0].value).commit.record).toEqual(record);

    await expect(publisher.publish("at.ingress.v1", { record: nested(AT_EVENT_JSON_LIMITS.maxDepth) } as any))
      .rejects.toMatchObject({ code: "SAFE_JSON_TOO_DEEP" });
  });

  it("refuses large-message budget on a canonical or unrelated topic", () => {
    expect(() => new RedpandaEventPublisher({
      brokers:["localhost:9092"], clientId:"unsafe",
      largeRawFirehoseTopic:"at.ingress.v1",
    }, mockProducer())).toThrow(/isolated raw topic namespace/);
  });

  it("governs larger messages only on enabled external raw firehose topics", () => {
    const enabled = buildTopicDefinitions("production", {
      enableVerifiedExternalFirehose:true,
    });
    const raw = enabled.find(t => t.topic === rawTopic);
    expect(raw?.maxMessageBytes).toBe(AT_SYNC_RAW_TOPIC_MAX_MESSAGE_BYTES);
    expect(enabled.filter(t => t.maxMessageBytes !== undefined))
      .toHaveLength(1);
    expect(buildConfigEntries(raw!, "production"))
      .toContainEqual({name:"max.message.bytes",value:String(AT_SYNC_RAW_TOPIC_MAX_MESSAGE_BYTES)});
    const trusted = enabled.find(t => t.topic === "at.ingress.v1");
    expect(trusted).toBeDefined();
    expect(buildConfigEntries(trusted!, "production")
      .some(entry => entry.name === "max.message.bytes")).toBe(false);
    expect(buildTopicDefinitions("production")
      .find(t => t.topic === rawTopic)?.maxMessageBytes).toBeUndefined();
  });
});
