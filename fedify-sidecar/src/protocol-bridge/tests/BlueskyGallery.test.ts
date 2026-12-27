import { describe, expect, it, vi } from "vitest";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { AtprotoAttachmentMediaResolver } from "../runtime/AtprotoAttachmentMediaResolver.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { picturesEmbed } from "../projectors/atproto/post-shared.js";
import { checkBlobConstraints, findBlobRefs } from "../../at-adapter/blob/AtBlobConstraints.js";
import { mediaItemsFromAtprotoPost } from "../../search/models/PublicContentMedia.js";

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
  const recordReader = { getRecord: async () => stored && { did: DID, collection: "app.bsky.feed.post", rkey: "post12345", uri: `at://${DID}/app.bsky.feed.post/post12345`, cid: "bafystored", value: stored, indexedAt: "2026-12-01T10:00:00.000Z" } };
  return { gateway, port: new AtprotoWriteGatewayPort(gateway as never, accountResolver as never, { attachmentMediaResolver: resolver, recordReader: recordReader as never }) };
}

const command = (kind: "createRecord" | "updateRecord", hints: unknown[], embed?: unknown) => ({
  kind, collection: "app.bsky.feed.post", repoDid: DID, rkey: "post12345",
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
