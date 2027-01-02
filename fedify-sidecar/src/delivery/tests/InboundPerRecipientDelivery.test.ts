/**
 * Inbound delivery to several local pods.
 *
 * Local actors advertise no sharedInbox, so a remote server delivers the SAME
 * activity (same id) once to each local follower's own inbox
 * (/users/<name>/inbox). Every one of those deliveries must reach its pod.
 * A true duplicate (same activity to the same inbox again) must still be
 * dropped, and provider-wide work (Stream2 publication) must still happen once.
 *
 * These tests use the real InboundIdempotencyGuard and ProviderAnnounceGuard
 * over an in-memory Redis SET NX stand-in.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { describe, it, expect, vi } from "vitest";
import { InboundWorker } from "../inbound-worker.js";
import { InboundIdempotencyGuard } from "../InboundIdempotencyGuard.js";
import { ProviderAnnounceGuard } from "../ProviderAnnounceGuard.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";

const DOMAIN = "local.example";
const REMOTE_ACTOR = "https://remote.example/users/carol";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

class TestWorker extends InboundWorker {
  async runEnvelope(msgId: string, env: InboundEnvelope) {
    return this.processEnvelope(msgId, env);
  }
}

/** Minimal Redis stand-in: `SET key value EX ttl NX` and `GET`, which the guards use. */
function makeFakeRedis() {
  const values = new Map<string, string>();
  return {
    keys: values,
    set: vi.fn(async (key: string, value: string, ..._args: unknown[]) => {
      if (values.has(key)) return null;
      values.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => values.get(key) ?? null),
  };
}

function makeQueue() {
  return {
    ack: vi.fn().mockResolvedValue(undefined),
    moveToDlq: vi.fn().mockResolvedValue(undefined),
    enqueueInbound: vi.fn().mockResolvedValue(undefined),
    isDomainBlocked: vi.fn().mockResolvedValue(false),
    getCachedActorDoc: vi.fn().mockResolvedValue(null),
    cacheActorDoc: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function makeRedpanda() {
  return {
    publishToStream1: vi.fn().mockResolvedValue(undefined),
    publishToStream2: vi.fn().mockResolvedValue(undefined),
    publishTombstone: vi.fn().mockResolvedValue(undefined),
  } as any;
}

function makeEnvelope(activity: Record<string, unknown>, path: string, attempt = 0): InboundEnvelope {
  return {
    envelopeId: `env-${Math.random().toString(36).slice(2)}`,
    method: "POST",
    path,
    headers: { host: DOMAIN, date: new Date().toUTCString() },
    body: JSON.stringify(activity),
    remoteIp: "1.2.3.4",
    receivedAt: Date.now(),
    attempt,
    notBeforeMs: 0,
    verification: { source: "fedify-v2", actorUri: REMOTE_ACTOR, verifiedAt: Date.now() },
  };
}

function makeWorker() {
  const redis = makeFakeRedis();
  const queue = makeQueue();
  const redpanda = makeRedpanda();
  const bridge = { forwardInboundActivity: vi.fn().mockResolvedValue({ status: 200 }) };
  const worker = new TestWorker(queue, redpanda, {
    concurrency: 1,
    activityPodsUrl: `https://${DOMAIN}`,
    activityPodsToken: "token",
    requestTimeoutMs: 5_000,
    userAgent: "test",
    domain: DOMAIN,
    fedifyRuntimeIntegrationEnabled: false,
    activityPodsBridge: bridge,
    inboundIdempotencyGuard: new InboundIdempotencyGuard(redis as any),
    announceAggregator: new ProviderAnnounceGuard(redis as any),
  } as any);
  return { worker, queue, redpanda, bridge, redis };
}

const forwardedPaths = (bridge: { forwardInboundActivity: ReturnType<typeof vi.fn> }) =>
  bridge.forwardInboundActivity.mock.calls.map(call => (call[0] as { path: string }).path);

function followersPost(id: string) {
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id,
    type: "Create",
    actor: REMOTE_ACTOR,
    to: [`${REMOTE_ACTOR}/followers`],
    object: {
      id: `${id}/object`,
      type: "Note",
      attributedTo: REMOTE_ACTOR,
      to: [`${REMOTE_ACTOR}/followers`],
      content: "hello followers",
    },
  };
}

describe("InboundWorker: same activity delivered to several local inboxes", () => {
  it("forwards one copy to each local follower's inbox", async () => {
    const { worker, bridge } = makeWorker();
    const activity = followersPost("https://remote.example/activities/1");

    await worker.runEnvelope("m1", makeEnvelope(activity, "/users/alice/inbox"));
    await worker.runEnvelope("m2", makeEnvelope(activity, "/users/bob/inbox"));
    await worker.runEnvelope("m3", makeEnvelope(activity, "/users/dana/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox", "/users/bob/inbox", "/users/dana/inbox"]);
  });

  it("still drops a true duplicate: the same activity to the same inbox again", async () => {
    const { worker, bridge, queue } = makeWorker();
    const activity = followersPost("https://remote.example/activities/2");

    await worker.runEnvelope("m1", makeEnvelope(activity, "/users/alice/inbox"));
    await worker.runEnvelope("m2", makeEnvelope(activity, "/users/alice/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox"]);
    expect(queue.ack).toHaveBeenCalledTimes(2);
  });

  it("does not suppress the worker's own retry of a delivery it already claimed", async () => {
    const { worker, bridge } = makeWorker();
    const activity = followersPost("https://remote.example/activities/3");

    await worker.runEnvelope("m1", makeEnvelope(activity, "/users/alice/inbox", 0));
    // A requeued envelope (attempt > 0) comes only from this worker's own backoff path.
    await worker.runEnvelope("m2", makeEnvelope(activity, "/users/alice/inbox", 1));

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox", "/users/alice/inbox"]);
  });

  it("forwards a delivery the queue hands out again after a crash between the claim and the forward", async () => {
    const { worker, bridge } = makeWorker();
    const activity = followersPost("https://remote.example/activities/crash");
    const envelope = makeEnvelope(activity, "/users/alice/inbox", 0);
    bridge.forwardInboundActivity.mockRejectedValueOnce(new Error("worker died"));

    await worker.runEnvelope("m1", envelope).catch(() => undefined);
    // XAUTOCLAIM redelivers the same envelope, still at attempt 0.
    await worker.runEnvelope("m1", envelope);

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox", "/users/alice/inbox"]);
  });

  it("forwards a boost to each local follower's inbox", async () => {
    const { worker, bridge } = makeWorker();
    const announce = {
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://remote.example/activities/4",
      type: "Announce",
      actor: REMOTE_ACTOR,
      to: [`${REMOTE_ACTOR}/followers`],
      object: "https://elsewhere.example/notes/9",
    };

    await worker.runEnvelope("m1", makeEnvelope(announce, "/users/alice/inbox"));
    await worker.runEnvelope("m2", makeEnvelope(announce, "/users/bob/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox", "/users/bob/inbox"]);
  });

  it("publishes a public activity to Stream2 once, however many local inboxes receive it", async () => {
    const { worker, bridge, redpanda } = makeWorker();
    const post = followersPost("https://remote.example/activities/5");
    const audience = { to: [PUBLIC], cc: [`${REMOTE_ACTOR}/followers`] };
    const activity = { ...post, ...audience, object: { ...post.object, ...audience } };

    await worker.runEnvelope("m1", makeEnvelope(activity, "/users/alice/inbox"));
    await worker.runEnvelope("m2", makeEnvelope(activity, "/users/bob/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox", "/users/bob/inbox"]);
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
  });

  it("publishes one semantic boost once even when each inbox gets it under a different activity id", async () => {
    const { worker, bridge, redpanda } = makeWorker();
    const boost = (id: string) => ({
      "@context": "https://www.w3.org/ns/activitystreams",
      id,
      type: "Announce",
      actor: REMOTE_ACTOR,
      to: [PUBLIC],
      cc: [`${REMOTE_ACTOR}/followers`],
      object: "https://elsewhere.example/notes/10",
    });

    await worker.runEnvelope("m1", makeEnvelope(boost("https://remote.example/activities/6a"), "/users/alice/inbox"));
    await worker.runEnvelope("m2", makeEnvelope(boost("https://remote.example/activities/6b"), "/users/bob/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/users/alice/inbox", "/users/bob/inbox"]);
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
  });

  it("publishes a different boost of the same actor separately", async () => {
    const { worker, redpanda } = makeWorker();
    const boost = (id: string, object: string) => ({
      "@context": "https://www.w3.org/ns/activitystreams",
      id,
      type: "Announce",
      actor: REMOTE_ACTOR,
      to: [PUBLIC],
      object,
    });

    await worker.runEnvelope("m1", makeEnvelope(boost("https://remote.example/activities/7a", "https://elsewhere.example/notes/11"), "/users/alice/inbox"));
    await worker.runEnvelope("m2", makeEnvelope(boost("https://remote.example/activities/7b", "https://elsewhere.example/notes/12"), "/users/alice/inbox"));

    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(2);
  });
});
