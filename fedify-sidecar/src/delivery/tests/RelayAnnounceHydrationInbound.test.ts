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

vi.mock("../memory-projection.js", async importOriginal => ({
  ...await importOriginal<typeof import("../memory-projection.js")>(),
  postMemoryProjection: vi.fn(async () => undefined),
}));
import { memoryProjection, postMemoryProjection } from "../memory-projection.js";
import { describe, expect, it, vi } from "vitest";
import { InboundWorker, type InboundWorkerConfig } from "../inbound-worker.js";
import { RelayAnnounceHydrator, type RelayHydrationClaims } from "../RelayAnnounceHydrator.js";
import type { RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";
import { stripUnverifiedSyntheticVerification, type InboundEnvelope } from "../../queue/sidecar-redis-queue.js";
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
  spamEvaluator?: InboundWorkerConfig["spamEvaluator"];
  authorIndexable?: boolean;
  authorSummary?: string;
  memory?: boolean;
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
    ...(opts.memory ? { apRemoteWebhookUrl: "https://memory.example/ap/webhook/ingress",
      apRemoteWebhookSecret: "fixture", originConfirmFetch: fetch } : {}),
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
    ...(opts.spamEvaluator ? { spamEvaluator: opts.spamEvaluator } : {}),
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
    expect(await hydrationCount("rejected", "policy")).toBe(before + 1);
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

  it("acks without DLQ when the fetch fails; a public raw Announce still reaches Stream2 unhydrated", async () => {
    const { worker, queue, redpanda } = setup({
      fetch: async () => ({ ok: false, status: 504, reason: "timeout" }),
    });
    const before = await hydrationCount("rejected", "fetch-failed");

    await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));

    expect(queue.ack).toHaveBeenCalled();
    expect(queue.moveToDlq).not.toHaveBeenCalled();
    expect(queue.enqueueInbound).not.toHaveBeenCalled();
    expect(redpanda.publishToStream2).toHaveBeenCalledTimes(1);
    const event = redpanda.publishToStream2.mock.calls[0]![0];
    expect(event.activity.object).toBe(NOTE_URL);
    expect(event.meta?.relayHydration).toBeUndefined();
    expect(await hydrationCount("rejected", "fetch-failed")).toBe(before + 1);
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

describe("Memory projection ownership", () => {
  it("delivers a screened subject once without manufacturing a boost by the relay", async () => {
    const send = vi.mocked(postMemoryProjection).mockClear();
    const { worker, fetch } = setup({ memory: true });
    await worker.run(envelope(relayAnnounce()));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[2]).toMatchObject({
      schema: "memory.ap.v1", kind: "Create", actor: AUTHOR, subject: NOTE_URL,
      post: { id: NOTE_URL, attributedTo: AUTHOR, content: "<p>hello via relay</p>" },
    });
  });

  it("does not hand failed relay fetches off to Memory for a second attempt", async () => {
    const send = vi.mocked(postMemoryProjection).mockClear();
    const { worker } = setup({ memory: true, fetch: async () => { throw new Error("offline"); } });
    await worker.run(envelope(relayAnnounce({ to: [PUBLIC] })));
    expect(send).not.toHaveBeenCalled();
  });

  it("only sends confirmed lifecycle changes and projects no private body", () => {
    const activity = { type: "Update", object: note(), actor: AUTHOR };
    expect(memoryProjection(activity, AUTHOR, "author")).toBeNull();
    expect(memoryProjection(activity, AUTHOR, "confirmed")?.kind).toBe("Update");
    expect(memoryProjection({ ...activity, object: note({ to: [AUTHOR], cc: [] }) }, AUTHOR, "confirmed")).toBeNull();
    const deletion = { type: "Delete", object: NOTE_URL, actor: AUTHOR };
    expect(memoryProjection(deletion, AUTHOR, "author")).toBeNull();
    expect(memoryProjection(deletion, AUTHOR, "confirmed")).toEqual({
      schema: "memory.ap.v1", kind: "Delete", actor: AUTHOR, subject: NOTE_URL,
    });
  });
});

it("projects the confirmed shared-inbox revision after the queue removes synthetic verification", async () => {
  const send = vi.mocked(postMemoryProjection).mockClear();
  const attachment = [{ type: "Image", url: "https://origin.example/media/image.webp" }];
  const { worker, fetch } = setup({ memory: true, fetch: async () => ({
    ok: true, status: 200, contentType: "application/activity+json",
    body: note({ content: "current", updated: "2026-12-02T00:00:00Z", attachment, sensitive: true }),
    finalUrl: NOTE_URL, cached: false,
  }) });
  const input = envelope({ type: "Update", id: "urn:origin-reconcile:test", actor: AUTHOR,
    object: note({ content: "outdated" }) }, "/inbox");
  input.headers["x-origin-reconciliation"] = "true";
  const queued = stripUnverifiedSyntheticVerification(input);
  expect(queued.verification).toBeUndefined();
  await worker.run(queued);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[2]).toMatchObject({ kind: "Update", actor: AUTHOR, subject: NOTE_URL,
    post: { content: "current", attachment, sensitive: true } });
});

it("redacts an origin withdrawal before notifying Memory", async () => {
  const send = vi.mocked(postMemoryProjection).mockClear();
  const { worker } = setup({ memory: true, fetch: async () => ({
    ok: true, status: 200, contentType: "application/activity+json",
    body: note({ to: [AUTHOR], cc: [], content: "never forward", updated: "2026-12-02T00:00:00Z" }),
    finalUrl: NOTE_URL, cached: false,
  }) });
  const input = envelope({ type: "Update", actor: AUTHOR, object: NOTE_URL }, "/inbox");
  input.headers["x-origin-reconciliation"] = "true";
  await worker.run(stripUnverifiedSyntheticVerification(input));
  expect(send.mock.calls[0]?.[2]).toEqual({ schema: "memory.ap.v1", kind: "Withdraw", actor: AUTHOR,
    subject: NOTE_URL, updated: "2026-12-02T00:00:00Z", published: "2026-12-01T00:00:00Z" });
});
