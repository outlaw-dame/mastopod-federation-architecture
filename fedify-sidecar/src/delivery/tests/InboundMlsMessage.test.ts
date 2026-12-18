/**
 * Inbound MLS direct messages (SWICG "MLS in ActivityPub", the spec Bonfire
 * and Emissary follow).
 *
 * An MLS message is a Create whose object is a PrivateMessage, Welcome or
 * PublicMessage with mediaType message/mls, addressed only to its actors.
 * Each local recipient's Pod must get its own copy, and none of it may reach
 * the public stream.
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

class TestWorker extends InboundWorker {
  async runEnvelope(msgId: string, env: InboundEnvelope) {
    return this.processEnvelope(msgId, env);
  }
}

function makeFakeRedis() {
  const values = new Map<string, string>();
  return {
    set: vi.fn(async (key: string, value: string) => {
      if (values.has(key)) return null;
      values.set(key, value);
      return "OK";
    }),
    get: vi.fn(async (key: string) => values.get(key) ?? null),
  };
}

function makeWorker() {
  const redis = makeFakeRedis();
  const queue = {
    ack: vi.fn().mockResolvedValue(undefined),
    moveToDlq: vi.fn().mockResolvedValue(undefined),
    enqueueInbound: vi.fn().mockResolvedValue(undefined),
    isDomainBlocked: vi.fn().mockResolvedValue(false),
    getCachedActorDoc: vi.fn().mockResolvedValue(null),
    cacheActorDoc: vi.fn().mockResolvedValue(undefined),
  } as any;
  const redpanda = {
    publishToStream1: vi.fn().mockResolvedValue(undefined),
    publishToStream2: vi.fn().mockResolvedValue(undefined),
    publishTombstone: vi.fn().mockResolvedValue(undefined),
  } as any;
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
  return { worker, queue, redpanda, bridge };
}

function envelope(activity: Record<string, unknown>, path: string): InboundEnvelope {
  return {
    envelopeId: `env-${Math.random().toString(36).slice(2)}`,
    method: "POST",
    path,
    headers: { host: DOMAIN, date: new Date().toUTCString() },
    body: JSON.stringify(activity),
    remoteIp: "1.2.3.4",
    receivedAt: Date.now(),
    attempt: 0,
    notBeforeMs: 0,
    verification: { source: "fedify-v2", actorUri: REMOTE_ACTOR, verifiedAt: Date.now() },
  };
}

function mlsCreate(id: string, mlsType: string, to: string[]) {
  return {
    "@context": ["https://www.w3.org/ns/activitystreams", "https://purl.archive.org/socialweb/mls"],
    id,
    type: "Create",
    actor: REMOTE_ACTOR,
    to,
    object: {
      id: `${id}/object`,
      type: ["Object", mlsType],
      attributedTo: REMOTE_ACTOR,
      to,
      mediaType: "message/mls",
      encoding: "base64",
      content: "AAEAAgADAAQABQAGAAcACA==",
      conversation: "urn:mls:group:abc",
      topology: "FullMesh",
    },
  };
}

const ALICE = `https://${DOMAIN}/alice`;
const BOB = `https://${DOMAIN}/bob`;
const forwardedPaths = (bridge: { forwardInboundActivity: ReturnType<typeof vi.fn> }) =>
  bridge.forwardInboundActivity.mock.calls.map(call => (call[0] as { path: string }).path);

describe("InboundWorker: MLS direct messages", () => {
  it.each(["PrivateMessage", "Welcome", "PublicMessage"])("forwards a %s to the recipient's Pod", async (mlsType) => {
    const { worker, bridge, redpanda, queue } = makeWorker();
    await worker.runEnvelope("m1", envelope(mlsCreate(`https://remote.example/a/${mlsType}`, mlsType, [ALICE]), "/alice/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/alice/inbox"]);
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("forwards one copy to each local member of the group", async () => {
    const { worker, bridge, redpanda } = makeWorker();
    const activity = mlsCreate("https://remote.example/a/group", "PrivateMessage", [ALICE, BOB]);
    await worker.runEnvelope("m1", envelope(activity, "/alice/inbox"));
    await worker.runEnvelope("m2", envelope(activity, "/bob/inbox"));

    expect(forwardedPaths(bridge)).toEqual(["/alice/inbox", "/bob/inbox"]);
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });
});
