/**
 * RelayAnnounceHydrator — unit tests.
 *
 * LitePub-style relays deliver Announce{object: "<URL>"}. The hydrator fetches
 * the object from its origin and returns a hydrated Announce only when the
 * object is authentic (same-origin id and author), public, and accepted by the
 * caller's policy screen. One fetch per object id, however many relays
 * announce it.
 */

import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  RedisRelayHydrationClaims,
  RelayAnnounceHydrator,
  type RelayHydrationClaims,
} from "../RelayAnnounceHydrator.js";
import { RemoteFetchService, type RemoteFetchResult } from "../../remote-fetch/RemoteFetchService.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const RELAY = "https://relay.example/actor";
const NOTE_URL = "https://origin.example/users/alice/statuses/1";
const AUTHOR = "https://origin.example/users/alice";

function relayAnnounce(object: unknown = NOTE_URL): Record<string, unknown> {
  return {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: "https://relay.example/activities/abc",
    type: "Announce",
    actor: RELAY,
    to: ["https://relay.example/actor/followers"],
    object,
  };
}

function note(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: NOTE_URL,
    type: "Note",
    attributedTo: AUTHOR,
    to: [PUBLIC],
    cc: [`${AUTHOR}/followers`],
    content: "<p>hello from a relay</p>",
    published: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

function ok(body: unknown): RemoteFetchResult {
  return { ok: true, status: 200, contentType: "application/activity+json", body, finalUrl: NOTE_URL, cached: false };
}

class MemoryClaims implements RelayHydrationClaims {
  readonly held = new Set<string>();
  claim = vi.fn(async (id: string) => {
    if (this.held.has(id)) return false;
    this.held.add(id);
    return true;
  });
  release = vi.fn(async (id: string) => {
    this.held.delete(id);
  });
}

describe("RelayAnnounceHydrator", () => {
  it("hydrates a relay Announce{object: URL} with the verified origin object", async () => {
    const fetch = vi.fn(async () => ok(note()));
    const hydrator = new RelayAnnounceHydrator({ fetch, claims: new MemoryClaims() });

    const outcome = await hydrator.hydrate(relayAnnounce());

    expect(fetch).toHaveBeenCalledWith({ url: NOTE_URL });
    expect(outcome.status).toBe("hydrated");
    if (outcome.status !== "hydrated") return;
    // Still the relay's Announce (never a forged Create by the author)…
    expect(outcome.activity).toMatchObject({ id: "https://relay.example/activities/abc", type: "Announce", actor: RELAY });
    // …with the object inlined.
    expect(outcome.activity["object"]).toEqual(note());
    expect(outcome.authorUri).toBe(AUTHOR);
    expect(outcome.objectId).toBe(NOTE_URL);
  });

  it("accepts Article and Page objects and an embedded attributedTo actor", async () => {
    for (const type of ["Article", "Page"]) {
      const hydrator = new RelayAnnounceHydrator({
        fetch: async () => ok(note({ type, attributedTo: [{ id: AUTHOR, type: "Person" }] })),
      });
      const outcome = await hydrator.hydrate(relayAnnounce());
      expect(outcome.status).toBe("hydrated");
    }
  });

  it("accepts a PeerTube video, by the account and its channel, and a Funkwhale track", async () => {
    const channel = "https://origin.example/video-channels/films";
    for (const post of [
      note({ type: "Video", attributedTo: [{ type: "Person", id: AUTHOR }, { type: "Group", id: channel }] }),
      note({ type: "Audio" }),
    ]) {
      const outcome = await new RelayAnnounceHydrator({ fetch: async () => ok(post) }).hydrate(relayAnnounce());
      expect(outcome).toMatchObject({ status: "hydrated", authorUri: AUTHOR });
    }
  });

  it("reads a copy announced by another server from the post's own origin", async () => {
    // Bonfire announces its cached copy (fedizen.net/pub/objects/…) and serves it under the origin's id.
    const COPY = "https://copy.example/pub/objects/01ABC";
    // Not yet verified at the origin (finalUrl is still the copy), so the origin is read once more.
    const fetch = vi.fn(async ({ url }: { url: string }) => (url === COPY ? { ...ok(note()), finalUrl: COPY } : ok(note())));
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });
    const outcome = await hydrator.hydrate(relayAnnounce(COPY));
    expect(fetch.mock.calls.map(([request]) => request.url)).toEqual([COPY, NOTE_URL]);
    expect(outcome.status).toBe("hydrated");
    if (outcome.status !== "hydrated") return;
    expect(outcome.objectId).toBe(NOTE_URL);
    expect(outcome.authorUri).toBe(AUTHOR);
    expect(claims.held.has(NOTE_URL)).toBe(true);
  });

  it("reuses the origin copy the fetcher already verified, with no second read", async () => {
    const COPY = "https://copy.example/pub/objects/01ABC";
    // RemoteFetchService followed the id home: finalUrl is on the origin.
    const fetch = vi.fn(async () => ok(note()));
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });
    const outcome = await hydrator.hydrate(relayAnnounce(COPY));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ status: "hydrated", objectId: NOTE_URL });
    expect(claims.held.has(NOTE_URL)).toBe(true);
  });

  it("reads a bonfire.cafe copy of a Hubzilla post from libera.site, its origin", async () => {
    // Seen on staging Dec 21: the #fediverse tag relay announced bonfire.cafe's copy of a libera.site post.
    const COPY = "https://bonfire.cafe/pub/objects/01MABR4JH0FQY7Z5HS1XXPXQD5";
    const ORIGIN = "https://libera.site/item/45545f75-2c0a-424a-b11d-47f02bae7942";
    const CHANNEL = "https://libera.site/channel/friendica";
    const post = note({ id: ORIGIN, attributedTo: CHANNEL, cc: [`${CHANNEL}/followers`] });
    // RemoteFetchService followed the copy's id home, so finalUrl is on libera.site.
    const fetch = vi.fn(async () => ({ ...ok(post), finalUrl: ORIGIN }));
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });
    const outcome = await hydrator.hydrate(relayAnnounce(COPY));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ status: "hydrated", objectId: ORIGIN, authorUri: CHANNEL });
    expect(claims.held.has(ORIGIN)).toBe(true);
  });

  it("refuses an origin that serves the post under yet another id", async () => {
    const COPY = "https://copy.example/pub/objects/01ABC";
    const fetch = vi.fn(async ({ url }: { url: string }) =>
      url === COPY ? { ...ok(note()), finalUrl: COPY } : ok(note({ id: "https://origin.example/users/alice/statuses/9" })));
    const hydrator = new RelayAnnounceHydrator({ fetch });
    expect(await hydrator.hydrate(relayAnnounce(COPY))).toEqual({ status: "rejected", reason: "id-mismatch" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("skips the origin read when that post was already hydrated from another relay", async () => {
    const COPY = "https://copy.example/pub/objects/01ABC";
    const fetch = vi.fn(async () => ok(note()));
    const claims = new MemoryClaims();
    claims.held.add(NOTE_URL);
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });
    expect(await hydrator.hydrate(relayAnnounce(COPY))).toEqual({ status: "skipped", reason: "duplicate" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives the origin claim back when the origin read fails", async () => {
    const COPY = "https://copy.example/pub/objects/01ABC";
    const fetch = vi.fn(async ({ url }: { url: string }) =>
      url === COPY ? { ...ok(note()), finalUrl: COPY } : ({ ok: false, reason: "timeout" } as RemoteFetchResult));
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });
    const outcome = await hydrator.hydrate(relayAnnounce(COPY));
    expect(outcome).toMatchObject({ status: "rejected", reason: "fetch-failed" });
    expect(claims.held.has(NOTE_URL)).toBe(false);
    // The copy's own claim goes back too, so a later relay copy retries.
    expect(claims.held.has(COPY)).toBe(false);
  });

  it("gives both claims back when screening the origin's post throws", async () => {
    const COPY = "https://copy.example/pub/objects/01ABC";
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({ fetch: vi.fn(async () => ok(note())), claims });
    await expect(hydrator.hydrate(relayAnnounce(COPY), async () => { throw new Error("queue down"); })).rejects.toThrow("queue down");
    expect(claims.held.has(COPY)).toBe(false);
    expect(claims.held.has(NOTE_URL)).toBe(false);
  });

  it("keeps both claims when the origin refuses for good", async () => {
    const COPY = "https://copy.example/pub/objects/01ABC";
    const fetch = vi.fn(async ({ url }: { url: string }) =>
      url === COPY ? { ...ok(note()), finalUrl: COPY } : ({ ok: false, reason: "remote-status", status: 410 } as RemoteFetchResult));
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });
    expect(await hydrator.hydrate(relayAnnounce(COPY))).toMatchObject({ status: "rejected", reason: "fetch-failed" });
    expect(claims.held.has(COPY)).toBe(true);
    expect(claims.held.has(NOTE_URL)).toBe(true);
  });

  it("rejects an object whose id is not the announced URL", async () => {
    const hydrator = new RelayAnnounceHydrator({
      fetch: async () => ok(note({ id: "https://origin.example/users/alice/statuses/2" })),
    });
    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "id-mismatch" });
  });

  it("rejects an object attributed to an account on another origin", async () => {
    const hydrator = new RelayAnnounceHydrator({
      fetch: async () => ok(note({ attributedTo: "https://elsewhere.example/users/mallory" })),
    });
    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "cross-origin-author" });
  });

  it("rejects an object with no attributedTo", async () => {
    const hydrator = new RelayAnnounceHydrator({ fetch: async () => ok(note({ attributedTo: undefined })) });
    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "missing-author" });
  });

  it("rejects objects that are not addressed to as:Public (followers-only, unlisted)", async () => {
    const followersOnly = new RelayAnnounceHydrator({
      fetch: async () => ok(note({ to: [`${AUTHOR}/followers`], cc: [] })),
    });
    expect(await followersOnly.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "not-public" });

    const unlisted = new RelayAnnounceHydrator({
      fetch: async () => ok(note({ to: [`${AUTHOR}/followers`], cc: [PUBLIC] })),
    });
    expect(await unlisted.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "not-public" });
  });

  it("rejects unsupported object types and non-object bodies", async () => {
    const image = new RelayAnnounceHydrator({ fetch: async () => ok(note({ type: "Person" })) });
    expect(await image.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "unsupported-type" });
    const graph = new RelayAnnounceHydrator({ fetch: async () => ok([note()]) });
    expect(await graph.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "not-object" });
  });

  it("rejects when the policy screen refuses the object's author", async () => {
    const screen = vi.fn(async () => "domain-blocked");
    const hydrator = new RelayAnnounceHydrator({ fetch: async () => ok(note()) });
    const outcome = await hydrator.hydrate(relayAnnounce(), screen);
    expect(outcome).toEqual({ status: "rejected", reason: "policy", detail: "domain-blocked" });
    expect(screen).toHaveBeenCalledWith(
      expect.objectContaining({ objectId: NOTE_URL, authorUri: AUTHOR, authorHost: "origin.example" }),
    );
  });

  it("skips Announces it cannot or need not hydrate, without fetching", async () => {
    const fetch = vi.fn(async () => ok(note()));
    const hydrator = new RelayAnnounceHydrator({ fetch });
    expect(await hydrator.hydrate({ ...relayAnnounce(), type: "Create" })).toEqual({ status: "skipped", reason: "not-announce" });
    expect(await hydrator.hydrate(relayAnnounce(note()))).toEqual({ status: "skipped", reason: "inline-object" });
    expect(await hydrator.hydrate(relayAnnounce("http://origin.example/notes/1"))).toEqual({ status: "skipped", reason: "not-url" });
    expect(await hydrator.hydrate(relayAnnounce("https://user:pw@origin.example/notes/1"))).toEqual({ status: "skipped", reason: "not-url" });
    expect(await hydrator.hydrate(relayAnnounce("not a url"))).toEqual({ status: "skipped", reason: "not-url" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetches each object once however many relays announce it", async () => {
    const fetch = vi.fn(async () => ok(note()));
    const hydrator = new RelayAnnounceHydrator({ fetch, claims: new MemoryClaims() });

    const [first, second] = await Promise.all([
      hydrator.hydrate(relayAnnounce()),
      hydrator.hydrate({ ...relayAnnounce(), id: "https://other-relay.example/a/1", actor: "https://other-relay.example/actor" }),
    ]);
    const third = await hydrator.hydrate(relayAnnounce());

    expect(fetch).toHaveBeenCalledTimes(1);
    expect([first.status, second.status].sort()).toEqual(["hydrated", "skipped"]);
    expect(third).toEqual({ status: "skipped", reason: "duplicate" });
  });

  it("releases the claim after a transient fetch failure so a later copy can retry", async () => {
    const claims = new MemoryClaims();
    const fetch = vi
      .fn<() => Promise<RemoteFetchResult>>()
      .mockResolvedValueOnce({ ok: false, status: 504, reason: "timeout" })
      .mockResolvedValueOnce(ok(note()));
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });

    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "fetch-failed", detail: "timeout", retryable: true });
    expect(claims.release).toHaveBeenCalledWith(NOTE_URL);
    expect((await hydrator.hydrate(relayAnnounce())).status).toBe("hydrated");
  });

  it("keeps the claim after a permanent failure (404, mismatch) so it is not refetched", async () => {
    const claims = new MemoryClaims();
    const fetch = vi.fn(async (): Promise<RemoteFetchResult> => ({ ok: false, status: 404, reason: "remote-status" }));
    const hydrator = new RelayAnnounceHydrator({ fetch, claims });

    expect((await hydrator.hydrate(relayAnnounce())).status).toBe("rejected");
    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "skipped", reason: "duplicate" });
    expect(claims.release).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("treats a thrown fetch as a failed (non-fatal) fetch and releases the claim", async () => {
    const claims = new MemoryClaims();
    const hydrator = new RelayAnnounceHydrator({
      fetch: async () => {
        throw new Error("socket hang up");
      },
      claims,
    });
    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "fetch-failed", detail: "socket hang up", retryable: true });
    expect(claims.held.size).toBe(0);
  });

  it("fetches without dedupe when the claim store is unavailable", async () => {
    const onClaimError = vi.fn();
    const hydrator = new RelayAnnounceHydrator({
      fetch: async () => ok(note()),
      claims: { claim: async () => { throw new Error("redis down"); }, release: async () => undefined },
      onClaimError,
    });
    expect((await hydrator.hydrate(relayAnnounce())).status).toBe("hydrated");
    expect(onClaimError).toHaveBeenCalled();
  });

  it("bounds fetches in flight and skips (does not queue) the overflow", async () => {
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    const fetch = vi.fn(async (request: { url: string }) => {
      await gate;
      return { ...ok(note({ id: request.url })), finalUrl: request.url } as RemoteFetchResult;
    });
    const hydrator = new RelayAnnounceHydrator({ fetch, claims: new MemoryClaims(), maxInFlight: 1 });

    const first = hydrator.hydrate(relayAnnounce());
    const overflow = await hydrator.hydrate(relayAnnounce("https://origin.example/users/alice/statuses/2"));
    expect(overflow).toEqual({ status: "skipped", reason: "saturated" });
    releaseFetch();
    expect((await first).status).toBe("hydrated");
    // The overflow took no claim: a later copy of it is still fetched.
    expect((await hydrator.hydrate(relayAnnounce("https://origin.example/users/alice/statuses/2"))).status).toBe("hydrated");
  });
});

describe("RedisRelayHydrationClaims", () => {
  it("claims with SET NX EX on a hashed key and releases with DEL", async () => {
    const store = new Map<string, string>();
    const redis = {
      set: vi.fn(async (key: string, value: string, _ex: "EX", _ttl: number, _nx: "NX") => {
        if (store.has(key)) return null;
        store.set(key, value);
        return "OK";
      }),
      del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    };
    const claims = new RedisRelayHydrationClaims(redis, 600);

    expect(await claims.claim(NOTE_URL)).toBe(true);
    expect(await claims.claim(NOTE_URL)).toBe(false);
    const key = redis.set.mock.calls[0]![0];
    expect(key).toMatch(/^ap:relay-hydrate:v1:[0-9a-f]{64}$/);
    expect(key).not.toContain("origin.example");
    expect(redis.set).toHaveBeenCalledWith(key, "1", "EX", 600, "NX");
    await claims.release(NOTE_URL);
    expect(await claims.claim(NOTE_URL)).toBe(true);
  });
});

describe("RelayAnnounceHydrator over the real RemoteFetchService", () => {
  function response(status: number, body: unknown, headers: Record<string, string> = {}) {
    const stream = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { dump: () => Promise<void> };
    stream.dump = async () => undefined;
    return { statusCode: status, headers: { "content-type": "application/activity+json", ...headers }, body: stream } as any;
  }

  function remoteFetch(documents: Record<string, unknown>, blocked: Set<string> = new Set()) {
    const signed: string[] = [];
    const svc = new RemoteFetchService({
      sign: async (actor) => {
        signed.push(actor);
        return { date: new Date().toUTCString(), signature: `keyId="${actor}#main-key",signature="x"` };
      },
      isDomainBlocked: async (domain) => blocked.has(domain),
      checkDomainRateLimit: async () => true,
      instanceActorUri: "https://local.example/users/relay",
      userAgent: "test",
      request: async (url) => (url in documents ? response(200, documents[url]) : response(404, {})),
    });
    return { svc, signed };
  }

  it("signs the fetch as the relay actor and hydrates the origin's object", async () => {
    const { svc, signed } = remoteFetch({ [NOTE_URL]: note() });
    const hydrator = new RelayAnnounceHydrator({ fetch: (request) => svc.fetch(request) });
    expect((await hydrator.hydrate(relayAnnounce())).status).toBe("hydrated");
    expect(signed).toEqual(["https://local.example/users/relay"]);
  });

  it("refuses a URL on a blocked domain before any request", async () => {
    const { svc, signed } = remoteFetch({ [NOTE_URL]: note() }, new Set(["origin.example"]));
    const hydrator = new RelayAnnounceHydrator({ fetch: (request) => svc.fetch(request) });
    expect(await hydrator.hydrate(relayAnnounce())).toEqual({ status: "rejected", reason: "fetch-failed", detail: "domain-blocked" });
    expect(signed).toEqual([]);
  });

  it("does not believe a server that serves another origin's object", async () => {
    // origin.example claims to serve victim.example's post; the fetch layer
    // re-reads it from victim.example, which does not have it.
    const { svc } = remoteFetch({ [NOTE_URL]: note({ id: "https://victim.example/notes/1", attributedTo: "https://victim.example/users/v" }) });
    const hydrator = new RelayAnnounceHydrator({ fetch: (request) => svc.fetch(request) });
    const outcome = await hydrator.hydrate(relayAnnounce());
    expect(outcome.status).toBe("rejected");
  });
});
