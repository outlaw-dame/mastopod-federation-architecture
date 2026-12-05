import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { CardImagePins, memoryReleaseRetryStore, redisReleaseRetryStore } from "../runtime/CardImagePins.js";
import { fetchOpenGraph } from "../../utils/opengraph.js";

vi.mock("../../utils/opengraph.js", () => ({ fetchOpenGraph: vi.fn() }));
const mockedFetchOpenGraph = vi.mocked(fetchOpenGraph);

const OUR_LINK = "https://media.example/media/proxy/sig/aHR0cHM6Ly9uZXdzLmV4YW1wbGUvb2cuanBn";

function context(overrides: Partial<TranslationContext> = {}) {
  const keep = vi.fn(async () => OUR_LINK);
  const release = vi.fn(async () => undefined);
  const ctx: TranslationContext = {
    now: () => new Date("2026-12-05T06:00:00.000Z"),
    resolveActorRef: async (ref: CanonicalActorRef) => ({
      canonicalAccountId: "acct:alice",
      did: ref.did ?? "did:plc:alice",
      activityPubActorUri: ref.activityPubActorUri ?? "https://pod.example/alice",
      handle: "alice.pod.example",
      webId: "https://pod.example/alice/profile/card#me",
    }),
    resolveObjectRef: async (ref: CanonicalObjectRef) => ({
      canonicalObjectId: ref.canonicalObjectId,
      atUri: ref.atUri ?? null,
      cid: ref.cid ?? null,
      activityPubObjectId: ref.activityPubObjectId ?? null,
      canonicalUrl: ref.canonicalUrl ?? null,
    }),
    keepCardImage: keep,
    releaseCardImages: release,
    ...overrides,
  };
  return { ctx, keep, release };
}

const apCreate = {
  id: "https://pod.example/alice/activities/1",
  type: "Create",
  actor: "https://pod.example/alice",
  object: { id: "https://pod.example/alice/data/notes/1", type: "Note", content: "<p>Read https://news.example/story</p>" },
};

const bskyPost = {
  repoDid: "did:plc:alice",
  uri: "at://did:plc:alice/app.bsky.feed.post/3kq",
  rkey: "3kq",
  operation: "create",
  record: {
    $type: "app.bsky.feed.post",
    text: "Read https://news.example/story",
    facets: [{ index: { byteStart: 5, byteEnd: 31 }, features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://news.example/story" }] }],
    createdAt: "2026-12-05T06:00:00.000Z",
  },
};

describe("card images of our own posts are our pinned copy", () => {
  beforeEach(() => {
    mockedFetchOpenGraph.mockReset();
    mockedFetchOpenGraph.mockResolvedValue({ uri: "https://news.example/story", title: "Story", thumbUrl: "https://news.example/og.jpg" });
  });

  it("an ActivityPub post's fetched card names our link, pinned under the post id", async () => {
    const { ctx, keep } = context();
    const intent = await new ActivityPubToCanonicalTranslator().translate(apCreate, ctx);
    expect(intent && "content" in intent ? intent.content.linkPreview?.thumbUrl : undefined).toBe(OUR_LINK);
    expect(keep).toHaveBeenCalledWith("https://news.example/og.jpg", "https://pod.example/alice/data/notes/1", [
      "https://pod.example/alice",
      "did:plc:alice",
    ]);
  });

  it("an ATProto post's fetched card names our link, pinned under its AT-URI", async () => {
    const { ctx, keep } = context();
    const intent = await new AtprotoToCanonicalTranslator().translate(bskyPost, ctx);
    expect(intent && "content" in intent ? intent.content.linkPreview?.thumbUrl : undefined).toBe(OUR_LINK);
    expect(keep).toHaveBeenCalledWith("https://news.example/og.jpg", "at://did:plc:alice/app.bsky.feed.post/3kq", [
      "https://pod.example/alice",
      "did:plc:alice",
    ]);
  });

  it("without a copy the card keeps the page image; observed posts never pin or fetch", async () => {
    const failing = context({ keepCardImage: vi.fn(async () => null) });
    const kept = await new ActivityPubToCanonicalTranslator().translate(apCreate, failing.ctx);
    expect(kept && "content" in kept ? kept.content.linkPreview?.thumbUrl : undefined).toBe("https://news.example/og.jpg");

    const observed = context({ fetchLinkPreviews: false });
    await new AtprotoToCanonicalTranslator().translate(bskyPost, observed.ctx);
    expect(observed.keep).not.toHaveBeenCalled();
  });

  it("deleting the post releases its card images, on both networks", async () => {
    const ap = context();
    await new ActivityPubToCanonicalTranslator().translate(
      { id: "https://pod.example/alice/activities/2", type: "Delete", actor: "https://pod.example/alice", object: "https://pod.example/alice/data/notes/1" },
      ap.ctx,
    );
    expect(ap.release).toHaveBeenCalledWith("https://pod.example/alice/data/notes/1");

    const at = context();
    await new AtprotoToCanonicalTranslator().translate(
      { repoDid: "did:plc:alice", uri: "at://did:plc:alice/app.bsky.feed.post/3kq", rkey: "3kq", collection: "app.bsky.feed.post", operation: "delete" },
      at.ctx,
    );
    expect(at.release).toHaveBeenCalledWith("at://did:plc:alice/app.bsky.feed.post/3kq");
  });
});

describe("CardImagePins client", () => {
  it("pins and releases through the pipeline's internal API, and falls back on failure", async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: new Headers(init?.headers).get("authorization") });
      return new Response(JSON.stringify(String(url).endsWith("/pin") ? { link: OUR_LINK } : { released: 1 }), { status: 200 });
    }) as unknown as typeof fetch;
    const pins = new CardImagePins({ pipelineBaseUrl: "http://pipeline:8090/", token: "t", fetchImpl });
    expect(await pins.keep("https://news.example/og.jpg", "https://pod.example/alice/data/notes/1")).toBe(OUR_LINK);
    await pins.release("https://pod.example/alice/data/notes/1");
    expect(calls).toEqual([
      { url: "http://pipeline:8090/internal/remote-media/pin", body: { url: "https://news.example/og.jpg", holder: "https://pod.example/alice/data/notes/1", at: expect.any(Number) }, auth: "Bearer t" },
      { url: "http://pipeline:8090/internal/remote-media/unpin", body: { holder: "https://pod.example/alice/data/notes/1", before: expect.any(Number) }, auth: "Bearer t" },
    ]);

    const down = new CardImagePins({
      pipelineBaseUrl: "http://pipeline:8090",
      token: "t",
      fetchImpl: (async () => new Response("", { status: 503 })) as unknown as typeof fetch,
    });
    expect(await down.keep("https://news.example/og.jpg", "https://pod.example/alice/data/notes/1")).toBeNull();
    // A link that isn't ours (not https) is never used.
    const odd = new CardImagePins({
      pipelineBaseUrl: "http://pipeline:8090",
      token: "t",
      fetchImpl: (async () => new Response(JSON.stringify({ link: "javascript:alert(1)" }), { status: 200 })) as unknown as typeof fetch,
    });
    expect(await odd.keep("https://news.example/og.jpg", "https://pod.example/alice/data/notes/1")).toBeNull();
  });
});

describe("posting accounts and failed releases", () => {
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  it("a pin carries the posting accounts, so a suspension reaches the copy", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return ok({ link: OUR_LINK });
    }) as unknown as typeof fetch;
    const pins = new CardImagePins({ pipelineBaseUrl: "http://pipeline:8090", token: "t", fetchImpl });
    await pins.keep("https://news.example/og.jpg", "at://did:plc:alice/app.bsky.feed.post/3kq", [
      "https://pod.example/alice",
      "did:plc:alice",
      "did:plc:alice",
      "",
    ]);
    expect(bodies).toEqual([
      {
        url: "https://news.example/og.jpg",
        holder: "at://did:plc:alice/app.bsky.feed.post/3kq",
        at: expect.any(Number),
        accounts: ["https://pod.example/alice", "did:plc:alice"],
      },
    ]);
  });

  it("a release the pipeline couldn't take is retried until it lands", async () => {
    let now = 1_000_000;
    let down = true;
    const unpins: Array<{ holder: string; before: number }> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { holder: string; before: number };
      unpins.push(body);
      return down ? new Response("", { status: 503 }) : ok({ released: 1 });
    }) as unknown as typeof fetch;
    const store = memoryReleaseRetryStore();
    const pins = new CardImagePins({ pipelineBaseUrl: "http://pipeline:8090", token: "t", fetchImpl, retryStore: store, now: () => now });
    const holder = "https://pod.example/alice/data/notes/9";

    await pins.release(holder);
    expect(await store.due(now + 30_000, 10)).toEqual([{ holder, since: 1_000_000 }]);
    expect(await pins.retryDue()).toBe(0); // not due yet
    expect(unpins).toHaveLength(1);

    now += 30_000;
    expect(await pins.retryDue()).toBe(0); // still down: rescheduled, first failure kept
    expect(await store.due(now, 10)).toEqual([]);
    expect(await store.due(now + 30_000, 10)).toEqual([{ holder, since: 1_000_000 }]);

    down = false;
    now += 30_000;
    expect(await pins.retryDue()).toBe(1);
    expect(await store.due(now + 3_600_000, 10)).toEqual([]);
    // Every try is dated by the delete, so a later pin under a reused holder survives it.
    expect(unpins).toEqual([1, 2, 3].map(() => ({ holder, before: 1_000_000 })));
  });

  it("a new pin under the same holder cancels a queued release", async () => {
    let down = true;
    const fetchImpl = (async (url: string | URL | Request) =>
      down ? new Response("", { status: 503 }) : ok(String(url).endsWith("/pin") ? { link: OUR_LINK } : { released: 1 })) as unknown as typeof fetch;
    const store = memoryReleaseRetryStore();
    const pins = new CardImagePins({ pipelineBaseUrl: "http://pipeline:8090", token: "t", fetchImpl, retryStore: store, now: () => 0 });
    const holder = "at://did:plc:alice/app.bsky.feed.post/3kq";
    await pins.release(holder);
    down = false;
    await pins.keep("https://news.example/og.jpg", holder);
    expect(await store.due(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
  });

  it("the Redis store keeps the first failure and returns what is due", async () => {
    const sets = new Map<string, Map<string, number>>();
    const set = (key: string) => sets.get(key) ?? sets.set(key, new Map()).get(key)!;
    const redis = {
      async zadd(key: string, ...args: Array<string | number>) {
        const nx = args[0] === "NX";
        const [score, member] = nx ? [args[1], args[2]] : [args[0], args[1]];
        if (nx && set(key).has(String(member))) return 0;
        set(key).set(String(member), Number(score));
        return 1;
      },
      async zrangebyscore(key: string, _min: string | number, max: string | number, _limit: "LIMIT", _offset: number, limit: number) {
        return [...set(key)].filter(([, score]) => score <= Number(max)).sort((a, b) => a[1] - b[1]).slice(0, limit).map(([member]) => member);
      },
      async zmscore(key: string, ...members: string[]) {
        return members.map((member) => (set(key).has(member) ? String(set(key).get(member)) : null));
      },
      async zrem(key: string, ...members: string[]) {
        for (const member of members) set(key).delete(member);
        return members.length;
      },
    };
    const store = redisReleaseRetryStore(redis);
    await store.schedule("a", 100, 10);
    await store.schedule("a", 200, 150);
    await store.schedule("b", 300, 20);
    expect(await store.due(250, 10)).toEqual([{ holder: "a", since: 10 }]);
    await store.remove("a");
    expect(await store.due(1_000, 10)).toEqual([{ holder: "b", since: 20 }]);
    expect([...sets.keys()].sort()).toEqual(["card-image-pins:release-due", "card-image-pins:release-since"]);
  });

  it("a release the pipeline refuses (not an outage) is not retried", async () => {
    let status = 400;
    let now = 0;
    const fetchImpl = (async () => new Response("", { status })) as unknown as typeof fetch;
    const store = memoryReleaseRetryStore();
    const pins = new CardImagePins({ pipelineBaseUrl: "http://pipeline:8090", token: "t", fetchImpl, retryStore: store, now: () => now });
    await pins.release("not-a-holder");
    expect(await store.due(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);

    status = 502;
    await pins.release("https://pod.example/alice/data/notes/10");
    expect(await store.due(Number.MAX_SAFE_INTEGER, 10)).toHaveLength(1);
    // Refused on retry: dropped rather than tried for ever.
    status = 401;
    now = 30_000;
    expect(await pins.retryDue()).toBe(0);
    expect(await store.due(Number.MAX_SAFE_INTEGER, 10)).toEqual([]);
  });
});
