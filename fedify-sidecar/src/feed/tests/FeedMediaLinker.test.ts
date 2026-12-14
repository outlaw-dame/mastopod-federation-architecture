import { describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { FeedMediaLinker } from "../FeedMediaLinker.js";
import { OpenSearchHydrator } from "../OpenSearchHydrator.js";
import { HydrationResultSchema } from "../contracts.js";
import { mediaItemsFromActivityPub, mediaItemsFromAtprotoPost, mediaItemsFromStandardSiteDocument } from "../../search/models/PublicContentMedia.js";

const CID_A = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const CID_B = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
const LOCAL_DID = "did:plc:alicelocal23456789abcdefg";
const REMOTE_DID = "did:plc:bobremote234567890abcdefg";

function proxyFetch() {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const { items } = JSON.parse(String(init?.body)) as { items: Array<{ url: string; account?: string }> };
    const signed = items.map((item) => ({
      ...item,
      link: `https://media.example/media/proxy/sig/${Buffer.from(item.url).toString("base64url")}${item.account ? `/${Buffer.from(item.account).toString("base64url")}` : ""}`,
    }));
    return new Response(JSON.stringify({ items: signed }), { status: 200, headers: { "content-type": "application/json" } });
  });
}

function linker(fetchImpl = proxyFetch()) {
  return {
    fetchImpl,
    linker: new FeedMediaLinker({
      localOrigins: ["https://pod.example", "https://cdn.example"],
      pipelineBaseUrl: "http://media-pipeline:8090",
      pipelineToken: "token",
      resolveLocalBlobUrl: async (did, cid) => (did === LOCAL_DID ? `https://cdn.example/${cid}.webp` : null),
      resolvePdsEndpoint: async (did) => (did === REMOTE_DID ? "https://pds.remote.example" : null),
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }),
  };
}

describe("feed media sources", () => {
  it("reads ActivityPub attachments, including Link href and url arrays", () => {
    expect(mediaItemsFromActivityPub([
      { type: "Image", url: "https://mastodon.example/a.jpg", mediaType: "image/jpeg", width: 800, height: 600, name: "A cat" },
      { type: "Document", url: [{ type: "Link", href: "https://mastodon.example/b.mp4" }], mediaType: "video/mp4" },
      "https://mastodon.example/c.png",
      { type: "Image", url: "javascript:alert(1)" },
    ])).toEqual([
      { url: "https://mastodon.example/a.jpg", mimeType: "image/jpeg", width: 800, height: 600, alt: "A cat" },
      { url: "https://mastodon.example/b.mp4", mimeType: "video/mp4" },
      { url: "https://mastodon.example/c.png" },
    ]);
  });

  it("skips link previews and other non-media attachments, and picks the media link of a url array", () => {
    expect(mediaItemsFromActivityPub([
      { type: "Link", mediaType: "text/html", href: "https://news.example/story" },
      { type: "PropertyValue", name: "Site", value: "https://news.example" },
      {
        type: "Video",
        url: [
          { type: "Link", mediaType: "text/html", href: "https://peertube.example/w/abc" },
          { type: "Link", mediaType: "application/x-mpegURL", href: "https://peertube.example/hls/abc.m3u8" },
          { type: "Link", mediaType: "video/mp4", href: "https://peertube.example/abc-720.mp4" },
        ],
      },
      { type: "Audio", url: { type: "Link", href: "https://audio.example/1.mp3", mediaType: "audio/mpeg" } },
      { type: "Video", url: [{ type: "Link", mediaType: "application/dash+xml", href: "https://v.example/x.mpd" }] },
    ])).toEqual([
      { url: "https://peertube.example/abc-720.mp4", mimeType: "video/mp4" },
      { url: "https://audio.example/1.mp3", mimeType: "audio/mpeg" },
    ]);
  });

  it("reads ATProto image, video and quote-with-media embeds, JSON or CBOR blob refs", () => {
    const images = mediaItemsFromAtprotoPost(REMOTE_DID, {
      embed: {
        $type: "app.bsky.embed.images",
        images: [{ alt: "Sunset", aspectRatio: { width: 4, height: 3 }, image: { $type: "blob", ref: { $link: CID_A }, mimeType: "image/jpeg", size: 1 } }],
      },
    });
    expect(images).toEqual([{ atDid: REMOTE_DID, atCid: CID_A, mimeType: "image/jpeg", width: 4, height: 3, alt: "Sunset" }]);

    const quoteVideo = mediaItemsFromAtprotoPost(REMOTE_DID, {
      embed: {
        $type: "app.bsky.embed.recordWithMedia",
        media: { $type: "app.bsky.embed.video", video: { $type: "blob", ref: CID.parse(CID_B), mimeType: "video/mp4", size: 9 } },
      },
    });
    expect(quoteVideo).toEqual([{ atDid: REMOTE_DID, atCid: CID_B, mimeType: "video/mp4" }]);
  });
});

describe("FeedMediaLinker", () => {
  it("links our media directly and everyone else's through the proxy, for both protocols", async () => {
    const { linker: subject, fetchImpl } = linker();
    const [post] = await subject.link([{ account: REMOTE_DID, items: [
      { url: "https://pod.example/alice/data/file/photo.png", mimeType: "image/png" },
      { url: "https://mastodon.example/a.jpg", mimeType: "image/jpeg", alt: "A cat" },
      { atDid: LOCAL_DID, atCid: CID_A, mimeType: "image/webp" },
      { atDid: REMOTE_DID, atCid: CID_B, mimeType: "image/jpeg" },
    ] }]);
    expect(post).toHaveLength(4);
    expect(post![0]).toEqual({ url: "https://pod.example/alice/data/file/photo.png", mimeType: "image/png" });
    expect(post![1]!.url).toMatch(/^https:\/\/media\.example\/media\/proxy\//);
    expect(post![1]!.previewUrl).toBe(`${post![1]!.url}?variant=thumbnail`);
    expect(post![1]!.alt).toBe("A cat");
    expect(post![2]!.url).toBe(`https://cdn.example/${CID_A}.webp`);
    const segments = post![3]!.url.split("/");
    const remoteBlob = Buffer.from(segments.at(-2)!, "base64url").toString();
    expect(Buffer.from(segments.at(-1)!, "base64url").toString()).toBe(REMOTE_DID);
    expect(remoteBlob).toBe(`https://pds.remote.example/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(REMOTE_DID)}&cid=${CID_B}`);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await subject.link([{ account: REMOTE_DID, items: [{ url: "https://mastodon.example/a.jpg", mimeType: "image/jpeg" }] }]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("leaves remote media out rather than linking the remote server when links cannot be made", async () => {
    const failing = vi.fn(async () => new Response("down", { status: 503 }));
    const { linker: subject } = linker(failing as never);
    const [post] = await subject.link([{ items: [
      { url: "https://pod.example/alice/data/file/photo.png" },
      { url: "https://mastodon.example/a.jpg" },
    ] }]);
    expect(post).toEqual([{ url: "https://pod.example/alice/data/file/photo.png" }]);
  });

  it("doesn't ask a down pipeline on every feed request", async () => {
    let now = 0;
    const failing = vi.fn(async () => new Response("down", { status: 503 }));
    const subject = new FeedMediaLinker({
      localOrigins: ["https://pod.example"],
      pipelineBaseUrl: "http://media-pipeline:8090",
      pipelineToken: "token",
      fetchImpl: failing as unknown as typeof fetch,
      unavailableBackoffMs: 30_000,
      now: () => now,
    });
    const post = { items: [{ url: "https://mastodon.example/a.jpg" }] };
    expect(await subject.link([post])).toEqual([[]]);
    expect(await subject.link([post])).toEqual([[]]);
    expect(failing).toHaveBeenCalledTimes(1);
    now = 30_001;
    await subject.link([post]);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("feed hydration returns linked media that passes the feed contract", async () => {
    const { linker: subject } = linker();
    const osClient = {
      search: vi.fn().mockResolvedValue({
        body: {
          hits: {
            hits: [{
              _id: "doc-1",
              _source: {
                stableDocId: "doc-1",
                sourceKind: "remote",
                protocolPresence: ["at"],
                at: { uri: `at://${REMOTE_DID}/app.bsky.feed.post/1`, did: REMOTE_DID },
                author: { did: REMOTE_DID },
                text: "photo",
                createdAt: new Date().toISOString(),
                hasMedia: true,
                mediaCount: 1,
                mediaItems: [{ atDid: REMOTE_DID, atCid: CID_B, mimeType: "image/jpeg", alt: "Harbour" }],
                isDeleted: false,
                indexedAt: new Date().toISOString(),
              },
            }],
          },
        },
      }),
    };
    const hydrator = new OpenSearchHydrator(osClient as never, {}, subject);
    const result = await hydrator.hydrate({
      request: { shape: "card", items: [{ stableId: "doc-1", source: "stream2" }] },
      items: [{ stableId: "doc-1", source: "stream2" }],
    });
    expect(HydrationResultSchema.parse(result).items[0]!.media).toEqual([
      expect.objectContaining({ url: expect.stringMatching(/^https:\/\/media\.example\/media\/proxy\//), alt: "Harbour", mimeType: "image/jpeg" }),
    ]);
  });
});

describe("Standard.site cover media", () => {
  it("uses the same DID/CID media pipeline source as native post embeds", async () => {
    const items = mediaItemsFromStandardSiteDocument(REMOTE_DID, {
      coverImage: { $type: "blob", ref: { $link: CID_A }, mimeType: "image/jpeg" },
    });
    expect(items).toEqual([{ atDid: REMOTE_DID, atCid: CID_A, mimeType: "image/jpeg" }]);
    const { linker: subject } = linker();
    const [media] = await subject.link([{ items, account: REMOTE_DID }]);
    expect(media?.[0]?.url).toMatch(/^https:\/\/media\.example\/media\/proxy\//);
    expect(mediaItemsFromStandardSiteDocument(REMOTE_DID, {
      coverImage: { $type: "blob", ref: { $link: CID_A }, mimeType: "application/json" },
    })).toEqual([]);
  });
});
