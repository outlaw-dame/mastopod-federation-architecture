/**
 * Conversation backfill and origin reconciliation through the inbound worker.
 * the Tier 3 search projector.
 *
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { describe, expect, it, vi } from "vitest";
import { InboundWorker } from "../inbound-worker.js";
import type { RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";
import type {
  ConversationBackfillSink,
  ConversationBackfillTrigger,
  VerifiedOriginPost,
} from "../../federation/conversation-backfill/ConversationBackfillService.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const AUTHOR = "https://origin.example/users/alice";
const POST = "https://origin.example/users/alice/statuses/1";

class TestWorker extends InboundWorker {
  protected override async verifySignature(_envelope: InboundEnvelope) {
    return { valid: false, error: "pre-trusted envelopes only" };
  }
  run(envelope: InboundEnvelope) {
    return this.processEnvelope("msg-1", envelope);
  }
}

function note(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: POST,
    type: "Note",
    attributedTo: AUTHOR,
    to: [PUBLIC],
    cc: [`${AUTHOR}/followers`],
    content: "<p>hello</p>",
    published: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function envelope(activity: Record<string, unknown>, opts: { trusted?: boolean; headers?: Record<string, string> } = {}): InboundEnvelope {
  return {
    envelopeId: `env-${Math.random().toString(36).slice(2)}`,
    method: "POST",
    path: "/inbox",
    headers: { host: "local.example", date: new Date().toUTCString(), ...(opts.headers ?? {}) },
    body: JSON.stringify(activity),
    remoteIp: "127.0.0.1",
    receivedAt: Date.now(),
    attempt: 0,
    notBeforeMs: 0,
    ...(opts.trusted === false
      ? {}
      : { verification: { source: "fedify-v2", actorUri: String(activity["actor"]), verifiedAt: Date.now() } }),
  } as InboundEnvelope;
}

function setup(opts: { confirm?: (url: string) => RemoteFetchResult; blockedDomains?: string[] } = {}) {
  const blocked = new Set(opts.blockedDomains ?? []);
  const queue = {
    ack: vi.fn(async () => undefined),
    moveToDlq: vi.fn(async () => undefined),
    enqueueInbound: vi.fn(async () => undefined),
    isDomainBlocked: vi.fn(async (domain: string) => blocked.has(domain)),
    getCachedActorDoc: vi.fn(async (url: string) => ({ id: url, type: "Person" })),
    cacheActorDoc: vi.fn(async () => undefined),
    getClaimIdleTimeMs: () => 60_000,
  } as any;
  const redpanda = {
    publishToStream1: vi.fn(async () => undefined),
    publishToStream2: vi.fn(async () => undefined),
    publishTombstone: vi.fn(async () => undefined),
  } as any;
  const bridge = { forwardInboundActivity: vi.fn(async () => ({ status: 202 })) };
  const triggers: Array<{ input: ConversationBackfillTrigger; sink: ConversationBackfillSink }> = [];
  const conversationBackfillService = {
    trigger: vi.fn(async (input: ConversationBackfillTrigger, sink: ConversationBackfillSink) => {
      triggers.push({ input, sink });
      return null;
    }),
  } as any;
  const originConfirmFetch = vi.fn(async ({ url }: { url: string }) =>
    opts.confirm ? opts.confirm(url) : ({ ok: false, status: 404, reason: "remote-status" } as RemoteFetchResult),
  );
  const worker = new TestWorker(queue, redpanda, {
    concurrency: 1,
    activityPodsUrl: "http://localhost:3000",
    activityPodsToken: "t",
    requestTimeoutMs: 5_000,
    userAgent: "test",
    fedifyRuntimeIntegrationEnabled: false,
    domain: "local.example",
    activityPodsBridge: bridge,
    seenActivityIds: new Set<string>(),
    conversationBackfillService,
    originConfirmFetch,
  } as any);
  return { worker, queue, redpanda, bridge, triggers, originConfirmFetch };
}

function verified(object: Record<string, unknown>): VerifiedOriginPost {
  return {
    objectId: String(object["id"]),
    object,
    authorUri: String(object["attributedTo"]),
    authorHost: new URL(String(object["attributedTo"])).hostname,
    visibility: "public",
    counts: { likeCount: 2 },
  };
}

describe("Inbound worker — conversation backfill", () => {
  it("starts a pass from a public post its author delivered", async () => {
    const { worker, triggers } = setup();
    const post = note({ inReplyTo: "https://parent.example/notes/0" });
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: post }));
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.input).toEqual({ deliveredPost: post });
  });

  it("uses only the address of an announced post", async () => {
    const { worker, triggers } = setup();
    const booster = "https://booster.example/users/bob";
    await worker.run(envelope({ id: `${booster}/a/1`, type: "Announce", actor: booster, to: [PUBLIC], object: note({ content: "edited by booster" }) }));
    expect(triggers[0]!.input).toEqual({ postId: POST });
  });

  it("fetches the post a delivered post quotes, from its own server", async () => {
    const { worker, triggers } = setup();
    const quoted = "https://other.example/users/carol/statuses/9";
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note({ quote: quoted }) }));
    // Counted against the sender, not the quoted host, and never taking the last free pass.
    expect(triggers.map((t) => t.input)).toEqual([{ postId: quoted, rateSource: AUTHOR, lowPriority: true }]);
  });

  it("does not start a pass for a new first post", async () => {
    const { worker, triggers } = setup();
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note() }));
    expect(triggers).toHaveLength(0);
  });

  it("does not start from a post someone else claims to have written", async () => {
    const { worker, triggers } = setup();
    const other = "https://origin.example/users/mallory";
    await worker.run(envelope({ id: `${other}/a/1`, type: "Create", actor: other, to: [PUBLIC], object: note({ inReplyTo: "https://p.example/1" }) }));
    expect(triggers).toHaveLength(0);
  });

  it("publishes backfilled posts to Stream2 as the author's Create, marked as read from the origin", async () => {
    const { worker, redpanda, triggers, bridge } = setup();
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note({ inReplyTo: "https://p.example/1" }) }));
    redpanda.publishToStream2.mockClear();
    bridge.forwardInboundActivity.mockClear();
    const reply = note({ id: "https://other.example/notes/7", attributedTo: "https://other.example/users/carol", inReplyTo: POST });

    const sink = triggers[0]!.sink;
    expect(await sink.screen(verified(reply))).toBeNull();
    await sink.publish(verified(reply), "context", "https://origin.example/contexts/1");

    expect(bridge.forwardInboundActivity).not.toHaveBeenCalled();
    const event = redpanda.publishToStream2.mock.calls[0]![0];
    expect(event.activity).toMatchObject({ type: "Create", actor: "https://other.example/users/carol", object: reply, to: [PUBLIC] });
    expect(String(event.activity.id)).toMatch(/^urn:fedify-sidecar:origin-fetch:/);
    expect(event.meta.originFetch).toMatchObject({
      objectId: "https://other.example/notes/7",
      authorUri: "https://other.example/users/carol",
      via: "conversation-backfill",
      route: "context",
      threadKey: "https://origin.example/contexts/1",
      counts: { likeCount: 2 },
    });
    expect(event.delivery.forwarding).toBe("skipped");
  });

  it("screens backfilled posts per author: a blocked server's post is refused", async () => {
    const { worker, triggers } = setup({ blockedDomains: ["blocked.example"] });
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note({ inReplyTo: "https://p.example/1" }) }));
    const sink = triggers[0]!.sink;
    const blockedPost = note({ id: "https://blocked.example/notes/1", attributedTo: "https://blocked.example/users/x" });
    expect(await sink.screen(verified(blockedPost))).toBe("domain-blocked");
    expect(await sink.screen(verified(note()))).toBeNull();
  });
});

describe("Inbound worker — origin reconciliation is confirmed by the origin", () => {
  const headers = { "x-origin-reconciliation": "true" };

  it("applies an Update as the origin now serves the post, not as the envelope says", async () => {
    const served = note({ content: "<p>edited at origin</p>", likes: { type: "Collection", totalItems: 5 } });
    const { worker, queue, redpanda, bridge, originConfirmFetch } = setup({
      confirm: (url) => ({ ok: true, status: 200, contentType: "application/activity+json", body: served, finalUrl: url, cached: false }),
    });
    const claimed = { type: "Update", id: "urn:origin-reconcile:1", actor: AUTHOR, object: note({ content: "<p>forged</p>" }) };

    await worker.run(envelope(claimed, { trusted: false, headers }));

    expect(originConfirmFetch).toHaveBeenCalledWith({ url: POST });
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(bridge.forwardInboundActivity).toHaveBeenCalled();
    const event = redpanda.publishToStream2.mock.calls[0]![0];
    expect(event.activity.type).toBe("Update");
    expect(event.activity.object.content).toBe("<p>edited at origin</p>");
    expect(event.meta.originFetch).toMatchObject({ via: "origin-reconciliation", counts: { likeCount: 5 } });
  });

  it("refuses an Update the origin does not confirm", async () => {
    const { worker, queue, redpanda } = setup({
      confirm: (url) => ({ ok: true, status: 200, contentType: "application/activity+json", body: note({ attributedTo: "https://elsewhere.example/u/z" }), finalUrl: url, cached: false }),
    });
    await worker.run(envelope({ type: "Update", id: "urn:x", actor: AUTHOR, object: note() }, { trusted: false, headers }));
    expect(queue.moveToDlq).toHaveBeenCalledWith("inbound", expect.anything(), expect.stringContaining("Origin reconciliation not confirmed"));
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("applies a Delete only when the origin no longer serves the post", async () => {
    const gone = setup({ confirm: () => ({ ok: false, status: 410, reason: "remote-status" }) });
    await gone.worker.run(envelope({ type: "Delete", id: "urn:d", actor: AUTHOR, object: POST }, { trusted: false, headers }));
    expect(gone.queue.moveToDlq).not.toHaveBeenCalled();
    expect(gone.redpanda.publishTombstone).toHaveBeenCalledWith(expect.objectContaining({ objectId: POST, actorUri: AUTHOR }));

    const alive = setup({
      confirm: (url) => ({ ok: true, status: 200, contentType: "application/activity+json", body: note(), finalUrl: url, cached: false }),
    });
    await alive.worker.run(envelope({ type: "Delete", id: "urn:d", actor: AUTHOR, object: POST }, { trusted: false, headers }));
    expect(alive.queue.moveToDlq).toHaveBeenCalled();
    expect(alive.redpanda.publishTombstone).not.toHaveBeenCalled();
  });

  it("does not take a 404 as a delete (the post may only be hidden from the instance actor)", async () => {
    const { worker, queue, redpanda } = setup({ confirm: () => ({ ok: false, status: 404, reason: "remote-status" }) });
    await worker.run(envelope({ type: "Delete", id: "urn:d", actor: AUTHOR, object: POST }, { trusted: false, headers }));
    expect(queue.moveToDlq).toHaveBeenCalledWith("inbound", expect.anything(), expect.stringContaining("origin-not-gone"));
    expect(redpanda.publishTombstone).not.toHaveBeenCalled();
  });

  it("retries later when the origin can't be read just now", async () => {
    const { worker, queue } = setup({ confirm: () => ({ ok: false, status: 429, reason: "rate-limited" }) });
    await worker.run(envelope({ type: "Update", id: "urn:x", actor: AUTHOR, object: note() }, { trusted: false, headers }));
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(queue.enqueueInbound).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, notBeforeMs: expect.any(Number) }));
  });

  it("refuses a Delete by an actor on another server", async () => {
    const { worker, queue } = setup({ confirm: () => ({ ok: false, status: 410, reason: "remote-status" }) });
    await worker.run(envelope({ type: "Delete", id: "urn:d", actor: "https://evil.example/u/e", object: POST }, { trusted: false, headers }));
    expect(queue.moveToDlq).toHaveBeenCalledWith("inbound", expect.anything(), expect.stringContaining("cross-origin-actor"));
  });
});
