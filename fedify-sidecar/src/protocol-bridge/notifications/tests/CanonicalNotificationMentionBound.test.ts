import { describe, expect, it, vi } from "vitest";
import {
  CanonicalNotificationConsumer,
  MAX_NOTIFICATION_MENTIONS,
} from "../CanonicalNotificationConsumer.js";
import type { CanonicalNotificationPayload } from "../CanonicalNotificationConsumer.js";

// The canonical producer (CanonicalIntentPublisher.serializeIntent) dedupes
// mentions but does not cap them, so a post with more than 64 distinct
// mentions is valid producer output. It must not be rejected as malformed:
// with the quarantine disabled (production default) that holds the offset and
// stalls every later notification on the partition.

function makeConsumer() {
  const subject = new CanonicalNotificationConsumer({
    brokers: ["127.0.0.1:9092"],
    clientId: "test-notify",
    consumerGroupId: "test-notify-group",
    canonicalTopic: "canonical.v1",
    activityPodsBaseUrl: "http://127.0.0.1:3000",
    activityPodsBearerToken: "not-a-real-token",
    concurrency: 2,
    notifyTimeoutMs: 1000,
  });
  const commitOffsets = vi.fn(async () => undefined);
  const sent: CanonicalNotificationPayload[] = [];
  const internals = subject as unknown as {
    consumer: unknown;
    callActivityPods: (payload: CanonicalNotificationPayload) => Promise<void>;
    processBatch: (batch: unknown) => Promise<void>;
  };
  internals.consumer = { commitOffsets };
  internals.callActivityPods = vi.fn(async (payload: CanonicalNotificationPayload) => {
    sent.push(payload);
  });
  return { internals, commitOffsets, sent };
}

function batchOf(event: Record<string, unknown>) {
  return {
    batch: {
      topic: "canonical.v1",
      partition: 0,
      messages: [{ offset: "7", value: Buffer.from(JSON.stringify(event)) }],
    },
    resolveOffset: vi.fn(),
    heartbeat: vi.fn(async () => undefined),
    isRunning: () => true,
    isStale: () => false,
  };
}

function postCreate(mentions: unknown[]) {
  return {
    kind: "PostCreate",
    canonicalIntentId: "intent-many-mentions",
    sourceProtocol: "activitypub",
    actor: { activityPubActorUri: "https://remote.example/users/alice" },
    createdAt: "2026-11-12T00:00:00.000Z",
    mentions,
  };
}

const mentionUri = (i: number) => `https://pod.example/users/u${i}`;

describe("canonical notification mention bound", () => {
  it("delivers a post with more than 64 distinct mentions and commits the offset", async () => {
    const { internals, commitOffsets, sent } = makeConsumer();
    const mentions = Array.from({ length: 65 }, (_, i) => mentionUri(i));
    const batch = batchOf(postCreate(mentions));

    await internals.processBatch(batch);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.mentions).toEqual(mentions.slice(0, MAX_NOTIFICATION_MENTIONS));
    expect(batch.resolveOffset).toHaveBeenCalledWith("7");
    expect(commitOffsets).toHaveBeenCalledWith([{ topic: "canonical.v1", partition: 0, offset: "8" }]);
  });

  it("forwards lists within the bound unchanged", async () => {
    const { internals, sent } = makeConsumer();
    const mentions = Array.from({ length: 3 }, (_, i) => mentionUri(i));

    await internals.processBatch(batchOf(postCreate(mentions)));

    expect(sent[0]!.mentions).toEqual(mentions);
  });

  it("still treats malformed mention entries as invalid payloads", async () => {
    const { internals, commitOffsets, sent } = makeConsumer();
    const batch = batchOf(postCreate([mentionUri(1), 42]));

    // Quarantine is disabled, so the invalid record keeps its offset.
    await expect(internals.processBatch(batch)).rejects.toThrow(/quarantine not enabled/);
    expect(sent).toHaveLength(0);
    expect(batch.resolveOffset).not.toHaveBeenCalled();
    expect(commitOffsets).not.toHaveBeenCalled();
  });

  it("forwards the reply parent, the quoted post and a bounded excerpt", async () => {
    const { internals, sent } = makeConsumer();
    const parent = { canonicalObjectId: "p", atUri: "at://did:plc:alice/app.bsky.feed.post/1" };
    await internals.processBatch(
      batchOf({
        ...postCreate([]),
        sourceProtocol: "atproto",
        inReplyTo: parent,
        quoteOf: parent,
        content: { kind: "note", plaintext: "y".repeat(1500) },
      }),
    );
    expect(sent[0]!.inReplyTo).toEqual(parent);
    expect(sent[0]!.quoteOf).toEqual(parent);
    expect(sent[0]!.content).toEqual({ text: "y".repeat(1000) });
  });
});
