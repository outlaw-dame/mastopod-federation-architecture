/**
 * Relay Announce hydration through the inbound worker (Tier 2) and on into
 * the Tier 3 search projector.
 *
 * LitePub-style relays deliver Announce{object: "<URL>"} to /users/relay/inbox.
 * The worker must fetch, verify and policy-screen the object, publish the
 * hydrated Announce to Stream2, and never let a failed fetch block or DLQ
 * the inbound message.
 */

vi.mock("../../utils/logger.js", () => {
  const noop = () => undefined;
  const logger = { info: noop, warn: noop, error: noop, debug: noop };
  return { logger, default: logger };
});

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { InboundWorker, type InboundWorkerConfig } from "../inbound-worker.js";
import { RelayAnnounceHydrator, type RelayHydrationClaims } from "../RelayAnnounceHydrator.js";
import type { RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";
import type { InboundEnvelope } from "../../queue/sidecar-redis-queue.js";
import { metrics } from "../../metrics/index.js";
import { ApSearchProjector } from "../../search/projectors/ApSearchProjector.js";
import { PublicContentIndexWriter } from "../../search/writer/PublicContentIndexWriter.js";
import { InMemoryOpenSearchClient } from "../../search/writer/OpenSearchClient.js";
import { InMemorySearchDocAliasCache } from "../../search/writer/SearchDocAliasCache.js";
import { DefaultSearchDedupService } from "../../search/aliases/SearchDedupService.js";
import { SearchEventBus } from "../../search/service/SearchEventBus.js";
import type { SearchPublicUpsertV1 } from "../../search/events/SearchEvents.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const RELAY = "https://relay.example/actor";
const NOTE_URL = "https://origin.example/users/alice/statuses/1";
const AUTHOR = "https://origin.example/users/alice";

class TestWorker extends InboundWorker {
  protected override async verifySignature(_envelope: InboundEnvelope) {
    return { valid: false, error: "pre-trusted envelopes only" };
  }
  run(envelope: InboundEnvelope) {
    return this.processEnvelope("msg-1", envelope);
  }
}

function relayAnnounce(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://relay.example/activities/${Math.random().toString(36).slice(2)}`,
    type: "Announce",
    actor: RELAY,
    to: [`${RELAY}/followers`],
    object: NOTE_URL,
    ...overrides,
  };
}

function note(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: NOTE_URL,
    type: "Note",
    attributedTo: AUTHOR,
    to: [PUBLIC],
    cc: [`${AUTHOR}/followers`],
    content: "<p>hello via relay</p>",
    published: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function envelope(activity: Record<string, unknown>, path = "/users/relay/inbox"): InboundEnvelope {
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
    verification: { source: "fedify-v2", actorUri: String(activity["actor"]), verifiedAt: Date.now() },
  } as InboundEnvelope;
}

class MemoryClaims implements RelayHydrationClaims {
  private readonly held = new Set<string>();
  async claim(id: string) {
    if (this.held.has(id)) return false;
    this.held.add(id);
    return true;
  }
  async release(id: string) {
    this.held.delete(id);
  }
}

function setup(opts: {
  fetch?: (request: { url: string }) => Promise<RemoteFetchResult>;
  blockedDomains?: string[];
  hydrator?: InboundWorkerConfig["relayAnnounceHydrator"] | null;
  relayActorUris?: string[];
  dynamicRelayActorUris?: Set<string>;
  conversationBackfillService?: InboundWorkerConfig["conversationBackfillService"];
  conversationRecheck?: InboundWorkerConfig["conversationRecheck"];
  spamEvaluator?: InboundWorkerConfig["spamEvaluator"];
  authorIndexable?: boolean;
  authorSummary?: string;
  memoryWebhookUrl?: string;
} = {}) {
  const blocked = new Set(opts.blockedDomains ?? []);
  const queue = {
    ack: vi.fn(async () => undefined),
    moveToDlq: vi.fn(async () => undefined),
    enqueueInbound: vi.fn(async () => undefined),
    isDomainBlocked: vi.fn(async (domain: string) => blocked.has(domain)),
    // A cached actor document keeps the worker off the network.
    getCachedActorDoc: vi.fn(async (url: string) => ({ id: url, type: "Person", ...(url === AUTHOR ? { indexable: opts.authorIndexable ?? true, summary: opts.authorSummary ?? "" } : {}) })),
    cacheActorDoc: vi.fn(async () => undefined),
    getClaimIdleTimeMs: () => 60_000,
  } as any;
  const redpanda = {
    publishToStream1: vi.fn(async () => undefined),
    publishToStream2: vi.fn(async () => undefined),
    publishTombstone: vi.fn(async () => undefined),
  } as any;
  const bridge = { forwardInboundActivity: vi.fn(async () => ({ status: 202 })) };
  const fetch = vi.fn(opts.fetch ?? (async (): Promise<RemoteFetchResult> => ({
    ok: true, status: 200, contentType: "application/activity+json", body: note(), finalUrl: NOTE_URL, cached: false,
  })));
  const hydrator = opts.hydrator === null
    ? undefined
    : opts.hydrator ?? new RelayAnnounceHydrator({ fetch, claims: new MemoryClaims() });

  const worker = new TestWorker(queue, redpanda, {
    concurrency: 1,
    activityPodsUrl: "http://localhost:3000",
    activityPodsToken: "t",
    requestTimeoutMs: 5_000,
    userAgent: "test",
    fedifyRuntimeIntegrationEnabled: false,
    sidecarActorPaths: new Set(["/users/relay"]),
    domain: "local.example",
    activityPodsBridge: bridge,
    seenActivityIds: new Set<string>(),
    ...(hydrator ? { relayAnnounceHydrator: hydrator } : {}),
    // The relay inbox only hydrates Announces from relays we subscribed to.
    relayActorUris: new Set(opts.relayActorUris ?? [RELAY, "https://relay-two.example/actor"]),
    ...(opts.dynamicRelayActorUris ? { dynamicRelayActorUris: opts.dynamicRelayActorUris } : {}),
    ...(opts.conversationBackfillService ? { conversationBackfillService: opts.conversationBackfillService } : {}),
    ...(opts.conversationRecheck ? { conversationRecheck: opts.conversationRecheck } : {}),
    ...(opts.spamEvaluator ? { spamEvaluator: opts.spamEvaluator } : {}),
    ...(opts.memoryWebhookUrl
      ? { apRemoteWebhookUrl: opts.memoryWebhookUrl, apRemoteWebhookSecret: "s".repeat(48) }
      : {}),
  });
  return { worker, queue, redpanda, bridge, fetch };
}

async function hydrationCount(outcome: string, reason: string): Promise<number> {
  const snapshot = await metrics.apRelayHydration.get();
  return snapshot.values.find((v) => v.labels.outcome === outcome && v.labels.reason === reason)?.value ?? 0;
}

describe("Inbound worker — relay Announce hydration", () => {
  it("publishes the hydrated Announce (object inline, relay provenance) to Stream2 for a relay inbox delivery", async () => {
    const { worker, queue, redpanda, bridge, fetch } = setup();
    const before = await hydrationCount("hydrated", "ok");
    const announce = relayAnnounce();

    await worker.run(envelope(announce));

    expect(fetch).toHaveBeenCalledWith({ url: NOTE_URL });
    expect(queue.ack).toHaveBeenCalledWith("inbound", "msg-1");
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(bridge.forwardInboundActivity).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    const event = redpanda.publishToStream2.mock.calls[0]![0];
    expect(event.activity).toMatchObject({ id: announce["id"], type: "Announce", actor: RELAY, object: note() });
    expect(event.actorUri).toBe(RELAY);
    expect(event.meta.relayHydration).toMatchObject({ relayActorUri: RELAY, objectId: NOTE_URL, authorUri: AUTHOR });
    expect(event.meta.visibility).toBe("public");
    expect(event.delivery.forwarding).toBe("bypassed");
    expect(await hydrationCount("hydrated", "ok")).toBe(before + 1);
  });

  it("makes the relayed post searchable end to end (Stream2 event → Tier 3 projector → index)", async () => {
    const { worker, redpanda } = setup();
    await worker.run(envelope(relayAnnounce()));
    // What actually crosses Redpanda is JSON with origin "remote".
    const wire = JSON.parse(JSON.stringify({ ...redpanda.publishToStream2.mock.calls[0]![0], origin: "remote" }));

    const osClient = new InMemoryOpenSearchClient();
    const aliasCache = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
    const bus = new SearchEventBus();
    bus.on("search.public.upsert.v1", async (p) => writer.onUpsert(p as SearchPublicUpsertV1));
    const projector = new ApSearchProjector(
      {
        resolveByCanonicalId: async (id: string) => ({ canonicalId: id }),
        resolveByApUri: async (uri: string) => ({ apUri: uri }),
        resolveByAtDid: async (did: string) => ({ atDid: did }),
      },
      bus,
    );

    await projector.onApFirehoseEvent(wire);

    const docs = osClient.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.ap?.objectUri).toBe(NOTE_URL);
    expect(docs[0]!.author.apUri).toBe(AUTHOR);
    expect(docs[0]!.text).toBe("hello via relay");
  });

  it("excludes opted-out authors from search without preventing ordinary federation ingestion", async () => {
    for (const options of [{ authorIndexable: false }, { authorSummary: "<p>#NoSearch</p>" }]) {
      const { worker, redpanda } = setup(options);
      await worker.run(envelope(relayAnnounce()));
      expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
      const wire = JSON.parse(JSON.stringify({ ...redpanda.publishToStream2.mock.calls[0]![0], origin: "remote" }));
      expect(wire.meta.searchConsent.isPublic).toBe(false);
      const osClient = new InMemoryOpenSearchClient();
      const aliases = new InMemorySearchDocAliasCache();
      const writer = new PublicContentIndexWriter(osClient, aliases, new DefaultSearchDedupService(aliases));
      const bus = new SearchEventBus();
      bus.on("search.public.upsert.v1", async (p) => writer.onUpsert(p as SearchPublicUpsertV1));
      const projector = new ApSearchProjector({
        resolveByCanonicalId: async (id: string) => ({ canonicalId: id }),
        resolveByApUri: async (uri: string) => ({ apUri: uri }),
        resolveByAtDid: async (did: string) => ({ atDid: did }),
      }, bus);
      await projector.onApFirehoseEvent(wire);
      expect(osClient.getAll()).toHaveLength(0);
    }
  });

  it("drops the object when its author's domain is blocked (and still acks)", async () => {
    const { worker, queue, redpanda } = setup({ blockedDomains: ["origin.example"] });
    const before = await hydrationCount("rejected", "policy");

    await worker.run(envelope(relayAnnounce()));

    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
    expect(queue.ack).toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    // Refused by its address alone: the blocked server isn't even asked for it.
    expect(await hydrationCount("rejected", "policy")).toBe(before);
  });

  it("drops the object when the spam evaluator rejects its author", async () => {
    const evaluateAp = vi.fn(async (input: { actorUri: string }) =>
      input.actorUri === AUTHOR ? { moduleId: "cfp", traceId: "t", appliedAction: "reject" as const } : null,
    );
    const { worker, redpanda } = setup({ spamEvaluator: { evaluateAp } as any });

    await worker.run(envelope(relayAnnounce()));

    expect(evaluateAp).toHaveBeenCalledWith(expect.objectContaining({ actorUri: AUTHOR, activityId: NOTE_URL }));
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("acks without DLQ when the origin is slow, publishes nothing unread, and tries again later", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { worker, queue, redpanda, fetch } = setup({
        fetch: async (): Promise<RemoteFetchResult> => {
          calls += 1;
          if (calls === 1) return { ok: false, status: 504, reason: "timeout" };
          return { ok: true, status: 200, contentType: "application/activity+json", body: note(), finalUrl: NOTE_URL, cached: false };
        },
      });
      const before = await hydrationCount("rejected", "fetch-failed");
      const scheduled = await hydrationCount("retry-scheduled", "attempt-1");

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));

      expect(queue.ack).toHaveBeenCalled();
      expect(queue.moveToDlq).not.toHaveBeenCalled();
      expect(queue.enqueueInbound).not.toHaveBeenCalled();
      // The raw Announce carries no content: it is never passed on in place of the post.
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();
      expect(await hydrationCount("rejected", "fetch-failed")).toBe(before + 1);
      expect(await hydrationCount("retry-scheduled", "attempt-1")).toBe(scheduled + 1);

      await vi.advanceTimersByTimeAsync(60_000);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
      const event = redpanda.publishToStream2.mock.calls[0]![0];
      expect(event.activity.object).toMatchObject({ id: NOTE_URL, content: "<p>hello via relay</p>" });
      expect(event.meta?.relayHydration).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a waiting relay post when its relay is dropped before the later try", async () => {
    vi.useFakeTimers();
    try {
      const followedNow = new Set<string>([RELAY]);
      let calls = 0;
      const { worker, redpanda, fetch } = setup({
        relayActorUris: [],
        dynamicRelayActorUris: followedNow,
        fetch: async (): Promise<RemoteFetchResult> => {
          calls += 1;
          if (calls === 1) return { ok: false, status: 504, reason: "timeout" };
          return { ok: true, status: 200, contentType: "application/activity+json", body: note(), finalUrl: NOTE_URL, cached: false };
        },
      });
      const dropped = await hydrationCount("dropped", "relay-unsubscribed");

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
      followedNow.delete(RELAY);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();
      expect(await hydrationCount("dropped", "relay-unsubscribed")).toBe(dropped + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a relay post after the last try rather than passing on the unread Announce", async () => {
    vi.useFakeTimers();
    try {
      const { worker, redpanda, fetch } = setup({
        fetch: async (): Promise<RemoteFetchResult> => ({ ok: false, status: 503, reason: "remote-status" }),
      });
      const dropped = await hydrationCount("dropped", "retries-exhausted");

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();
      expect(await hydrationCount("dropped", "retries-exhausted")).toBe(dropped + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a retry already running when it stops, and schedules no new one", async () => {
    vi.useFakeTimers();
    try {
      let release: (() => void) | null = null;
      let calls = 0;
      const { worker, redpanda, fetch } = setup({
        fetch: async (): Promise<RemoteFetchResult> => {
          calls += 1;
          if (calls === 1) return { ok: false, status: 504, reason: "timeout" };
          // The retry's read is still in flight when the worker stops, and then fails again.
          await new Promise<void>((resolve) => { release = resolve; });
          return { ok: false, status: 504, reason: "timeout" };
        },
      });

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetch).toHaveBeenCalledTimes(2);

      let stopped = false;
      const stopping = worker.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(500);
      expect(stopped).toBe(false);

      release!();
      await vi.advanceTimersByTimeAsync(500);
      await stopping;
      expect(stopped).toBe(true);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes nothing and tries nothing again when the post's server is blocked", async () => {
    vi.useFakeTimers();
    try {
      const { worker, redpanda, fetch } = setup({
        fetch: async (): Promise<RemoteFetchResult> => ({ ok: false, status: 403, reason: "domain-blocked" }),
      });

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the hydrated post to Memory, and counts a refusal (a wrong address or secret) as refused", async () => {
    let status = 200;
    const bodies: unknown[] = [];
    const memory = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.statusCode = status;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => memory.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(memory.address() as AddressInfo).port}/ap/webhook/ingress`;
    const count = async (outcome: string) =>
      (await metrics.memoryApWebhookDeliveries.get()).values.find((v) => v.labels.outcome === outcome)?.value ?? 0;
    try {
      const delivered = await count("delivered");
      const refused = await count("refused");
      const { worker } = setup({ memoryWebhookUrl: url });

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
      expect(bodies).toHaveLength(1);
      expect((bodies[0] as any).object).toMatchObject({ id: NOTE_URL, content: "<p>hello via relay</p>" });
      expect(await count("delivered")).toBe(delivered + 1);

      status = 404;
      const second = setup({ memoryWebhookUrl: url });
      await second.worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
      expect(await count("refused")).toBe(refused + 1);
    } finally {
      await new Promise<void>((resolve) => memory.close(() => resolve()));
    }
  });

  it("publishes nothing when a copy's origin does not vouch for it", async () => {
    const { worker, redpanda } = setup({
      fetch: async (): Promise<RemoteFetchResult> => ({ ok: false, status: 502, reason: "origin-mismatch" }),
    });

    await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));

    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("publishes nothing when a public relay Announce points at a post that fails the author checks", async () => {
    const { worker, queue, redpanda } = setup({ blockedDomains: ["origin.example"] });

    await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));

    expect(queue.ack).toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("publishes a post once when a second relay announces it publicly", async () => {
    const { worker, redpanda } = setup();

    await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
    await worker.run(envelope(relayAnnounce({ to: [PUBLIC], id: "https://relay-two.example/activities/2", actor: "https://relay-two.example/actor" })));

    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2.mock.calls[0]![0].meta.relayHydration).toBeDefined();
  });

  it("hydrates a relay followed at run time (a hashtag relay), and stops once it is dropped", async () => {
    const followedNow = new Set<string>();
    const { worker, fetch, redpanda } = setup({ relayActorUris: ["https://other-relay.example/actor"], dynamicRelayActorUris: followedNow });

    await worker.run(envelope(relayAnnounce()));
    expect(fetch).not.toHaveBeenCalled();

    followedNow.add(RELAY);
    await worker.run(envelope(relayAnnounce()));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2).toHaveBeenCalled();
  });

  it("schedules a later look at a hashtag relay's first post, and backfills a relayed reply", async () => {
    const trigger = vi.fn(async () => null);
    const schedule = vi.fn(async () => true);
    const { worker } = setup({
      relayActorUris: [],
      dynamicRelayActorUris: new Set([RELAY]),
      conversationBackfillService: { trigger } as any,
      conversationRecheck: { schedule, register: vi.fn() } as any,
    });
    await worker.run(envelope(relayAnnounce()));
    expect(schedule).toHaveBeenCalledWith("ap", NOTE_URL);
    expect(trigger).not.toHaveBeenCalled();

    const reply = vi.fn(async (): Promise<RemoteFetchResult> => ({
      ok: true, status: 200, contentType: "application/activity+json", body: note({ inReplyTo: "https://origin.example/notes/0" }), finalUrl: NOTE_URL, cached: false,
    }));
    const second = setup({
      fetch: reply,
      relayActorUris: [RELAY],
      conversationBackfillService: { trigger } as any,
    });
    await second.worker.run(envelope(relayAnnounce()));
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it("does not fetch for an Announce at the relay inbox from a server we did not subscribe to", async () => {
    const { worker, queue, fetch, redpanda } = setup({ relayActorUris: ["https://other-relay.example/actor"] });

    await worker.run(envelope(relayAnnounce()));

    expect(queue.ack).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("acks without DLQ even when the hydrator itself throws", async () => {
    const { worker, queue, redpanda } = setup({
      hydrator: { hydrate: vi.fn(async () => { throw new Error("boom"); }) },
    });

    await worker.run(envelope(relayAnnounce()));

    expect(queue.ack).toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("fetches once when several relays announce the same post", async () => {
    const { worker, fetch, redpanda } = setup();

    await worker.run(envelope(relayAnnounce()));
    await worker.run(envelope(relayAnnounce({ id: "https://relay-two.example/activities/2", actor: "https://relay-two.example/actor" })));

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
  });

  it("passes a Mastodon-style relayed Create (inline Note) through unchanged, without fetching", async () => {
    const { worker, fetch, redpanda } = setup();
    const create = {
      id: `${NOTE_URL}/activity`,
      type: "Create",
      actor: AUTHOR,
      to: [PUBLIC],
      object: note(),
    };

    await worker.run(envelope(create));

    expect(fetch).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2.mock.calls[0]![0].activity).toEqual(create);
  });

  it("takes a Create a subscribed relay passed on under its own signature by fetching it from its origin", async () => {
    const { worker, fetch, redpanda, queue } = setup({ relayActorUris: [RELAY] });
    const create = { id: `${NOTE_URL}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note({ content: "<p>forged by the relay</p>" }) };
    const forwarded = envelope(create, "/users/relay/inbox");
    forwarded.verification = { source: "fedify-v2", actorUri: RELAY, verifiedAt: Date.now() } as any;

    await worker.run(forwarded);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(queue.ack).toHaveBeenCalledTimes(1);
    const event = redpanda.publishToStream2.mock.calls[0]![0];
    expect(event.meta.relayHydration).toMatchObject({ relayActorUri: RELAY, objectId: NOTE_URL, authorUri: AUTHOR });
    // The origin's copy is published, never the relay's.
    expect(JSON.stringify(event.activity)).toContain("hello via relay");
    expect(JSON.stringify(event.activity)).not.toContain("forged by the relay");
  });

  it("drops other activities a relay passes on without the author's signature, without dead-lettering", async () => {
    const { worker, fetch, redpanda, queue } = setup({ relayActorUris: [RELAY] });
    const del = { id: `${NOTE_URL}#delete`, type: "Delete", actor: AUTHOR, to: [PUBLIC], object: NOTE_URL };
    const forwarded = envelope(del, "/users/relay/inbox");
    forwarded.verification = { source: "fedify-v2", actorUri: RELAY, verifiedAt: Date.now() } as any;

    await worker.run(forwarded);

    expect(fetch).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
    expect(redpanda.publishTombstone).not.toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(queue.ack).toHaveBeenCalledTimes(1);
  });

  it("still dead-letters an actor mismatch from a server that is not a subscribed relay", async () => {
    const { worker, queue, redpanda } = setup({ relayActorUris: [RELAY] });
    const create = { id: `${NOTE_URL}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note() };
    const forwarded = envelope(create, "/inbox");
    forwarded.verification = { source: "fedify-v2", actorUri: "https://other.example/actor", verifiedAt: Date.now() } as any;

    await worker.run(forwarded);

    expect(queue.moveToDlq).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("hydrates a subscribed relay's Announce delivered to the shared inbox too", async () => {
    const { worker, fetch, redpanda, bridge } = setup({ relayActorUris: [RELAY] });

    await worker.run(envelope(relayAnnounce(), "/inbox"));

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bridge.forwardInboundActivity).toHaveBeenCalledTimes(1);
    // ActivityPods gets the relay's original; Stream2 gets the hydrated form.
    expect((bridge.forwardInboundActivity.mock.calls[0] as unknown[])[1]).toMatchObject({ object: NOTE_URL });
    expect(redpanda.publishToStream2.mock.calls[0]![0].meta.relayHydration).toBeDefined();
  });

  it("tries a relay post again later when it reached the shared inbox and its origin was slow", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { worker, redpanda, bridge } = setup({
        relayActorUris: [RELAY],
        fetch: async (): Promise<RemoteFetchResult> => {
          calls += 1;
          if (calls === 1) return { ok: false, status: 504, reason: "timeout" };
          return { ok: true, status: 200, contentType: "application/activity+json", body: note(), finalUrl: NOTE_URL, cached: false };
        },
      });

      await worker.run(envelope(relayAnnounce({ to: [PUBLIC] }), "/inbox"));
      // The Pods get the delivery now; public streams get nothing unread.
      expect(bridge.forwardInboundActivity).toHaveBeenCalledTimes(1);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
      expect(redpanda.publishToStream2.mock.calls[0]![0].meta.relayHydration).toBeDefined();
      expect(bridge.forwardInboundActivity).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries a Create a relay passed on again later when its origin was busy", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { worker, redpanda } = setup({
        relayActorUris: [RELAY],
        fetch: async (): Promise<RemoteFetchResult> => {
          calls += 1;
          if (calls === 1) return { ok: false, status: 502, reason: "remote-status" };
          return { ok: true, status: 200, contentType: "application/activity+json", body: note(), finalUrl: NOTE_URL, cached: false };
        },
      });
      const create = { id: `${NOTE_URL}/activity`, type: "Create", actor: AUTHOR, to: [PUBLIC], object: note({ content: "<p>forged</p>" }) };
      const forwarded = envelope(create, "/users/relay/inbox");
      forwarded.verification = { source: "fedify-v2", actorUri: RELAY, verifiedAt: Date.now() } as any;

      await worker.run(forwarded);
      expect(redpanda.publishToStream2).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
      const event = redpanda.publishToStream2.mock.calls[0]![0];
      expect(JSON.stringify(event.activity)).toContain("hello via relay");
      expect(JSON.stringify(event.activity)).not.toContain("forged");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not fetch for an ordinary remote user's boost at a user inbox", async () => {
    const { worker, fetch, redpanda } = setup({ relayActorUris: [RELAY] });

    await worker.run(envelope(relayAnnounce({ id: "https://social.example/users/bob/statuses/1/activity", actor: "https://social.example/users/bob", to: [PUBLIC] }), "/users/alice/inbox"));

    expect(fetch).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2.mock.calls[0]![0].activity.object).toBe(NOTE_URL);
  });

  it("keeps the previous behaviour when hydration is switched off", async () => {
    const { worker, redpanda } = setup({ hydrator: null });

    await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));

    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2.mock.calls[0]![0].activity.object).toBe(NOTE_URL);
  });
});

describe("Inbound worker — public posts and search consent", () => {
  const post = (type: string, audience: unknown, object: Record<string, unknown> = {}) => ({
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `https://origin.example/activities/${Math.random().toString(36).slice(2)}`,
    type, actor: AUTHOR, to: audience, object: note({ to: audience, cc: [], ...object }),
  });
  const profile = (worker: TestWorker, ...outcomes: unknown[]) => {
    const read = vi.fn(async () => outcomes.length > 1 ? outcomes.shift() : outcomes[0]);
    (worker as any).keyDocumentLoader.fetchDetailed = read;
    return read;
  };
  const down = { ok: false, temporary: true, reason: "unavailable" };
  const indexable = { ok: true, document: { id: AUTHOR, type: "Person", indexable: true } };

  it.each([[PUBLIC], ["Public"], ["as:Public"], [[{ id: PUBLIC }]]])("treats a post addressed to %j as public and searchable", async (audience) => {
    const { worker, redpanda } = setup();
    await worker.run(envelope(post("Create", audience), "/inbox"));
    expect(redpanda.publishToStream2.mock.calls[0]![0].meta).toMatchObject({ visibility: "public", isPublicIndexable: true });
  });

  it("reads the author's profile again after a brief failure", async () => {
    const { worker, redpanda } = setup();
    const read = profile(worker, down, indexable);
    await worker.run(envelope(post("Create", [PUBLIC]), "/inbox"));
    expect(read).toHaveBeenCalledTimes(2);
    expect(redpanda.publishToStream2.mock.calls[0]![0].meta.isPublicIndexable).toBe(true);
  });

  it("records consent as unknown when the profile stays unavailable, but not when it is gone", async () => {
    const first = setup();
    profile(first.worker, down);
    await first.worker.run(envelope(post("Create", [PUBLIC]), "/inbox"));
    expect(first.redpanda.publishToStream2.mock.calls[0]![0].meta).toMatchObject({
      isPublicIndexable: false, searchConsent: { unresolved: true, explicitlySet: false },
    });
    const second = setup();
    const read = profile(second.worker, { ok: false, temporary: false, reason: "http-410" });
    await second.worker.run(envelope(post("Create", [PUBLIC]), "/inbox"));
    expect(read).toHaveBeenCalledTimes(1);
    expect(second.redpanda.publishToStream2.mock.calls[0]![0].meta.searchConsent.unresolved).toBeUndefined();
  });

  it("keeps a followers-only post inside an activity addressed to everyone out of the public stream, and still gives it to the Pods", async () => {
    const { worker, redpanda, bridge } = setup();
    const note = post("Create", [`${AUTHOR}/followers`]) as any;
    await worker.run(envelope({ ...note, to: [PUBLIC] }, "/inbox"));
    expect(bridge.forwardInboundActivity).toHaveBeenCalledTimes(1);
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
  });

  it("withdraws a post its author made private without publishing its text", async () => {
    const { worker, redpanda } = setup();
    await worker.run(envelope(post("Update", [`${AUTHOR}/followers`]), "/inbox"));
    expect(redpanda.publishToStream2).not.toHaveBeenCalled();
    expect(redpanda.publishTombstone).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ objectId: NOTE_URL, actorUri: AUTHOR, reason: "made_private" }),
    );
  });
});
