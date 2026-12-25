import { describe, expect, it, vi } from "vitest";

vi.mock("../../utils/logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { ProtocolBridgeRuntime } from "../runtime/ProtocolBridgeRuntime.js";
import { ActivityPubBridgeIngressClient } from "../runtime/ActivityPubBridgeIngressClient.js";
import type { TranslationContext } from "../ports/ProtocolBridgePorts.js";

const translationContext: TranslationContext = {
  now: () => new Date("2026-04-03T10:00:00.000Z"),
  resolveActorRef: async (ref) => ref,
  resolveObjectRef: async (ref) => ref,
};

describe("protocol bridge runtime", () => {
  it("unwraps AP source wrapper events and skips mirrored loopback wrappers", async () => {
    const apToAtWorker = {
      process: vi.fn().mockResolvedValue(null),
    };

    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"],
        clientId: "runtime-test",
        consumerGroupId: "runtime-test",
        apSourceTopic: "ap.stream1.local-public.v1",
        atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1",
        apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: true,
        enableAtToAp: false,
      },
      translationContext,
      apToAtWorker: apToAtWorker as any,
    });

    await runtime.handleApSourceEvent({
      schema: "ap.outbox.committed.v1",
      activity: {
        id: "https://example.com/activities/1",
        type: "Create",
        actor: "https://example.com/users/alice",
      },
    });

    await runtime.handleApSourceEvent({
      activity: {
        id: "https://example.com/activities/2",
        type: "Create",
        actor: "https://example.com/users/alice",
      },
      bridge: {
        canonicalIntentId: "intent-2",
        sourceProtocol: "atproto",
        provenance: {
          originProtocol: "atproto",
          originEventId: "at://did:plc:alice/app.bsky.feed.post/3k2",
          mirroredFromCanonicalIntentId: "intent-2",
          projectionMode: "mirrored",
        },
      },
    });

    expect(apToAtWorker.process).toHaveBeenCalledTimes(1);
    expect(apToAtWorker.process).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "https://example.com/activities/1",
      }),
      translationContext,
    );
  });

  it("skips duplicate local AP source events that share the same outbox intent id", async () => {
    const apToAtWorker = {
      process: vi.fn().mockResolvedValue(null),
    };

    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"],
        clientId: "runtime-test",
        consumerGroupId: "runtime-test",
        apSourceTopic: "ap.stream1.local-public.v1",
        atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1",
        apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: true,
        enableAtToAp: false,
      },
      translationContext,
      apToAtWorker: apToAtWorker as any,
    });

    const event = {
      outboxIntentId: "intent-duplicate-1",
      activity: {
        id: "https://example.com/activities/1",
        type: "Create",
        actor: "https://example.com/users/alice",
      },
    };

    await runtime.handleApSourceEvent(event);
    await runtime.handleApSourceEvent(event);

    expect(apToAtWorker.process).toHaveBeenCalledTimes(1);
  });

  it("shares in-flight projection failures without marking the intent complete", async () => {
    let fail!: (error: Error) => void;
    const process = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail=reject; }))
      .mockResolvedValue(null);
    const runtime=new ProtocolBridgeRuntime({
      config:{brokers:["localhost:9092"],clientId:"runtime-test",consumerGroupId:"runtime-test",
        apSourceTopic:"ap.stream1.local-public.v1",atCommitTopic:"at.commit.v1",
        atVerifiedIngressTopic:"at.ingress.v1",apIngressTopic:"ap.atproto-ingress.v1",
        enableApToAt:true,enableAtToAp:false},
      translationContext,apToAtWorker:{process} as any,
    });
    const event={outboxIntentId:"retry-intent",activity:{
      id:"https://example.com/activities/retry",type:"Create",actor:"https://example.com/users/alice"}};
    const first=runtime.handleApSourceEvent(event);
    const second=runtime.handleApSourceEvent(event);
    const result=Promise.allSettled([first,second]);
    await Promise.resolve();
    expect(process).toHaveBeenCalledTimes(1);
    fail(new Error("projection unavailable"));
    expect((await result).map(x=>x.status)).toEqual(["rejected","rejected"]);
    await runtime.handleApSourceEvent(event);
    await runtime.handleApSourceEvent(event);
    expect(process).toHaveBeenCalledTimes(2);
  });

  it("fans out persisted AT commit create and delete ops into the AT->AP worker", async () => {
    const atToApWorker = {
      process: vi.fn().mockResolvedValue(null),
    };

    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"],
        clientId: "runtime-test",
        consumerGroupId: "runtime-test",
        apSourceTopic: "ap.stream1.local-public.v1",
        atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1",
        apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: false,
        enableAtToAp: true,
      },
      translationContext,
      atToApWorker: atToApWorker as any,
    });

    await runtime.handleAtCommitEvent({
      did: "did:plc:alice",
      ops: [
        {
          action: "create",
          collection: "site.standard.document",
          rkey: "3karticle",
          uri: "at://did:plc:alice/site.standard.document/3karticle",
          cid: "bafy-article",
          record: {
            $type: "site.standard.document",
            title: "Article",
            text: "Body",
          },
          bridge: {
            canonicalIntentId: "intent-article",
            sourceProtocol: "activitypub",
            provenance: {
              originProtocol: "activitypub",
              originEventId: "https://example.com/activities/article",
              mirroredFromCanonicalIntentId: "intent-article",
              projectionMode: "mirrored",
            },
          },
        },
        {
          action: "delete",
          collection: "org.activitypods.emojiReaction",
          rkey: "3kdelete",
          canonicalRefId: "canonical-emoji-reaction-1",
          subjectUri: "at://did:plc:bob/app.bsky.feed.post/3kpost",
          subjectCid: "bafy-post",
          reactionContent: ":party_parrot:",
          reactionEmoji: {
            shortcode: ":party_parrot:",
            emojiId: "https://emoji.example/party-parrot",
            icon: {
              uri: "https://emoji.example/party-parrot.png",
              mediaType: "image/png",
            },
            domain: "emoji.example",
          },
        },
      ],
    });

    expect(atToApWorker.process).toHaveBeenCalledTimes(2);
    expect(atToApWorker.process).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        repoDid: "did:plc:alice",
        rkey: "3karticle",
        bridge: expect.objectContaining({
          originProtocol: "activitypub",
        }),
      }),
      translationContext,
    );
    expect(atToApWorker.process).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        repoDid: "did:plc:alice",
        collection: "org.activitypods.emojiReaction",
        operation: "delete",
        subjectUri: "at://did:plc:bob/app.bsky.feed.post/3kpost",
        reactionContent: ":party_parrot:",
        reactionEmoji: expect.objectContaining({
          shortcode: ":party_parrot:",
        }),
      }),
      translationContext,
    );
  });

  it("leaves standard.site records taken only for search out of the bridge", async () => {
    const atToApWorker = { process: vi.fn().mockResolvedValue(null) };
    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "runtime-test", consumerGroupId: "runtime-test",
        apSourceTopic: "ap.stream1.local-public.v1", atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1", apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: false, enableAtToAp: true,
      },
      translationContext,
      atToApWorker: atToApWorker as any,
    });
    await runtime.handleAtVerifiedIngressEvent({
      seq: 7, did: "did:plc:stranger", eventType: "#commit", verifiedAt: "2026-12-05T00:00:00.000Z",
      source: "wss://relay.example", admission: "standard_site",
      commit: {
        rev: "3krev", operation: "create", collection: "site.standard.document", rkey: "3mdoc",
        cid: "bafy-doc", signatureValid: true,
        record: { $type: "site.standard.document", site: "https://a.example", title: "T", publishedAt: "2026-12-05T00:00:00Z" },
      },
    });
    expect(atToApWorker.process).not.toHaveBeenCalled();
  });

  it("does not bridge posts read only to complete a conversation", async () => {
    const atToApWorker = { process: vi.fn().mockResolvedValue(null) };
    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "runtime-test", consumerGroupId: "runtime-test",
        apSourceTopic: "ap.stream1.local-public.v1", atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1", apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: false, enableAtToAp: true,
      },
      translationContext,
      atToApWorker: atToApWorker as any,
    });
    await runtime.handleAtVerifiedIngressEvent({
      seq: 0, did: "did:plc:stranger", eventType: "#commit", verifiedAt: "2026-12-05T00:00:00.000Z",
      source: "thread-backfill", admission: "thread_backfill",
      commit: {
        rev: "3krev", operation: "create", collection: "app.bsky.feed.post", rkey: "3mpost",
        cid: "bafy-post", signatureValid: true,
        record: { $type: "app.bsky.feed.post", text: "a reply in someone else's thread", createdAt: "2026-12-05T00:00:00Z" },
      },
    });
    expect(atToApWorker.process).not.toHaveBeenCalled();
  });

  it("tells canonical.v1 what outside ATProto accounts do when the bridge to ActivityPub is off", async () => {
    const subscriptions: unknown[] = [];
    const canonicalPublisher = { publish: vi.fn().mockResolvedValue(undefined) };
    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"], clientId: "runtime-test", consumerGroupId: "g",
        apSourceTopic: "ap.stream1.local-public.v1", atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1", apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: false, enableAtToAp: false,
      },
      translationContext,
      canonicalPublisher,
      isLocalDid: async (did) => did === "did:plc:ours",
      consumerFactory: (groupId) => ({
        connect: async () => {}, run: async () => {}, stop: async () => {}, disconnect: async () => {},
        subscribe: async (subscription) => { subscriptions.push({ groupId, ...subscription }); },
      }),
    });
    await runtime.start();
    expect(subscriptions).toEqual([{ groupId: "g-at-ingress-to-canonical", topic: "at.ingress.v1", fromBeginning: true }]);

    const follow = {
      seq: 9, did: "did:plc:outside", eventType: "#commit", verifiedAt: "2026-12-24T00:00:00.000Z", source: "wss://relay.example",
      commit: {
        rev: "3krev", operation: "create", collection: "app.bsky.graph.follow", rkey: "3kfollow", cid: "bafy", signatureValid: true,
        record: { $type: "app.bsky.graph.follow", subject: "did:plc:ours", createdAt: "2026-12-24T00:00:00.000Z" },
      },
    };
    await runtime.handleAtVerifiedIngressEvent(follow);
    await runtime.handleAtVerifiedIngressEvent({ ...follow, admission: "topic_sample" });
    await runtime.handleAtVerifiedIngressEvent({
      ...follow, commit: { ...follow.commit, record: { ...follow.commit.record, subject: "did:plc:elsewhere" } },
    });
    expect(canonicalPublisher.publish).toHaveBeenCalledTimes(1);
    expect(canonicalPublisher.publish.mock.calls[0]![0]).toMatchObject({
      kind: "FollowAdd", sourceProtocol: "atproto", sourceAccountRef: { did: "did:plc:outside" }, subject: { did: "did:plc:ours" },
    });

    canonicalPublisher.publish.mockRejectedValueOnce(new Error("broker away"));
    await expect(runtime.handleAtVerifiedIngressEvent(follow)).rejects.toMatchObject({ transient: true });
  });

  it("maps verified AT ingress commit events into the AT->AP worker shape", async () => {
    const atToApWorker = {
      process: vi.fn().mockResolvedValue(null),
    };

    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: ["localhost:9092"],
        clientId: "runtime-test",
        consumerGroupId: "runtime-test",
        apSourceTopic: "ap.stream1.local-public.v1",
        atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.ingress.v1",
        apIngressTopic: "ap.atproto-ingress.v1",
        enableApToAt: false,
        enableAtToAp: true,
      },
      translationContext,
      atToApWorker: atToApWorker as any,
    });

    await runtime.handleAtVerifiedIngressEvent({
      seq: 101,
      did: "did:plc:alice",
      eventType: "#commit",
      verifiedAt: "2026-04-03T12:00:00.000Z",
      source: "wss://relay.example",
      commit: {
        rev: "3krev",
        operation: "update",
        collection: "app.bsky.feed.post",
        rkey: "3kpost",
        cid: "bafy-post",
        canonicalRefId: "canonical-post-1",
        signatureValid: true,
        record: {
          $type: "app.bsky.feed.post",
          text: "Updated text",
          createdAt: "2026-04-03T11:55:00.000Z",
        },
      },
    });

    expect(atToApWorker.process).toHaveBeenCalledTimes(1);
    expect(atToApWorker.process).toHaveBeenCalledWith(
      expect.objectContaining({
        repoDid: "did:plc:alice",
        uri: "at://did:plc:alice/app.bsky.feed.post/3kpost",
        collection: "app.bsky.feed.post",
        rkey: "3kpost",
        cid: "bafy-post",
        canonicalRefId: "canonical-post-1",
        operation: "update",
        record: expect.objectContaining({
          $type: "app.bsky.feed.post",
          text: "Updated text",
        }),
      }),
      translationContext,
    );
  });

  it("delivers mirrored AP ingress events to the ActivityPods internal bridge endpoint", async () => {
    const requestFn = vi.fn().mockResolvedValue({
      statusCode: 202,
      body: {
        text: vi.fn().mockResolvedValue(""),
      },
    });

    const client = new ActivityPubBridgeIngressClient(
      {
        activityPodsBaseUrl: "http://localhost:3000",
        bearerToken: "test-token",
      },
      requestFn as any,
    );

    await client.deliver({
      version: 1,
      activityId: "https://example.com/activities/1",
      actor: "https://example.com/users/alice",
      activity: {
        id: "https://example.com/activities/1",
        type: "Create",
        actor: "https://example.com/users/alice",
      },
      bridge: {
        canonicalIntentId: "intent-1",
        sourceProtocol: "atproto",
        provenance: {
          originProtocol: "atproto",
          originEventId: "at://did:plc:alice/app.bsky.feed.post/3k1",
          mirroredFromCanonicalIntentId: "intent-1",
          projectionMode: "mirrored",
        },
      },
      receivedAt: "2026-04-03T12:00:00.000Z",
    });

    expect(requestFn).toHaveBeenCalledWith(
      "http://localhost:3000/api/internal/atproto-bridge/receive",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          authorization: "Bearer test-token",
        }),
      }),
    );
  });
});
