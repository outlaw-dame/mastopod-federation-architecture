vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { describe, expect, it, vi } from "vitest";
import { InboundWorker, contentRemovalTombstone } from "../inbound-worker.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const ACTOR = "https://remote.example/users/bob";
const NOTE = `${ACTOR}/statuses/1`;
const ANNOUNCE = `${ACTOR}/statuses/2/activity`;

class TestWorker extends InboundWorker {
  async run(envelope: InboundEnvelope): Promise<void> {
    return this.processEnvelope("msg-1", envelope);
  }
}

function setup(config: Record<string, unknown> = {}) {
  const queue = {
    consumeInbound: async function* () {},
    enqueueInbound: vi.fn(async () => undefined),
    ack: vi.fn(async () => undefined),
    moveToDlq: vi.fn(async () => undefined),
    isDomainBlocked: vi.fn(async () => false),
    getCachedActorDoc: vi.fn(async (url: string) => ({ id: url, type: "Person" })),
    cacheActorDoc: vi.fn(async () => undefined),
    getClaimIdleTimeMs: () => 60_000,
  } as any;
  const redpanda = {
    publishToStream1: vi.fn(async () => undefined),
    publishToStream2: vi.fn(async () => undefined),
    publishTombstone: vi.fn(async () => undefined),
  } as any;
  const worker = new TestWorker(queue, redpanda, {
    concurrency: 1,
    activityPodsUrl: "http://localhost:3000",
    activityPodsToken: "t",
    requestTimeoutMs: 5_000,
    userAgent: "test",
    fedifyRuntimeIntegrationEnabled: false,
    domain: "local.example",
    sidecarActorPaths: new Set(["/users/relay"]),
    activityPodsBridge: { forwardInboundActivity: vi.fn(async () => ({ status: 202 })) },
    seenActivityIds: new Set<string>(),
    ...config,
  });
  return { worker, redpanda };
}

function envelope(activity: Record<string, unknown>, path = "/users/alice/inbox"): InboundEnvelope {
  return {
    envelopeId: `env-${Math.random().toString(36).slice(2)}`,
    method: "POST",
    path,
    headers: { host: "local.example", date: new Date().toUTCString() },
    body: JSON.stringify(activity),
    remoteIp: "127.0.0.1",
    receivedAt: Date.now(),
    attempt: 0,
    notBeforeMs: 0,
    verification: { source: "fedify-v2", actorUri: ACTOR, verifiedAt: Date.now() },
  } as InboundEnvelope;
}

describe("contentRemovalTombstone", () => {
  it("tombstones Deletes, and Undos of an inline Announce or Create", () => {
    expect(contentRemovalTombstone({ type: "Delete", object: NOTE })).toEqual({ objectId: NOTE });
    expect(contentRemovalTombstone({ type: "Delete", object: { type: "Tombstone", id: NOTE } })).toEqual({ objectId: NOTE });
    // The boost goes, never the boosted post.
    expect(contentRemovalTombstone({ type: "Undo", object: { type: "Announce", id: ANNOUNCE, object: NOTE } }))
      .toEqual({ objectId: ANNOUNCE });
    expect(contentRemovalTombstone({ type: "Undo", object: { type: "Create", id: `${NOTE}/activity`, object: { id: NOTE } } }))
      .toEqual({ objectId: NOTE });
  });

  it("never tombstones an Undo of Like, Follow or Block, or one naming its object by id only", () => {
    for (const type of ["Like", "Follow", "Block", "EmojiReact"]) {
      expect(contentRemovalTombstone({ type: "Undo", object: { type, id: `${ACTOR}/${type}/1`, object: NOTE } })).toBeNull();
    }
    expect(contentRemovalTombstone({ type: "Undo", object: ANNOUNCE })).toBeNull();
    expect(contentRemovalTombstone({ type: "Create", object: { id: NOTE } })).toBeNull();
    expect(contentRemovalTombstone(null)).toBeNull();
  });
});

describe("inbound tombstones", () => {
  it("does not tombstone a public Undo Like, but still streams it", async () => {
    const { worker, redpanda } = setup();
    await worker.run(envelope({
      id: `${ACTOR}#likes/1/undo`, type: "Undo", actor: ACTOR, to: [PUBLIC],
      object: { id: `${ACTOR}#likes/1`, type: "Like", actor: ACTOR, object: NOTE },
    }));
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    expect(redpanda.publishTombstone).not.toHaveBeenCalled();
  });

  it("tombstones a public Undo Announce with the Announce's id", async () => {
    const { worker, redpanda } = setup();
    await worker.run(envelope({
      id: `${ANNOUNCE}/undo`, type: "Undo", actor: ACTOR, to: [PUBLIC],
      object: { id: ANNOUNCE, type: "Announce", actor: ACTOR, object: "https://other.example/notes/9", to: [PUBLIC] },
    }));
    expect(redpanda.publishTombstone).toHaveBeenCalledTimes(1);
    expect(redpanda.publishTombstone.mock.calls[0]![0]).toMatchObject({ objectId: ANNOUNCE, actorUri: ACTOR });
  });

  it("tombstones a non-public Delete by ids alone, without putting it on Stream2", async () => {
    const { worker, redpanda } = setup();
    await worker.run(envelope({
      id: `${NOTE}#delete`, type: "Delete", actor: ACTOR, to: [`${ACTOR}/followers`],
      object: { id: NOTE, type: "Tombstone" },
    }));
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
    expect(redpanda.publishTombstone).toHaveBeenCalledTimes(1);
    const tombstone = redpanda.publishTombstone.mock.calls[0]![0];
    expect(Object.keys(tombstone).sort()).toEqual(["activityId", "actorUri", "deletedAt", "objectId"]);
    expect(tombstone).toMatchObject({ activityId: `${NOTE}#delete`, objectId: NOTE, actorUri: ACTOR });
  });

  it("tombstones a Delete delivered to a sidecar actor's inbox", async () => {
    const { worker, redpanda } = setup();
    await worker.run(envelope({
      id: `${NOTE}#delete`, type: "Delete", actor: ACTOR, to: [PUBLIC], object: NOTE,
    }, "/users/relay/inbox"));
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    expect(redpanda.publishTombstone).toHaveBeenCalledTimes(1);
    expect(redpanda.publishTombstone.mock.calls[0]![0]).toMatchObject({ objectId: NOTE, actorUri: ACTOR });
  });

  it("has the Pod provider drop the shared copy, on the word of the post's own server only", async () => {
    const deleteSharedPost = vi.fn(async () => { throw new Error("down"); });
    const { worker } = setup({ deleteSharedPost });
    const send = (object: string, type = "Delete") => worker.run(envelope({
      id: `${object}#${type}`, type, actor: ACTOR, to: [PUBLIC], object,
    }, "/users/relay/inbox"));
    await send(NOTE);
    await send("https://other.example/notes/9");
    await send(ACTOR);
    await send(NOTE, "Announce");
    expect(deleteSharedPost.mock.calls).toEqual([[ACTOR, NOTE]]);
  });
});

describe("onReceived", () => {
  const like = { id: `${ACTOR}#likes/1`, type: "Like", actor: ACTOR, object: "https://local.example/alice/data/1" };

  it("is told once of an activity that several inboxes get, also one that isn't public", async () => {
    const onReceived = vi.fn();
    const seen = new Set<string>();
    const claimIfNew = async (id: string) => !seen.has(id) && Boolean(seen.add(id));
    const { worker } = setup({ onReceived, inboundIdempotencyGuard: { claimIfNew, claimDeliveryIfNew: async () => true } });
    await worker.run(envelope(like));
    await worker.run(envelope(like, "/users/carol/inbox"));
    expect(onReceived).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(like), ACTOR);
  });

  it("isn't told what a relay passes on", async () => {
    const onReceived = vi.fn();
    const { worker } = setup({ onReceived, relayActorUris: new Set([ACTOR]) });
    await worker.run(envelope({ id: ANNOUNCE, type: "Announce", actor: ACTOR, to: [PUBLIC], object: "https://other.example/notes/9" }));
    expect(onReceived).not.toHaveBeenCalled();
  });
});
