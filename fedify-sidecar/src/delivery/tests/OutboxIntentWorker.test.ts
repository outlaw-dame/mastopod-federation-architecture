vi.mock("../../utils/logger.js", () => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { describe, expect, it, vi } from "vitest";
import {
  OutboxIntentWorker,
  type OutboxIntentWorkerConfig,
} from "../outbox-intent-worker.js";
import type { OutboxIntent } from "../../queue/sidecar-redis-queue.js";
import { DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY } from "../../protocol-bridge/projectors/activitypub/ActivityPubDeliveryPolicy.js";
import { APDM_OUTBOX_INTENT_MAX_AGE_MS } from "../apdm-replay-horizon.js";
import { ContentTermScreen } from "../../content-terms/ContentTermScreen.js";
import { ContentTermFilter, resolveContentTermConfig } from "../../content-terms/ContentTermFilter.js";

class TestOutboxIntentWorker extends OutboxIntentWorker {
  async runIntent(messageId: string, intent: OutboxIntent): Promise<void> {
    return this.processIntent(messageId, intent);
  }
}

function makeIntent(overrides: Partial<OutboxIntent> = {}): OutboxIntent {
  return {
    intentId: "intent-001",
    activityId: "https://example.com/activities/1",
    actorUri: "https://example.com/users/alice",
    activity: JSON.stringify({
      id: "https://example.com/activities/1",
      type: "Create",
      actor: "https://example.com/users/alice",
      object: {
        id: "https://example.com/objects/1",
        type: "Note",
        content: "Hello",
      },
    }),
    targets: [
      {
        inboxUrl: "https://remote.example/users/bob/inbox",
        sharedInboxUrl: "https://remote.example/inbox",
        deliveryUrl: "https://remote.example/inbox",
        targetDomain: "remote.example",
      },
    ],
    createdAt: Date.now() - 100,
    attempt: 0,
    maxAttempts: 8,
    notBeforeMs: 0,
    meta: {
      isPublicActivity: true,
      isPublicIndexable: true,
      visibility: "public",
    },
    ...overrides,
  };
}

function makeQueue(overrides: Record<string, unknown> = {}) {
  return {
    consumeOutboxIntents: async function* () {},
    getOutboxIntentState: vi.fn().mockResolvedValue({}),
    markOutboxIntentEventLogPublished: vi.fn().mockResolvedValue(undefined),
    enqueueOutboundBatchForIntent: vi.fn().mockResolvedValue({ enqueued: true, jobCount: 1 }),
    markOutboxIntentCompleted: vi.fn().mockResolvedValue(undefined),
    enqueueOutboxIntent: vi.fn().mockResolvedValue("retry-msg-1"),
    ack: vi.fn().mockResolvedValue(undefined),
    moveToDlq: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function makeRedpanda(overrides: Record<string, unknown> = {}) {
  return {
    publishToStream1: vi.fn().mockResolvedValue(undefined),
    publishTombstone: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function makeDelayScheduler(overrides: Record<string, unknown> = {}) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    persistReplacementAndAck: vi.fn().mockResolvedValue(undefined),
    promoteDue: vi.fn().mockResolvedValue(0),
    ...overrides,
  } as any;
}

function makeConfig(overrides: Partial<OutboxIntentWorkerConfig> = {}): OutboxIntentWorkerConfig {
  return {
    concurrency: 1,
    outboundJobMaxAttempts: 10,
    activityPubOutboundDeliveryPolicy: DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY,
    // These tests pin delivery to the advertised shared inbox even for one
    // recipient; the default (shared only for 2+ recipients) has its own tests.
    sharedInboxMinRecipients: 1,
    ...overrides,
  };
}

function expectCalledBefore(first: ReturnType<typeof vi.fn>, second: ReturnType<typeof vi.fn>) {
  expect(first).toHaveBeenCalled();
  expect(second).toHaveBeenCalled();
  const firstOrder = first.mock.invocationCallOrder[0];
  const secondOrder = second.mock.invocationCallOrder[0];
  if (firstOrder === undefined || secondOrder === undefined) {
    throw new Error("Expected both mocks to have invocation order entries");
  }
  expect(firstOrder).toBeLessThan(secondOrder);
}

describe("OutboxIntentWorker", () => {
  it("tells onCommitted of each activity once, also a private one, and not again when an intent is resumed", async () => {
    const onCommitted = vi.fn();
    const base = makeIntent();
    const like = JSON.stringify({ id: base.activityId, type: "Like", actor: base.actorUri, object: "https://example.com/bob/data/1", to: ["https://example.com/bob"] });
    const intent: OutboxIntent = { ...base, activity: like, targets: [], meta: { visibility: "direct", isPublicActivity: false } as any };
    await new TestOutboxIntentWorker(makeQueue(), makeRedpanda(), makeConfig({ onCommitted })).runIntent("m1", intent);
    expect(onCommitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "Like", object: "https://example.com/bob/data/1" }), base.actorUri);

    const resumed = makeQueue({ getOutboxIntentState: vi.fn().mockResolvedValue({ eventLogPublishedAt: Date.now() }) });
    await new TestOutboxIntentWorker(resumed, makeRedpanda(), makeConfig({ onCommitted })).runIntent("m2", intent);
    expect(onCommitted).toHaveBeenCalledTimes(1);
  });

  it("withdraws the public copy, by id only, when an edit makes a post private", async () => {
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(makeQueue(), redpanda, makeConfig());
    const base = makeIntent();
    const followers = [`${base.actorUri}/followers`];
    const objectId = new URL("/notes/private-now", base.actorUri).toString();
    const edit = (type: string): OutboxIntent => ({
      ...base,
      targets: [], // nobody on another server follows the author
      activity: JSON.stringify({ id: base.activityId, type, actor: base.actorUri, to: followers,
        object: { id: objectId, type: "Note", attributedTo: base.actorUri, content: "secret", to: followers } }),
      meta: { visibility: "followers", isPublicActivity: false } as any,
    });

    await worker.runIntent("msg-private", edit("Update"));
    expect(redpanda.publishToStream1).not.toHaveBeenCalled();
    expect(redpanda.publishTombstone).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ objectId, actorUri: base.actorUri, reason: "made_private" }),
    );
    expect(JSON.stringify(redpanda.publishTombstone.mock.calls)).not.toContain("secret");

    await worker.runIntent("msg-new-private", edit("Create"));
    expect(redpanda.publishTombstone).toHaveBeenCalledTimes(1);
  });

  it("publishes the event log and atomically fans out outbound jobs on success", async () => {
    const queue = makeQueue();
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig());
    const intent = makeIntent();

    await worker.runIntent("msg-001", intent);

    expect(redpanda.publishToStream1).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream1).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUri: intent.actorUri,
        outboxIntentId: intent.intentId,
      }),
    );
    expect(queue.markOutboxIntentEventLogPublished).toHaveBeenCalledWith(intent.intentId);
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledTimes(1);
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledWith(
      intent.intentId,
      expect.arrayContaining([
        expect.objectContaining({
          activityId: intent.activityId,
          actorUri: intent.actorUri,
          targetInbox: "https://remote.example/inbox",
          targetDomain: "remote.example",
          maxAttempts: 10,
        }),
      ]),
    );
    expect(queue.markOutboxIntentCompleted).toHaveBeenCalledWith(intent.intentId);
    expect(queue.ack).toHaveBeenCalledWith("outbox_intent", "msg-001");
    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
  });

  it("withholds our user's post that matches an enforced content term from every destination", async () => {
    const queue = makeQueue();
    const redpanda = makeRedpanda();
    const contentTerms = new ContentTermScreen(new ContentTermFilter(resolveContentTermConfig({
      CONTENT_TERMS: "Hello", CONTENT_TERMS_MODE: "enforce",
    })));
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig({ contentTerms }));

    await worker.runIntent("msg-001", makeIntent());

    expect(redpanda.publishToStream1).not.toHaveBeenCalled();
    expect(queue.enqueueOutboundBatchForIntent).not.toHaveBeenCalled();
    expect(queue.markOutboxIntentCompleted).toHaveBeenCalledWith("intent-001");
    expect(queue.ack).toHaveBeenCalledWith("outbox_intent", "msg-001");

    // Report-only, the same post goes out as usual.
    const reportQueue = makeQueue();
    const reportOnly = new ContentTermScreen(new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS: "Hello" })));
    await new TestOutboxIntentWorker(reportQueue, makeRedpanda(), makeConfig({ contentTerms: reportOnly })).runIntent("msg-002", makeIntent());
    expect(reportQueue.enqueueOutboundBatchForIntent).toHaveBeenCalledTimes(1);
  });

  it("deduplicates recipients only when ActivityPods supplied the same exact shared inbox", async () => {
    const queue = makeQueue({
      enqueueOutboundBatchForIntent: vi.fn().mockResolvedValue({ enqueued: true, jobCount: 1 }),
    });
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig());
    const intent = makeIntent({
      targets: [
        {
          inboxUrl: "https://remote.example/users/bob/inbox",
          sharedInboxUrl: "https://remote.example/inbox",
          deliveryUrl: "https://remote.example/inbox",
          targetDomain: "remote.example",
        },
        {
          inboxUrl: "https://remote.example/users/carol/inbox",
          sharedInboxUrl: "https://remote.example/inbox",
          deliveryUrl: "https://remote.example/inbox",
          targetDomain: "remote.example",
        },
      ],
    });

    await worker.runIntent("msg-shared", intent);

    const jobs = queue.enqueueOutboundBatchForIntent.mock.calls[0]?.[1] as Array<{ targetInbox: string }>;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.targetInbox).toBe("https://remote.example/inbox");
  });

  it("keeps distinct advertised shared inboxes on one hostname separate", async () => {
    const queue = makeQueue({
      enqueueOutboundBatchForIntent: vi.fn().mockResolvedValue({ enqueued: true, jobCount: 2 }),
    });
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig());
    const intent = makeIntent({
      targets: [
        {
          inboxUrl: "https://remote.example/users/bob/inbox",
          sharedInboxUrl: "https://remote.example/inbox/team-a",
          deliveryUrl: "https://remote.example/inbox/team-a",
          targetDomain: "remote.example",
        },
        {
          inboxUrl: "https://remote.example/users/carol/inbox",
          sharedInboxUrl: "https://remote.example/inbox/team-b",
          deliveryUrl: "https://remote.example/inbox/team-b",
          targetDomain: "remote.example",
        },
      ],
    });

    await worker.runIntent("msg-distinct-shared", intent);

    const jobs = queue.enqueueOutboundBatchForIntent.mock.calls[0]?.[1] as Array<{ targetInbox: string }>;
    expect(jobs.map((job) => job.targetInbox).sort()).toEqual([
      "https://remote.example/inbox/team-a",
      "https://remote.example/inbox/team-b",
    ]);
  });

  it("by default sends a one-recipient target that records no decision to that recipient's own inbox", async () => {
    const queue = makeQueue({
      enqueueOutboundBatchForIntent: vi.fn().mockResolvedValue({ enqueued: true, jobCount: 1 }),
    });
    const { sharedInboxMinRecipients: _pinned, ...defaults } = makeConfig();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), defaults);
    const intent = makeIntent({
      targets: [
        {
          inboxUrl: "https://inkwell.example/users/bob/inbox",
          sharedInboxUrl: "https://inkwell.example/inbox",
          targetDomain: "inkwell.example",
        } as unknown as OutboxIntent["targets"][number],
      ],
    });

    await worker.runIntent("msg-one-recipient", intent);

    const jobs = queue.enqueueOutboundBatchForIntent.mock.calls[0]?.[1] as Array<{ targetInbox: string }>;
    expect(jobs.map((job) => job.targetInbox)).toEqual(["https://inkwell.example/users/bob/inbox"]);
  });

  it("keeps the shared inbox the webhook chose for several recipients, though the snapshot keeps one of them", async () => {
    const queue = makeQueue({
      enqueueOutboundBatchForIntent: vi.fn().mockResolvedValue({ enqueued: true, jobCount: 1 }),
    });
    const { sharedInboxMinRecipients: _pinned, ...defaults } = makeConfig();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), defaults);
    const intent = makeIntent({
      targets: [
        {
          inboxUrl: "https://inkwell.example/users/bob/inbox",
          sharedInboxUrl: "https://inkwell.example/inbox",
          deliveryUrl: "https://inkwell.example/inbox",
          targetDomain: "inkwell.example",
        },
      ],
    });

    await worker.runIntent("msg-shared-group", intent);

    const jobs = queue.enqueueOutboundBatchForIntent.mock.calls[0]?.[1] as Array<{ targetInbox: string }>;
    expect(jobs.map((job) => job.targetInbox)).toEqual(["https://inkwell.example/inbox"]);
  });

  it("uses the personal inbox when sharedInboxUrl is absent and never invokes rediscovery", async () => {
    const queue = makeQueue();
    const sharedInboxCache = {
      enrichTargets: vi.fn().mockRejectedValue(new Error("must not run")),
    } as any;
    const worker = new TestOutboxIntentWorker(
      queue,
      makeRedpanda(),
      makeConfig({ sharedInboxCache }),
    );
    const intent = makeIntent({
      targets: [
        {
          inboxUrl: "https://remote.example/users/bob/inbox",
          deliveryUrl: "https://remote.example/users/bob/inbox",
          targetDomain: "remote.example",
        },
      ],
    });

    await worker.runIntent("msg-personal-fallback", intent);

    expect(sharedInboxCache.enrichTargets).not.toHaveBeenCalled();
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledWith(
      intent.intentId,
      expect.arrayContaining([
        expect.objectContaining({ targetInbox: "https://remote.example/users/bob/inbox" }),
      ]),
    );
    expect(queue.moveToDlq).not.toHaveBeenCalled();
  });

  it("publishes observation-only intents and completes with an atomic zero-job fan-out", async () => {
    const queue = makeQueue({
      enqueueOutboundBatchForIntent: vi.fn().mockResolvedValue({ enqueued: true, jobCount: 0 }),
    });
    const redpanda = makeRedpanda();
    const sharedInboxCache = {
      enrichTargets: vi.fn().mockRejectedValue(new Error("must not run")),
    } as any;
    const worker = new TestOutboxIntentWorker(
      queue,
      redpanda,
      makeConfig({ sharedInboxCache }),
    );
    const intent = makeIntent({
      intentId: "apdm-observation:01TESTEVENT",
      targets: [],
      bridgeHints: { observationOnly: true },
    });

    await worker.runIntent("msg-observation", intent);

    expect(redpanda.publishToStream1).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream1).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUri: intent.actorUri,
        outboxIntentId: intent.intentId,
      }),
    );
    expect(queue.markOutboxIntentEventLogPublished).toHaveBeenCalledWith(intent.intentId);
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledExactlyOnceWith(intent.intentId, []);
    expect(queue.markOutboxIntentCompleted).toHaveBeenCalledWith(intent.intentId);
    expect(queue.ack).toHaveBeenCalledWith("outbox_intent", "msg-observation");
    expect(sharedInboxCache.enrichTargets).not.toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
  });

  it("does not let a target-bearing intent opt into observation-only via bridge hints", async () => {
    const queue = makeQueue();
    const redpanda = makeRedpanda();
    const sharedInboxCache = {
      enrichTargets: vi.fn().mockRejectedValue(new Error("must not run")),
    } as any;
    const worker = new TestOutboxIntentWorker(
      queue,
      redpanda,
      makeConfig({ sharedInboxCache }),
    );
    const intent = makeIntent({ bridgeHints: { observationOnly: true } });

    await worker.runIntent("msg-target-bearing-reserved-hint", intent);

    expect(sharedInboxCache.enrichTargets).not.toHaveBeenCalled();
    expect(redpanda.publishToStream1).toHaveBeenCalledTimes(1);
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledTimes(1);
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledWith(
      intent.intentId,
      expect.arrayContaining([
        expect.objectContaining({
          targetInbox: "https://remote.example/inbox",
          targetDomain: "remote.example",
        }),
      ]),
    );
    expect(queue.moveToDlq).not.toHaveBeenCalled();
  });

  it("persists a transient retry in the durable scheduler without re-XADDing the ready Stream", async () => {
    const queue = makeQueue();
    const delayScheduler = makeDelayScheduler();
    const redpanda = makeRedpanda({
      publishToStream1: vi.fn().mockRejectedValue(new Error("broker unavailable")),
    });
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig({ delayScheduler }));
    const intent = makeIntent();

    const before = Date.now();
    await worker.runIntent("msg-002", intent);

    expect(delayScheduler.persistReplacementAndAck).toHaveBeenCalledTimes(1);
    const [sourceMessageId, retryIntent] = delayScheduler.persistReplacementAndAck.mock.calls[0] as [string, OutboxIntent];
    expect(sourceMessageId).toBe("msg-002");
    expect(retryIntent.intentId).toBe(intent.intentId);
    expect(retryIntent.attempt).toBe(1);
    expect(retryIntent.lastError).toContain("broker unavailable");
    expect(retryIntent.notBeforeMs).toBeGreaterThan(before);
    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
    expect(queue.ack).not.toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(queue.enqueueOutboundBatchForIntent).not.toHaveBeenCalled();
  });

  it("parks an already-future intent durably without creating a hot ready-Stream replacement", async () => {
    const queue = makeQueue();
    const delayScheduler = makeDelayScheduler();
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig({ delayScheduler }));
    const intent = makeIntent({ notBeforeMs: Date.now() + 60_000 });

    await worker.runIntent("msg-deferred", intent);

    expect(delayScheduler.persistReplacementAndAck).toHaveBeenCalledExactlyOnceWith("msg-deferred", intent);
    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
    expect(queue.ack).not.toHaveBeenCalled();
    expect(queue.enqueueOutboundBatchForIntent).not.toHaveBeenCalled();
  });

  it("persists stale intent recovery in the DLQ before acknowledging the source", async () => {
    const queue = makeQueue();
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig());
    const intent = makeIntent({
      createdAt: Date.now() - APDM_OUTBOX_INTENT_MAX_AGE_MS - 1_000,
    });

    await worker.runIntent("msg-stale", intent);

    expect(queue.moveToDlq).toHaveBeenCalledTimes(1);
    expect(queue.ack).toHaveBeenCalledWith("outbox_intent", "msg-stale");
    expectCalledBefore(queue.moveToDlq, queue.ack);
    expect(queue.enqueueOutboxIntent).not.toHaveBeenCalled();
    expect(queue.enqueueOutboundBatchForIntent).not.toHaveBeenCalled();
  });

  it("leaves the source pending if the DLQ write fails", async () => {
    const queue = makeQueue({
      moveToDlq: vi.fn().mockRejectedValue(new Error("dlq unavailable")),
    });
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig());
    const intent = makeIntent({
      createdAt: Date.now() - APDM_OUTBOX_INTENT_MAX_AGE_MS - 1_000,
    });

    await expect(worker.runIntent("msg-stale-failure", intent)).rejects.toThrow("dlq unavailable");

    expect(queue.moveToDlq).toHaveBeenCalledTimes(1);
    expect(queue.ack).not.toHaveBeenCalled();
  });

  it("acks duplicate completed intents without re-publishing or re-enqueueing", async () => {
    const completedAt = Date.now() - 10;
    const queue = makeQueue({
      getOutboxIntentState: vi.fn().mockResolvedValue({ completedAt }),
    });
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig());
    const intent = makeIntent({ createdAt: completedAt - 10 });

    await worker.runIntent("msg-003", intent);

    expect(queue.ack).toHaveBeenCalledWith("outbox_intent", "msg-003");
    expect(redpanda.publishToStream1).not.toHaveBeenCalled();
    expect(queue.enqueueOutboundBatchForIntent).not.toHaveBeenCalled();
    expect(queue.markOutboxIntentCompleted).not.toHaveBeenCalled();
  });

  it("still publishes public activities to Stream1 when search indexing is disabled", async () => {
    const queue = makeQueue();
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig());
    const intent = makeIntent({
      meta: {
        isPublicActivity: true,
        isPublicIndexable: false,
        visibility: "public",
      },
    });

    await worker.runIntent("msg-004", intent);

    expect(redpanda.publishToStream1).toHaveBeenCalledTimes(1);
    expect(queue.enqueueOutboundBatchForIntent).toHaveBeenCalledTimes(1);
  });
});
describe("OutboxIntentWorker relay publishing", () => {
  const relayTarget = {
    inboxUrl: "https://relay.test/inbox",
    deliveryUrl: "https://relay.test/inbox",
    targetDomain: "relay.test",
  };
  const provider = () => ({
    getAcceptedRelayTargets: vi.fn().mockResolvedValue([relayTarget]),
    isLocalRelayActor: (uri: string) => uri === "https://example.com/users/relay",
  });
  const inboxesOf = (queue: any) =>
    (queue.enqueueOutboundBatchForIntent.mock.calls[0][1] as Array<{ targetInbox: string }>).map((j) => j.targetInbox);

  it("adds accepted relay inboxes to a public local post", async () => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r1", makeIntent());
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox", "https://relay.test/inbox"]);
  });

  it("reaches relays even when the post has no remote followers", async () => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r2", makeIntent({ targets: [] }));
    expect(inboxesOf(queue)).toEqual(["https://relay.test/inbox"]);
  });

  it.each([
    ["unlisted", { isPublicActivity: true, isPublicIndexable: true, visibility: "unlisted" }],
    ["followers-only", { isPublicActivity: false, isPublicIndexable: false, visibility: "followers" }],
    ["public but not indexable", { isPublicActivity: true, isPublicIndexable: false, visibility: "public" }],
    ["public with no indexable consent", { isPublicActivity: true, visibility: "public" }],
    ["public from a discoverable: false author", {
      isPublicActivity: true,
      isPublicIndexable: true,
      visibility: "public",
      searchConsent: { actorDiscoverable: false },
    }],
  ] as const)("does not relay a %s post", async (_label, meta) => {
    const queue = makeQueue();
    const relayTargetProvider = provider();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider }));
    await worker.runIntent("msg-r3", makeIntent({ meta: meta as any }));
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox"]);
  });

  it("does not relay Follow/Like and never relays the relay actor's own Follow", async () => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r4", makeIntent({
      activity: JSON.stringify({ id: "https://example.com/a/2", type: "Like", actor: "https://example.com/users/alice", object: "https://remote.example/n/1" }),
    }));
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox"]);

    const queue2 = makeQueue();
    const worker2 = new TestOutboxIntentWorker(queue2, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker2.runIntent("msg-r5", makeIntent({ actorUri: "https://example.com/users/relay" }));
    expect(inboxesOf(queue2)).toEqual(["https://remote.example/inbox"]);
  });

  it("delivers to real recipients when the relay list cannot be read", async () => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: { getAcceptedRelayTargets: vi.fn().mockRejectedValue(new Error("redis down")) },
    }));
    await worker.runIntent("msg-r6", makeIntent());
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox"]);
  });

  it("relays a Delete of a public post so relays can retract it", async () => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r7", makeIntent({
      activity: JSON.stringify({ id: "https://example.com/a/3", type: "Delete", actor: "https://example.com/users/alice", object: "https://example.com/objects/1" }),
    }));
    expect(inboxesOf(queue)).toContain("https://relay.test/inbox");
  });

  it.each([
    ["a Delete", { type: "Delete", object: "https://example.com/objects/1" }],
    ["the Undo of a boost", { type: "Undo", object: { type: "Announce", id: "https://example.com/a/9", object: "https://remote.example/n/1" } }],
  ])("relays %s also when the author has turned discovery off since", async (_label, activity) => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r14", makeIntent({
      activity: JSON.stringify({ id: "https://example.com/a/10", actor: "https://example.com/users/alice", ...activity }),
      meta: { isPublicActivity: true, isPublicIndexable: false, visibility: "public", searchConsent: { actorDiscoverable: false } } as any,
    }));
    expect(inboxesOf(queue)).toContain("https://relay.test/inbox");
  });

  it("does not relay a private Delete", async () => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r15", makeIntent({
      activity: JSON.stringify({ id: "https://example.com/a/11", type: "Delete", actor: "https://example.com/users/alice", object: "https://example.com/objects/1" }),
      meta: { isPublicActivity: false, isPublicIndexable: false, visibility: "followers" } as any,
    }));
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox"]);
  });

  it("keeps a followers-only post inside a public Create off relays and the public stream, and delivers it", async () => {
    const queue = makeQueue();
    const redpanda = makeRedpanda();
    const worker = new TestOutboxIntentWorker(queue, redpanda, makeConfig({ relayTargetProvider: provider() }));
    await worker.runIntent("msg-r16", makeIntent({
      activity: JSON.stringify({
        id: "https://example.com/a/12", type: "Create", actor: "https://example.com/users/alice",
        to: ["https://www.w3.org/ns/activitystreams#Public"],
        object: { id: "https://example.com/objects/2", type: "Note", to: ["https://example.com/users/alice/followers"] },
      }),
    }));
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox"]);
    expect(redpanda.publishToStream1).not.toHaveBeenCalled();
  });

  const jobsOf = (queue: any) =>
    queue.enqueueOutboundBatchForIntent.mock.calls[0][1] as Array<{ targetInbox: string; activity: string }>;

  it("sends relays the LD-signed activity and real recipients the plain one", async () => {
    const queue = makeQueue();
    const relayActivitySigner = {
      signActivityLd: vi.fn(async (_actor: string, activity: Record<string, unknown>) => ({
        ...activity,
        signature: { type: "RsaSignature2017", creator: "https://example.com/users/alice#main-key", signatureValue: "sig" },
      })),
    };
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: provider(),
      relayActivitySigner,
    }));
    await worker.runIntent("msg-r8", makeIntent());
    const jobs = jobsOf(queue);
    const relayJob = jobs.find((j) => j.targetInbox === "https://relay.test/inbox")!;
    const directJob = jobs.find((j) => j.targetInbox === "https://remote.example/inbox")!;
    expect(JSON.parse(relayJob.activity).signature).toMatchObject({ type: "RsaSignature2017" });
    expect(JSON.parse(directJob.activity).signature).toBeUndefined();
    expect(relayActivitySigner.signActivityLd).toHaveBeenCalledTimes(1);
    expect(relayActivitySigner.signActivityLd.mock.calls[0]?.[0]).toBe("https://example.com/users/alice");
  });

  it.each([
    ["declines", vi.fn().mockResolvedValue(null)],
    ["fails", vi.fn().mockRejectedValue(new Error("backend down"))],
    ["returns another activity", vi.fn().mockResolvedValue({ id: "https://evil.example/a/1", signature: {} })],
  ])("still relays the activity unsigned when the signer %s", async (_label, signActivityLd) => {
    const queue = makeQueue();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: provider(),
      relayActivitySigner: { signActivityLd },
    }));
    await worker.runIntent("msg-r9", makeIntent());
    const relayJob = jobsOf(queue).find((j) => j.targetInbox === "https://relay.test/inbox")!;
    const sent = JSON.parse(relayJob.activity);
    expect(sent.signature).toBeUndefined();
    expect(sent.id).toBe(JSON.parse(makeIntent().activity).id);
  });

  it("still signs relay copies when a retried intent already carries the relay inbox", async () => {
    const queue = makeQueue();
    const signActivityLd = vi.fn(async (_a: string, activity: Record<string, unknown>) => ({ ...activity, signature: { type: "RsaSignature2017" } }));
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: provider(),
      relayActivitySigner: { signActivityLd },
    }));
    const base = makeIntent();
    // A delayed replacement persists the targets an earlier attempt added, relay inbox included.
    await worker.runIntent("msg-r11", makeIntent({
      targets: [...base.targets, { inboxUrl: "https://relay.test/inbox", deliveryUrl: "https://relay.test/inbox", targetDomain: "relay.test" }],
    }));
    const relayJob = jobsOf(queue).find((j) => j.targetInbox === "https://relay.test/inbox")!;
    expect(JSON.parse(relayJob.activity).signature).toMatchObject({ type: "RsaSignature2017" });
  });

  it("gives up on a slow signer after the deadline and still fans out", async () => {
    const queue = makeQueue();
    const signActivityLd = vi.fn(() => new Promise<Record<string, unknown> | null>(() => {}));
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: provider(),
      relayActivitySigner: { signActivityLd },
      relaySignatureDeadlineMs: 20,
    }));
    const started = Date.now();
    await worker.runIntent("msg-r12", makeIntent());
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(inboxesOf(queue)).toEqual(["https://remote.example/inbox", "https://relay.test/inbox"]);
    const relayJob = jobsOf(queue).find((j) => j.targetInbox === "https://relay.test/inbox")!;
    expect(JSON.parse(relayJob.activity).signature).toBeUndefined();
  });

  it("asks once for relays that get the same body", async () => {
    const queue = makeQueue();
    const signActivityLd = vi.fn(async (_a: string, activity: Record<string, unknown>) => ({ ...activity, signature: { type: "RsaSignature2017" } }));
    const twoRelays = {
      getAcceptedRelayTargets: vi.fn().mockResolvedValue([
        { inboxUrl: "https://relay.test/inbox", deliveryUrl: "https://relay.test/inbox", targetDomain: "relay.test" },
        { inboxUrl: "https://relay2.test/inbox", deliveryUrl: "https://relay2.test/inbox", targetDomain: "relay2.test" },
      ]),
    };
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: twoRelays,
      relayActivitySigner: { signActivityLd },
    }));
    await worker.runIntent("msg-r13", makeIntent());
    expect(signActivityLd).toHaveBeenCalledTimes(1);
    for (const inbox of ["https://relay.test/inbox", "https://relay2.test/inbox"]) {
      const job = jobsOf(queue).find((j) => j.targetInbox === inbox)!;
      expect(JSON.parse(job.activity).signature).toMatchObject({ type: "RsaSignature2017" });
    }
  });

  it("does not ask for a signature when nothing goes to a relay", async () => {
    const queue = makeQueue();
    const signActivityLd = vi.fn();
    const worker = new TestOutboxIntentWorker(queue, makeRedpanda(), makeConfig({
      relayTargetProvider: provider(),
      relayActivitySigner: { signActivityLd },
    }));
    await worker.runIntent("msg-r10", makeIntent({ meta: { isPublicActivity: false, isPublicIndexable: false, visibility: "followers" } as any }));
    expect(signActivityLd).not.toHaveBeenCalled();
  });
});

describe("OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS", () => {
  it("defaults to 2 and accepts whole numbers from 1", async () => {
    const { parseSharedInboxMinRecipients } = await import("../outbox-intent-worker.js");
    expect(parseSharedInboxMinRecipients(undefined)).toBe(2);
    expect(parseSharedInboxMinRecipients("1")).toBe(1);
    expect(parseSharedInboxMinRecipients("5")).toBe(5);
    expect(parseSharedInboxMinRecipients("0")).toBe(2);
    expect(parseSharedInboxMinRecipients("abc")).toBe(2);
  });
});

describe("OutboxIntentWorker lifecycle", () => {
  it("does not reopen intake when stop races scheduler startup", async () => {
    let finishStartup!: () => void;
    const gate = new Promise<void>(resolve => { finishStartup = resolve; });
    const scheduler = makeDelayScheduler({ start: vi.fn(() => gate) });
    const consumeOutboxIntents = vi.fn(async function* () {});
    const worker = new OutboxIntentWorker(makeQueue({ consumeOutboxIntents }), null, makeConfig({ delayScheduler: scheduler }));
    const running = worker.start();
    await Promise.resolve();
    expect(scheduler.start).toHaveBeenCalledTimes(1);
    const stopping = worker.stop();
    try {
      expect(worker.stop()).toBe(stopping);
      expect(scheduler.stop).not.toHaveBeenCalled();
      finishStartup();
      await Promise.all([running, stopping]);
      expect(consumeOutboxIntents).not.toHaveBeenCalled();
      expect(scheduler.stop).toHaveBeenCalledTimes(1);
      await worker.stop();
      expect(scheduler.stop).toHaveBeenCalledTimes(1);
    } finally {
      finishStartup();
      await Promise.allSettled([running, stopping]);
    }
  });

  it("cleans up partially started scheduler without swallowing startup failure", async () => {
    const scheduler = makeDelayScheduler({ start: vi.fn().mockRejectedValue(new Error("fixture connection failure")) });
    const consumeOutboxIntents = vi.fn(async function* () {});
    const worker = new OutboxIntentWorker(makeQueue({ consumeOutboxIntents }), null, makeConfig({ delayScheduler: scheduler }));
    await expect(worker.start()).rejects.toThrow("fixture connection failure");
    await worker.stop();
    expect(consumeOutboxIntents).not.toHaveBeenCalled();
    expect(scheduler.stop).toHaveBeenCalledTimes(1);
  });

  it("stop before start cannot launch the scheduler or consume a queue entry", async () => {
    const scheduler = makeDelayScheduler();
    const consumeOutboxIntents = vi.fn(async function* () {});
    const worker = new OutboxIntentWorker(makeQueue({ consumeOutboxIntents }), null, makeConfig({ delayScheduler: scheduler }));
    await worker.stop();
    await worker.start();
    expect(scheduler.start).not.toHaveBeenCalled();
    expect(scheduler.stop).not.toHaveBeenCalled();
    expect(consumeOutboxIntents).not.toHaveBeenCalled();
  });

  it("drains a real intent retry before scheduler teardown and leaves the prefetched entry pending", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    let prefetched!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const secondPulled = new Promise<void>(resolve => { prefetched = resolve; });
    const intent = makeIntent();
    let open = false;
    const scheduler = makeDelayScheduler({
      start: vi.fn(async () => { open = true; }),
      stop: vi.fn(async () => { open = false; }),
      persistReplacementAndAck: vi.fn(async () => {
        if (!open) throw new Error("fixture scheduler was closed");
      }),
    });
    const queue = makeQueue({
      consumeOutboxIntents: async function* () {
        yield { messageId: "first", intent };
        prefetched();
        yield { messageId: "second", intent: makeIntent({ intentId: "second" }) };
      },
      getOutboxIntentState: vi.fn(async () => {
        await gate;
        throw new Error("fixture broker unavailable");
      }),
    });
    const worker = new OutboxIntentWorker(queue, null, makeConfig({ delayScheduler: scheduler }));
    const running = worker.start();
    let stopping: Promise<void> | undefined;
    try {
      await secondPulled;
      stopping = worker.stop();
      await vi.advanceTimersByTimeAsync(100);
      expect(scheduler.stop).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(200);
      await Promise.all([running, stopping]);
      expect(queue.getOutboxIntentState).toHaveBeenCalledExactlyOnceWith(intent.intentId);
      expect(scheduler.persistReplacementAndAck).toHaveBeenCalledExactlyOnceWith(
        "first", expect.objectContaining({
          intentId: intent.intentId, attempt: 1, lastError: "fixture broker unavailable",
          notBeforeMs: expect.any(Number),
        }),
      );
      const [, retry] = scheduler.persistReplacementAndAck.mock.calls[0] as [string, OutboxIntent];
      expect(retry.notBeforeMs).toBeGreaterThan(intent.createdAt);
      expectCalledBefore(scheduler.persistReplacementAndAck, scheduler.stop);
      expect(scheduler.stop).toHaveBeenCalledTimes(1);
      expect(queue.ack).not.toHaveBeenCalled(); // only the durable retry transition owns ACK
      expect(queue.moveToDlq).not.toHaveBeenCalled();
      await worker.stop();
      expect(scheduler.stop).toHaveBeenCalledTimes(1);
    } finally {
      release();
      stopping ??= worker.stop();
      await vi.advanceTimersByTimeAsync(30_100);
      await Promise.allSettled([running, stopping]);
      vi.useRealTimers();
    }
  });
});
