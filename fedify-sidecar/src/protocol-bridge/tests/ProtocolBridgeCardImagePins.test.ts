import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { CardImagePins } from "../runtime/CardImagePins.js";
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
    expect(keep).toHaveBeenCalledWith("https://news.example/og.jpg", "https://pod.example/alice/data/notes/1");
  });

  it("an ATProto post's fetched card names our link, pinned under its AT-URI", async () => {
    const { ctx, keep } = context();
    const intent = await new AtprotoToCanonicalTranslator().translate(bskyPost, ctx);
    expect(intent && "content" in intent ? intent.content.linkPreview?.thumbUrl : undefined).toBe(OUR_LINK);
    expect(keep).toHaveBeenCalledWith("https://news.example/og.jpg", "at://did:plc:alice/app.bsky.feed.post/3kq");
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
      { url: "http://pipeline:8090/internal/remote-media/pin", body: { url: "https://news.example/og.jpg", holder: "https://pod.example/alice/data/notes/1" }, auth: "Bearer t" },
      { url: "http://pipeline:8090/internal/remote-media/unpin", body: { holder: "https://pod.example/alice/data/notes/1" }, auth: "Bearer t" },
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
