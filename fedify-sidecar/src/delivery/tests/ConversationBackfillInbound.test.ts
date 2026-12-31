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

import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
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

function setup(opts: {
  confirm?: (url: string) => RemoteFetchResult;
  blockedDomains?: string[];
  memoryWebhookUrl?: string;
  backfill?: boolean;
  threadKey?: string;
  backfillResult?: { threadKey: string; incomplete?: boolean; truncated?: boolean; skippedCooldown?: boolean; cooldownRetrySeconds?: number; continuationPending?: boolean };
  unaddressedPacks?: { observe: (activity: any, actor: string) => Promise<void> };
  stories?: { receive: (activity: any, actor: string) => Promise<{ success: boolean; error?: string } | null> };
} = {}) {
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
      return opts.backfillResult ?? (opts.threadKey ? { threadKey: opts.threadKey } : null);
    }),
    isLocal: (url: string) => new URL(url).hostname === "local.example",
  } as any;
  const conversationRecheck = { register: vi.fn(), schedule: vi.fn(async () => true), scheduleSoon: vi.fn(async () => true) } as any;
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
    ...(opts.backfill === false ? {} : { conversationBackfillService }),
    conversationRecheck,
    originConfirmFetch,
    unaddressedPacks: opts.unaddressedPacks,
    stories: opts.stories,
    ...(opts.memoryWebhookUrl
      ? { apRemoteWebhookUrl: opts.memoryWebhookUrl, apRemoteWebhookSecret: "s".repeat(48) }
      : {}),
  } as any);
  return { worker, queue, redpanda, bridge, triggers, originConfirmFetch, conversationRecheck };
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
    expect(triggers[0]!.input).toMatchObject({ deliveredPost: post });
  });

  it("uses only the address of an announced post", async () => {
    const { worker, triggers } = setup();
    const booster = "https://booster.example/users/bob";
    await worker.run(envelope({ id: `${booster}/a/1`, type: "Announce", actor: booster, to: [PUBLIC], object: note({ content: "edited by booster" }) }));
    expect(triggers[0]!.input).toMatchObject({ postId: POST });
  });

  it("fetches the post a delivered post quotes, from its own server", async () => {
    const { worker, triggers } = setup();
    const quoted = "https://other.example/users/carol/statuses/9";
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note({ quote: quoted }) }));
    // Counted against the sender, not the quoted host, and never taking the last free pass.
    expect(triggers.map((t) => t.input)).toEqual([{ postId: quoted, rateSource: AUTHOR, lowPriority: true }]);
  });

  it("does not start a pass for a new first post, but looks at its thread again later", async () => {
    const { worker, triggers, conversationRecheck } = setup();
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note() }));
    expect(triggers).toHaveLength(0);
    // A followed account's first post: replies from people nobody here follows aren't delivered to us.
    expect(conversationRecheck.schedule).toHaveBeenCalledWith("ap", POST);
  });

  it("does not schedule a later look for a first post someone else claims to have written", async () => {
    const { worker, conversationRecheck } = setup();
    const other = "https://origin.example/users/mallory";
    await worker.run(envelope({ id: `${other}/a/2`, type: "Create", actor: other, to: [PUBLIC], object: note() }));
    expect(conversationRecheck.schedule).not.toHaveBeenCalled();
  });

  it("refreshes an opened thread from its origin, replies included, and refuses what isn't an https post", () => {
    const { worker, triggers } = setup();
    expect(worker.refreshConversation(`${POST}#replies`)).toBe("started");
    expect(triggers.map((t) => t.input)).toMatchObject([{ postId: POST, includeNewThreads: true }]);
    expect(worker.refreshConversation("http://origin.example/notes/1")).toBe("invalid");
    expect(worker.refreshConversation("https://user:pw@origin.example/notes/1")).toBe("invalid");
    expect(worker.refreshConversation("not a url")).toBe("invalid");
    expect(triggers).toHaveLength(1);
    expect(setup({ backfill: false }).worker.refreshConversation(POST)).toBe("unavailable");
  });

  it("tries a thread again soon when every pass was taken, and looks later at a reply in a conversation of ours", async () => {
    const reply = note({ inReplyTo: "https://parent.example/notes/0" });
    const create = envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: reply });
    const elsewhere = setup({ threadKey: "https://parent.example/notes/0" });
    await elsewhere.worker.run(create);
    expect(elsewhere.conversationRecheck.schedule).not.toHaveBeenCalled();
    elsewhere.triggers[0]!.input.onBusy!();
    elsewhere.worker.refreshConversation("https://other.example/1");
    elsewhere.triggers[1]!.input.onBusy!();
    expect(elsewhere.conversationRecheck.scheduleSoon.mock.calls).toEqual([["ap", POST], ["ap", "https://other.example/1"]]);
    const ours = setup({ threadKey: "https://local.example/ana/data/1" });
    await ours.worker.run(create);
    await vi.waitFor(() => expect(ours.conversationRecheck.schedule).toHaveBeenCalledWith("ap", POST));
  });

  it("defers transient and cooldown-skipped rechecks and only retries truncated chains with a retained cursor", async () => {
    for (const [flags, retry] of [
      [{ skippedCooldown: true, cooldownRetrySeconds: 900 }, true],
      [{ incomplete: true, truncated: false }, true],
      [{ incomplete: true, truncated: true }, false],
      [{ incomplete: false, truncated: true, continuationPending: true }, true],
      [{ incomplete: false, truncated: false }, false],
    ] as const) {
      const result = { threadKey: POST, ...flags };
      const fixture = setup({ backfillResult: result });
      const handler = fixture.conversationRecheck.register.mock.calls[0][1];
      expect(await handler(POST)).toEqual(("skippedCooldown" in flags || "continuationPending" in flags)
        ? { kind: "thread-cooldown", retryAfterSeconds: 900 }
        : retry ? null : result);
    }
    const fixture = setup({ backfillResult: { threadKey: POST, incomplete: true } });
    fixture.worker.refreshConversation(POST);
    await vi.waitFor(() => expect(fixture.conversationRecheck.scheduleSoon).toHaveBeenCalledWith("ap", POST));
  });

  it("schedules a retained public continuation by the verified root, not the input reply", async () => {
    const fixture=setup({backfillResult:{threadKey:POST,truncated:true,continuationPending:true}});
    fixture.worker.refreshConversation("https://other.example/reply");
    await vi.waitFor(()=>expect(fixture.conversationRecheck.scheduleSoon).toHaveBeenCalledWith("ap",POST,900));
    expect(fixture.conversationRecheck.scheduleSoon).not.toHaveBeenCalledWith("ap","https://other.example/reply",900);
  });

  it("takes a deleted post out of search when Memory knows whose it was", async () => {
    let answer: unknown;
    const received: any[] = [];
    const memory = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => { received.push([req.headers["x-origin-fetch"], JSON.parse(raw)]); res.end(JSON.stringify(answer)); });
    });
    await new Promise<void>((resolve) => memory.listen(0, "127.0.0.1", resolve));
    try {
      const { worker, redpanda } = setup({ memoryWebhookUrl: `http://127.0.0.1:${(memory.address() as AddressInfo).port}/ap/webhook/ingress` });
      for (answer of [{ received: true, errors: 0 }, { received: true, errors: 0, author: "https://elsewhere.example/users/x" }, { received: true, errors: 0, author: AUTHOR }]) await worker.passGone(POST);
      expect(received).toEqual(Array(3).fill(["gone", { type: "Delete", object: POST }]));
      expect(redpanda.publishTombstone).toHaveBeenCalledOnce();
      expect(redpanda.publishTombstone).toHaveBeenCalledWith(expect.objectContaining({ objectId: POST, actorUri: AUTHOR }));
    } finally {
      await new Promise<void>((resolve) => memory.close(() => resolve()));
    }
  });

  it("does not acknowledge a backfilled Create or withdrawal when Memory reports errors in HTTP 200", async () => {
    let answer: unknown = {received: true, errors: 1};
    const memory=createServer((req,res)=>{req.resume();req.on("end",()=>res.end(JSON.stringify(answer)));});
    await new Promise<void>(resolve=>memory.listen(0,"127.0.0.1",resolve));
    try {
      const {worker,triggers,redpanda}=setup({memoryWebhookUrl:`http://127.0.0.1:${(memory.address() as AddressInfo).port}/ap/webhook/ingress`});
      worker.refreshConversation(POST);
      const sink=triggers[0]!.sink;
      await expect(sink.publish(verified(note()),"context",POST)).rejects.toThrow("Memory backfill acknowledgment failed");
      await expect(worker.passGone(POST)).rejects.toThrow("Memory withdrawal acknowledgment failed");
      expect(redpanda.publishTombstone).not.toHaveBeenCalled();
      answer={received:true,errors:0,author:AUTHOR};
      redpanda.publishTombstone.mockRejectedValueOnce(new Error("broker unavailable"));
      await expect(worker.passGone(POST)).rejects.toThrow("Withdrawal tombstone publication failed");
      await expect(worker.passGone(POST)).resolves.toBeUndefined();
      expect(redpanda.publishTombstone).toHaveBeenCalledTimes(2);
      const [first,second]=redpanda.publishTombstone.mock.calls;
      expect(first![0].activityId).toBe(second![0].activityId);
    } finally {
      memory.closeAllConnections();
      await new Promise<void>(resolve=>memory.close(()=>resolve()));
    }
  });

  it("sends backfilled posts to Memory with the counts their origin states", async () => {
    const received: Array<{ headers: IncomingHttpHeaders; body: any }> = [];
    const memory = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        received.push({ headers: req.headers, body: JSON.parse(raw) });
        res.statusCode = 200;
        res.end(JSON.stringify({received:true,errors:0}));
      });
    });
    await new Promise<void>((resolve) => memory.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(memory.address() as AddressInfo).port}/ap/webhook/ingress`;
      const { worker, triggers } = setup({ memoryWebhookUrl: url });
      worker.refreshConversation(POST);
      const reply = note({ id: "https://other.example/notes/7", attributedTo: "https://other.example/users/carol", inReplyTo: POST });
      await triggers[0]!.sink.publish(verified(reply), "replies", null);

      expect(received).toHaveLength(1);
      expect(received[0]!.body).toMatchObject({ type: "Create", actor: "https://other.example/users/carol", object: reply });
      expect(received[0]!.headers["x-origin-fetch"]).toBe("conversation-backfill");
      expect(received[0]!.headers["x-source-relay"]).toBeUndefined();
      expect(JSON.parse(String(received[0]!.headers["x-origin-counts"]))).toMatchObject({ likeCount: 2 });
    } finally {
      await new Promise<void>((resolve) => memory.close(() => resolve()));
    }
  });

  it("passes the counts of a post on our own Pod to Memory only, and of public posts only", async () => {
    const received: Array<{ headers: IncomingHttpHeaders; body: any }> = [];
    let status = 200;
    const memory = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        received.push({ headers: req.headers, body: JSON.parse(raw) });
        res.statusCode = status;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => memory.listen(0, "127.0.0.1", resolve));
    try {
      const { worker, redpanda } = setup({ memoryWebhookUrl: `http://127.0.0.1:${(memory.address() as AddressInfo).port}/ap/webhook/ingress` });
      const counts = { likeCount: 3, repostCount: 1, replyCount: 0 };
      expect(await worker.passOwnPost(note(), counts, { onlyIfKnown: true })).toBe(true);
      expect(await worker.passOwnPost(note(), counts, { onlyIfKnown: false })).toBe(true);
      expect(received.map(({ headers }) => headers["x-counts-only"])).toEqual(["1", undefined]);
      // Counts go without the words of the post.
      expect(received[0]!.body).toEqual({ type: "Create", object: { id: POST, type: "Note", attributedTo: AUTHOR } });
      expect(received[1]!.body).toMatchObject({ type: "Create", actor: AUTHOR, object: { id: POST } });
      expect(JSON.parse(String(received[0]!.headers["x-origin-counts"]))).toMatchObject(counts);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();

      expect(await worker.passOwnPost(note({ to: [`${AUTHOR}/followers`], cc: [] }), counts, { onlyIfKnown: true })).toBe(false);
      expect(received).toHaveLength(2);
      // As a Pod keeps a bare note from another app: it says nothing of its audience, but its counts can be passed on.
      const bare = note({ to: undefined, cc: undefined });
      expect(await worker.passOwnPost(bare, counts, { onlyIfKnown: false })).toBe(false);
      expect(await worker.passOwnPost(bare, counts, { onlyIfKnown: true })).toBe(true);
      expect(await worker.passOwnPost({ ...bare, attributedTo: "https://elsewhere.example/users/x" }, counts, { onlyIfKnown: true })).toBe(false);
      expect(received).toHaveLength(3);
      status = 500;
      expect(await worker.passOwnPost(note(), counts, { onlyIfKnown: true })).toBe(false);
    } finally {
      await new Promise<void>((resolve) => memory.close(() => resolve()));
    }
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

describe("collections announced without an audience", () => {
  it("passes on what isn't public, and a failure there changes nothing", async () => {
    const observe = vi.fn(async () => { throw new Error("down"); });
    const { worker, queue } = setup({ unaddressedPacks: { observe } });
    const add = { id: `${AUTHOR}#add/1`, type: "Add", actor: AUTHOR, object: { id: "https://origin.example/c/1", type: "FeaturedCollection" } };
    await worker.run(envelope(add));
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ type: "Add" }), AUTHOR);
    expect(queue.ack).toHaveBeenCalled();
    await worker.run(envelope({ ...add, id: `${AUTHOR}#add/2`, to: [PUBLIC] }));
    expect(observe).toHaveBeenCalledTimes(1);
  });
});

describe("stories announced by other servers", () => {
  const add = { id: `${AUTHOR}#story/1`, type: "Add", actor: AUTHOR, object: { id: "https://origin.example/s/1", type: "Story" } };

  it("go to the Pod once instead of into inboxes, and anything else goes the usual way", async () => {
    const receive = vi.fn(async (activity: any) => (activity.object?.type === "Story" ? { success: true } : null));
    const { worker, queue, bridge } = setup({ stories: { receive } });
    await worker.run(envelope(add));
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ type: "Add" }), AUTHOR);
    expect(bridge.forwardInboundActivity).not.toHaveBeenCalled();
    expect(queue.ack).toHaveBeenCalledOnce();
    await worker.run(envelope({ id: `${POST}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note() }));
    expect(bridge.forwardInboundActivity).toHaveBeenCalledOnce();
  });

  it("are tried again when the Pod or the story's server doesn't answer", async () => {
    const { worker, queue, bridge } = setup({ stories: { receive: async () => ({ success: false, error: "down" }) } });
    await worker.run(envelope(add));
    expect(bridge.forwardInboundActivity).not.toHaveBeenCalled();
    expect(queue.enqueueInbound).toHaveBeenCalledOnce();
  });
});

