import { describe, expect, it, vi } from "vitest";
import { DefaultAtBlobStore } from "../../at-adapter/blob/AtBlobStore.js";
import { DefaultAtBlobUploadService } from "../../at-adapter/blob/AtBlobUploadService.js";
import { DefaultBlobReferenceMapper } from "../../at-adapter/blob/BlobReferenceMapper.js";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { AtprotoAttachmentMediaResolver } from "../runtime/AtprotoAttachmentMediaResolver.js";
import { AtprotoProfileMediaResolver } from "../runtime/AtprotoProfileMediaResolver.js";
import { InMemoryBridgeProfileMediaStore } from "../profile/BridgeProfileMedia.js";

// No media pipeline: the default Redis/in-memory blob store has no prepare().
const uploadService = () => new DefaultAtBlobUploadService(new DefaultAtBlobStore(), new DefaultBlobReferenceMapper());

const accountResolver = {
  resolveByIdentifier: vi.fn().mockResolvedValue({
    canonicalAccountId: "acct:alice",
    did: "did:plc:alice",
    handle: "alice.example.com",
    webId: "https://example.com/alice/profile/card#me",
    status: "active",
    atprotoManaged: true,
    atprotoSource: "local",
    atprotoPdsUrl: "https://pds.example.com",
  }),
};

describe("ATProto media without the media pipeline", () => {
  it("stores an image that fits as is and leaves out only the image over the lexicon limit, with a structured warning", async () => {
    const small = new Uint8Array(1_000).fill(1);
    const large = new Uint8Array(2_000_001).fill(2);
    const media: Record<string, Uint8Array> = {
      "https://cdn.example.com/small.jpg": small,
      "https://cdn.example.com/large.jpg": large,
    };
    const mediaClient = { resolve: vi.fn(async (url: string) => ({ bytes: media[url]!, mimeType: "image/jpeg" })) };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const writeGateway = { createRecord: vi.fn().mockResolvedValue({}), putRecord: vi.fn(), deleteRecord: vi.fn() };
    const port = new AtprotoWriteGatewayPort(writeGateway as never, accountResolver as never, {
      attachmentMediaResolver: new AtprotoAttachmentMediaResolver(mediaClient as never, uploadService(), logger),
      logger,
    });

    await port.apply([
      {
        kind: "createRecord",
        collection: "app.bsky.feed.post",
        repoDid: "did:plc:alice",
        rkey: "3kpostaaaaaaa",
        record: { $type: "app.bsky.feed.post", text: "two photos", createdAt: "2026-12-03T00:00:00.000Z" },
        attachmentMediaHints: [
          { attachmentId: "a1", mediaType: "image/jpeg", url: "https://cdn.example.com/small.jpg", alt: "small" },
          { attachmentId: "a2", mediaType: "image/jpeg", url: "https://cdn.example.com/large.jpg", alt: "large" },
        ],
      },
    ]);

    expect(writeGateway.createRecord).toHaveBeenCalledTimes(1);
    const record = writeGateway.createRecord.mock.calls[0]![0].record as { text: string; embed: { images: Array<{ alt: string; image: { size: number } }> } };
    expect(record.text).toBe("two photos");
    expect(record.embed.images).toHaveLength(1);
    expect(record.embed.images[0]).toMatchObject({ alt: "small", image: { size: 1_000, mimeType: "image/jpeg" } });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not fit"),
      expect.objectContaining({ code: "AT_MEDIA_DOES_NOT_FIT", attachmentId: "a2", size: 2_000_001, maxSize: 2_000_000 }),
    );
  });

  it("projects a profile without the avatar when the avatar is a WebP and no pipeline can convert it", async () => {
    const store = new InMemoryBridgeProfileMediaStore();
    await store.put({
      mediaId: "avatar-1",
      ownerDid: "did:plc:alice",
      role: "avatar",
      sourceUrl: "https://cdn.example.com/avatar.webp",
      mimeType: "image/webp",
      createdAt: "2026-12-03T00:00:00.000Z",
    });
    const mediaClient = { resolve: vi.fn(async () => ({ bytes: new Uint8Array(500).fill(3), mimeType: "image/webp" })) };
    const logger = { warn: vi.fn(), error: vi.fn() };
    const resolver = new AtprotoProfileMediaResolver(store, mediaClient as never, uploadService(), logger);

    await expect(resolver.resolveAvatarBlob("avatar-1")).resolves.toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("does not fit"),
      expect.objectContaining({ code: "AT_MEDIA_DOES_NOT_FIT", mediaId: "avatar-1", mimeType: "image/webp" }),
    );
  });
});
