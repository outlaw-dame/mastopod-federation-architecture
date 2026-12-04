import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AtprotoAttachmentMediaResolver } from "../runtime/AtprotoAttachmentMediaResolver.js";

const DID = "did:plc:mallory";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const blobRef = { $type: "blob", ref: { $link: "bafkrei" }, mimeType: "image/jpeg", size: 3 };

// The digest of another account's followers-only image, known to the poster.
const privateHash = "a".repeat(64);
const privateAssetUrl = `https://media.example.com/${privateHash}.jpg`;

function setup() {
  const ownBytes = new Uint8Array([1, 2, 3]);
  const mediaClient = { resolve: vi.fn(async () => ({ bytes: ownBytes, mimeType: "image/jpeg" })) };
  const uploadService = {
    ensureBlob: vi.fn(),
    ensureImageBlob: vi.fn(),
    ensureRendition: vi.fn(async () => blobRef),
    canonicalAssetUrl: vi.fn(async (hash: string) => (hash === privateHash ? privateAssetUrl : null)),
  };
  const resolver = new AtprotoAttachmentMediaResolver(mediaClient as never, uploadService as never, { warn: vi.fn(), error: vi.fn() });
  return { resolver, mediaClient, uploadService, ownBytes };
}

const scope = { collection: "app.bsky.feed.post", rkey: "post1" };

describe("attachment digests are checked against the attachment URL", () => {
  it("does not publish the asset an attachment names by hash when that asset is not at the attachment's URL", async () => {
    const { resolver, mediaClient, uploadService, ownBytes } = setup();
    await resolver.resolveAttachmentBlob(
      DID,
      { attachmentId: "a1", mediaType: "image/jpeg", url: "https://evil.example/cat.jpg", sha256: privateHash },
      scope,
    );

    expect(uploadService.ensureRendition).not.toHaveBeenCalledWith(expect.objectContaining({ sha256: privateHash }));
    expect(mediaClient.resolve).toHaveBeenCalledWith("https://evil.example/cat.jpg");
    expect(uploadService.ensureRendition).toHaveBeenCalledWith(expect.objectContaining({ did: DID, bytes: ownBytes }));
    expect(sha256(ownBytes)).not.toBe(privateHash);
  });

  it("uses the canonical asset by hash, without a fetch, when the media store has it at the attachment's URL", async () => {
    const { resolver, mediaClient, uploadService } = setup();
    await resolver.resolveAttachmentBlob(
      DID,
      { attachmentId: "a1", mediaType: "image/jpeg", url: privateAssetUrl, sha256: privateHash },
      scope,
    );

    expect(uploadService.ensureRendition).toHaveBeenCalledWith({ did: DID, profile: "post-image", sha256: privateHash, mimeType: "image/jpeg" });
    expect(mediaClient.resolve).not.toHaveBeenCalled();
  });
});
