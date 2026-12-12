/**
 * GIFs published as video keep their GIF presentation on both protocols.
 * Bluesky: app.bsky.embed.video `presentation: "gif"` (autoplay muted, no
 * sound or time controls). ActivityPub: `presentation: "gif"` on the Video
 * attachment (our own apps and pods read it; Mastodon shows any silent video
 * as "gifv"). Before: the flag did not exist, so a GIF became a plain video.
 */
import { describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { ProjectionContext, TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { buildCanonicalIntentId } from "../idempotency/CanonicalIntentIdBuilder.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { buildAttachments } from "../activitypub/translators/shared.js";
import { buildVideoEmbedFromAttachments } from "../projectors/atproto/post-shared.js";

const translationContext: TranslationContext = {
  now: () => new Date("2026-12-05T10:00:00.000Z"),
  resolveActorRef: async (ref: CanonicalActorRef) => ({
    canonicalAccountId: ref.canonicalAccountId ?? "acct:alice",
    did: ref.did ?? "did:plc:alice",
    activityPubActorUri: ref.activityPubActorUri ?? "https://example.com/users/alice",
    handle: ref.handle ?? "alice.example.com",
    webId: ref.webId ?? "https://example.com/alice/profile/card#me",
  }),
  resolveObjectRef: async (ref: CanonicalObjectRef) => ({
    canonicalObjectId: ref.canonicalObjectId,
    atUri: ref.atUri ?? null,
    cid: ref.cid ?? null,
    activityPubObjectId: ref.activityPubObjectId ?? null,
    canonicalUrl: ref.canonicalUrl ?? null,
  }),
  resolveBlobUrl: async (did: string, cid: string) => `https://cdn.example.com/${did}/${cid}`,
};
const projectionContext: ProjectionContext = { ...translationContext, buildIntentId: buildCanonicalIntentId };

const BLOB_CID = "bafkreid455fptxrxzwyixf7nps3ht255himtakfjne6pt4yxoldgzx6ccy";

describe("GIF presentation", () => {
  it("reads the flag from ActivityPub only on a video, under either spelling", () => {
    const attachments = buildAttachments([
      { type: "Video", mediaType: "video/mp4", url: "https://cdn.example.com/a.mp4", presentation: "gif" },
      { type: "Video", mediaType: "video/mp4", url: "https://cdn.example.com/b.mp4", "apods:presentation": "gif" },
      { type: "Image", mediaType: "image/webp", url: "https://cdn.example.com/c.webp", presentation: "gif" },
      { type: "Video", mediaType: "video/mp4", url: "https://cdn.example.com/d.mp4", presentation: "default" },
      { type: "Video", mediaType: "video/mp4", url: "https://cdn.example.com/e.mp4" },
    ], "https://example.com/notes/1");
    expect(attachments.map((attachment) => attachment.presentation ?? null)).toEqual(["gif", "gif", null, null, null]);
  });

  it("carries a Bluesky GIF video to ActivityPub as a Video marked gif", async () => {
    const intent = await new AtprotoToCanonicalTranslator().translate(
      {
        repoDid: "did:plc:alice",
        uri: "at://did:plc:alice/app.bsky.feed.post/3kgif1",
        rkey: "3kgif1",
        operation: "create",
        record: {
          $type: "app.bsky.feed.post",
          text: "a gif",
          embed: {
            $type: "app.bsky.embed.video",
            video: { $type: "blob", ref: { $link: BLOB_CID }, mimeType: "video/mp4", size: 4096 },
            presentation: "gif",
            aspectRatio: { width: 480, height: 270 },
          },
          createdAt: "2026-12-05T10:00:00.000Z",
        },
      },
      translationContext,
    );
    expect(intent?.kind).toBe("PostCreate");
    if (!intent || intent.kind !== "PostCreate") return;
    expect(intent.content.attachments[0]?.presentation).toBe("gif");

    const projected = await new CanonicalToActivityPubProjector().project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;
    const activity = projected.commands[0]!.activity;
    const object = activity["object"] as Record<string, unknown>;
    expect(object["attachment"]).toEqual([
      expect.objectContaining({ type: "Video", mediaType: "video/mp4", presentation: "gif" }),
    ]);
    // The term is defined, so JSON-LD readers keep it.
    expect(JSON.stringify(activity["@context"])).toContain("http://activitypods.org/ns/core#presentation");
  });

  it("carries an ActivityPub GIF video to Bluesky as a video embed with presentation gif", async () => {
    const intent = await new ActivityPubToCanonicalTranslator().translate(
      {
        id: "https://example.com/activities/gif-1",
        type: "Create",
        actor: "https://example.com/users/alice",
        object: {
          id: "https://example.com/notes/gif-1",
          type: "Note",
          content: "<p>a gif</p>",
          attachment: [
            { type: "Video", mediaType: "video/mp4", url: "https://cdn.example.com/gif.mp4", size: 4096, presentation: "gif", width: 480, height: 270 },
          ],
        },
      },
      translationContext,
    );
    expect(intent?.kind).toBe("PostCreate");
    if (!intent || intent.kind !== "PostCreate") return;

    const projected = await new CanonicalToAtprotoProjector().project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;
    const command = projected.commands[0]!;
    expect(command.attachmentMediaHints).toEqual([expect.objectContaining({ presentation: "gif" })]);

    const writeGateway = {
      createRecord: vi.fn().mockResolvedValue({ uri: "at://did:plc:alice/app.bsky.feed.post/3kgif2", cid: "bafy-post" }),
      putRecord: vi.fn(),
      deleteRecord: vi.fn(),
    };
    const accountResolver = {
      resolveByIdentifier: vi.fn().mockResolvedValue({
        canonicalAccountId: "acct:alice",
        did: "did:plc:alice",
        handle: "alice.example.com",
        atprotoSource: "local",
        atprotoManaged: true,
      }),
    };
    const attachmentMediaResolver = {
      resolveAttachmentBlob: vi.fn().mockResolvedValue({
        $type: "blob",
        ref: { $link: "bafkrei-uploaded-gif" },
        mimeType: "video/mp4",
        size: 4096,
      }),
    };
    await new AtprotoWriteGatewayPort(writeGateway as any, accountResolver as any, { attachmentMediaResolver }).apply([command]);
    expect(writeGateway.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        record: expect.objectContaining({
          embed: expect.objectContaining({ $type: "app.bsky.embed.video", presentation: "gif" }),
        }),
      }),
      expect.anything(),
    );
  });

  it("puts presentation gif on a video embed built from canonical attachments, and nothing on a plain video", () => {
    const base = { attachmentId: "a", mediaType: "video/mp4", blobCid: BLOB_CID, byteSize: 4096 };
    expect(buildVideoEmbedFromAttachments([{ ...base, presentation: "gif" }])?.["presentation"]).toBe("gif");
    expect(buildVideoEmbedFromAttachments([base])).not.toHaveProperty("presentation");
  });
});
