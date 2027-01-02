import { describe, expect, it, vi } from "vitest";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { AtprotoAttachmentMediaResolver } from "../runtime/AtprotoAttachmentMediaResolver.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { buildAttachments } from "../activitypub/translators/shared.js";
import { linkedGifEmbed, picturesEmbed } from "../projectors/atproto/post-shared.js";
import { checkBlobConstraints, findBlobRefs } from "../../at-adapter/blob/AtBlobConstraints.js";
import { mediaItemsFromActivityPub, mediaItemsFromAtprotoPost } from "../../search/models/PublicContentMedia.js";

const DID = "did:plc:alice";
const CID = "bafkreidillzadz7fyc23h2ysodwpjh2n2hjdaxadpvye3iwpol3ux4kfyy";
const blob = (size = 1000) => ({ $type: "blob", ref: { $link: CID }, mimeType: "image/webp", size });
const accountResolver = { resolveByIdentifier: vi.fn().mockResolvedValue({ canonicalAccountId: "acct:alice", did: DID, handle: "alice.example.com", webId: "https://example.com/alice", status: "active", atprotoManaged: true, atprotoSource: "local", atprotoPdsUrl: "https://pds.example.com" }) };
const pictures = (count: number, alt = (index: number) => `Picture ${index + 1}`) => Array.from({ length: count }, (_, index) => ({
  attachmentId: `a${index}`, mediaType: "image/jpeg", url: `https://pod.example/${index}.jpg`, alt: alt(index),
}));

function setup(size: { width?: number; height?: number }, stored: Record<string, unknown> | null = null) {
  const gateway = { createRecord: vi.fn().mockResolvedValue({}), putRecord: vi.fn().mockResolvedValue({}), deleteRecord: vi.fn() };
  const uploads = { ensureSizedRendition: vi.fn(async () => ({ blob: blob(), ...size })), ensureRendition: vi.fn() };
  const resolver = new AtprotoAttachmentMediaResolver({ resolve: async () => ({ mimeType: "image/jpeg", bytes: new Uint8Array([1]) }) } as never, uploads as never);
  const recordReader = { getRecord: async () => stored && { did: DID, collection: "app.bsky.feed.post", rkey: "3lbnaqzyxwv2k", uri: `at://${DID}/app.bsky.feed.post/3lbnaqzyxwv2k`, cid: "bafystored", value: stored, indexedAt: "2026-12-01T10:00:00.000Z" } };
  return { gateway, port: new AtprotoWriteGatewayPort(gateway as never, accountResolver as never, { attachmentMediaResolver: resolver, recordReader: recordReader as never }) };
}

const command = (kind: "createRecord" | "updateRecord", hints: unknown[], embed?: unknown) => ({
  kind, collection: "app.bsky.feed.post", repoDid: DID, rkey: "3lbnaqzyxwv2k",
  record: { $type: "app.bsky.feed.post", text: "Trip", createdAt: "2026-12-27T10:00:00.000Z", ...(embed ? { embed } : {}) }, attachmentMediaHints: hints,
}) as never;

describe("posts with more than four pictures on Bluesky", () => {
  it("go out as a gallery of up to ten, each with its size and whole description", async () => {
    const { gateway, port } = setup({ width: 1600, height: 900 });
    await port.apply([command("createRecord", pictures(12, (index) => index === 0 ? "x".repeat(1800) : `Picture ${index + 1}`))]);
    const { embed } = gateway.createRecord.mock.calls[0]![0].record;
    expect(embed.$type).toBe("app.bsky.embed.gallery");
    expect(embed.items).toHaveLength(10);
    expect(embed.items[0]).toEqual({ $type: "app.bsky.embed.gallery#image", image: blob(), alt: "x".repeat(1800), aspectRatio: { width: 1600, height: 900 } });
  });

  it("keep the quoted post beside the gallery", async () => {
    const { gateway, port } = setup({ width: 4, height: 3 });
    const record = { uri: "at://did:plc:bob/app.bsky.feed.post/3k", cid: "bafyq" };
    await port.apply([command("createRecord", pictures(5), { $type: "app.bsky.embed.record", record })]);
    expect(gateway.createRecord.mock.calls[0]![0].record.embed).toMatchObject({ $type: "app.bsky.embed.recordWithMedia", record: { uri: record.uri }, media: { $type: "app.bsky.embed.gallery" } });
  });

  it("up to four stay plain images, and so do the first four of more whose size is unknown", async () => {
    for (const [count, size] of [[4, { width: 4, height: 3 }], [6, {}]] as const) {
      const { gateway, port } = setup(size);
      await port.apply([command("createRecord", pictures(count))]);
      const { embed } = gateway.createRecord.mock.calls[0]![0].record;
      expect([embed.$type, embed.images.length]).toEqual(["app.bsky.embed.images", 4]);
    }
    expect(picturesEmbed([])).toBeNull();
  });

  it("can have their descriptions changed, in a gallery or where only the first four are there", async () => {
    const entry = { image: blob(), aspectRatio: { width: 4, height: 3 } };
    const gallery = { $type: "app.bsky.embed.gallery", items: Array.from({ length: 5 }, () => ({ $type: "app.bsky.embed.gallery#image", alt: "", ...entry })) };
    const images = { $type: "app.bsky.embed.images", images: Array.from({ length: 4 }, () => ({ alt: "", ...entry })) };
    for (const [embed, key, shown] of [[gallery, "items", 5], [images, "images", 4]] as const) {
      const { gateway, port } = setup({}, { $type: "app.bsky.feed.post", text: "Trip", createdAt: "2026-12-01T10:00:00.000Z", embed });
      await port.apply([command("updateRecord", pictures(5))]);
      const written = gateway.putRecord.mock.calls[0]![0].record.embed;
      expect(written.$type).toBe(embed.$type);
      expect(written[key].map((item: { alt: string }) => item.alt)).toEqual(pictures(shown).map(({ alt }) => alt));
    }
    // A fifth picture that an edit adds to four is not lost.
    const { gateway, port } = setup({ width: 4, height: 3 }, { $type: "app.bsky.feed.post", text: "Trip", createdAt: "2026-12-01T10:00:00.000Z", embed: images });
    await port.apply([command("updateRecord", pictures(5))]);
    expect(gateway.putRecord.mock.calls[0]![0].record.embed.items).toHaveLength(5);
  });

  it("written in a Bluesky app reach the fediverse and search with every picture", async () => {
    const embed = { $type: "app.bsky.embed.gallery", items: Array.from({ length: 6 }, (_, index) => ({ $type: "app.bsky.embed.gallery#image", alt: `Picture ${index + 1}`, image: blob(), aspectRatio: { width: 4, height: 3 } })) };
    const record = { $type: "app.bsky.feed.post", text: "Trip", createdAt: "2026-12-27T10:00:00.000Z", embed };
    const intent = await new AtprotoToCanonicalTranslator().translate({ repoDid: DID, uri: `at://${DID}/app.bsky.feed.post/3k`, rkey: "3k", operation: "create", record }, {
      now: () => new Date("2026-12-27T10:00:00.000Z"),
      resolveActorRef: async (ref: object) => ({ ...ref, did: DID, activityPubActorUri: "https://example.com/users/alice" }),
      resolveObjectRef: async (ref: object) => ref,
      resolveBlobUrl: async (_did: string, cid: string) => `https://cdn.example.com/${cid}.webp`,
    } as never);
    expect(intent?.kind === "PostCreate" && intent.content.attachments.map(({ alt, width }) => [alt, width])).toEqual(embed.items.map(({ alt }) => [alt, 4]));
    expect(mediaItemsFromAtprotoPost(DID, record)).toHaveLength(6);

    embed.items[5]!.image = blob(2_000_001);
    expect(checkBlobConstraints(findBlobRefs("app.bsky.feed.post", record))).toMatchObject([{ path: "embed.items[5].image", reason: "size" }]);
  });
});

describe("a GIF picked from a library", () => {
  const gif = { attachmentId: "g", mediaType: "image/gif", url: "https://static.klipy.com/ii/abc/cat.gif", alt: "A cat waves", width: 498.4, height: 280 };
  const embed = linkedGifEmbed([...pictures(1), gif]);

  it("goes to Bluesky as a link to the library, so its file is never copied", () => {
    expect(embed).toEqual({ $type: "app.bsky.embed.external", external: { uri: "https://static.klipy.com/ii/abc/cat.gif?hh=280&ww=498", title: "A cat waves", description: "Alt: A cat waves" } });
    expect(linkedGifEmbed([{ ...gif, alt: null }])).toMatchObject({ external: { title: "GIF", description: "" } });
  });

  it("keeps its size, as a Pod writes it, and the names of its videos, without which Bluesky's app shows only a link", () => {
    const url = "https://static.klipy.com/ii/abc/cat.gif?hh=203&ww=200&mp4=aB1&webm=cD2";
    const note = { type: "Image", mediaType: "image/gif", name: "A cat waves", url, "as:width": 200, "as:height": 203 };
    const attachments = buildAttachments(note, "https://pod.example/alice/data/1");
    expect(attachments).toMatchObject([{ width: 200, height: 203 }]);
    expect(linkedGifEmbed(attachments)).toMatchObject({ external: { uri: url } });
    expect(linkedGifEmbed(buildAttachments({ ...note, url: gif.url }, "https://pod.example/alice/data/1"))).toMatchObject({ external: { uri: `${gif.url}?hh=203&ww=200` } });
    expect(mediaItemsFromActivityPub(note)).toMatchObject([{ width: 200, height: 203 }]);
  });

  it("is any other file everywhere else, and gives way to a video", () => {
    for (const url of ["https://pod.example/cat.gif", "https://evilklipy.com/cat.gif", "http://static.klipy.com/cat.gif", "https://klipy.com/gifs/cat"]) expect(linkedGifEmbed([{ ...gif, url }])).toBeNull();
    expect(linkedGifEmbed([gif, { attachmentId: "v", mediaType: "video/mp4", url: "https://pod.example/a.mp4" }])).toBeNull();
  });

  it("can have its description changed, alone or beside a quoted post", async () => {
    const { external } = embed as { external: Record<string, unknown> };
    const old = { $type: "app.bsky.embed.external", external: { ...external, title: "GIF", description: "", thumb: blob() } };
    const record = { $type: "app.bsky.embed.record", record: { uri: "at://did:plc:bob/app.bsky.feed.post/3k", cid: "bafyq" } };
    const quoting = (media: unknown) => ({ $type: "app.bsky.embed.recordWithMedia", record, media });
    for (const [stored, next] of [[old, embed], [quoting(old), quoting(embed)]]) {
      const { gateway, port } = setup({}, { $type: "app.bsky.feed.post", text: "Trip", createdAt: "2026-12-01T10:00:00.000Z", embed: stored });
      await port.apply([command("updateRecord", [], next)]);
      const written = gateway.putRecord.mock.calls[0]![0].record.embed;
      expect((written.media ?? written).external).toEqual({ ...external, thumb: blob() });
    }
  });
});
