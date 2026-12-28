/**
 * A video's captions on both networks. ActivityPub: PeerTube's `subtitleLanguage`, with a WebVTT file. Bluesky:
 * app.bsky.embed.video `captions`, with the file as a blob. Before: neither was read or written.
 */
import { describe, expect, it, vi } from "vitest";
import { DefaultAtBlobUploadService } from "../../at-adapter/blob/AtBlobUploadService.js";
import { buildAttachments } from "../activitypub/translators/shared.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { AtprotoWriteGatewayPort } from "../adapters/AtprotoWriteGatewayPort.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import { canonicalAttachmentsToApAttachments } from "../projectors/activitypub/PostCreateToApProjector.js";
import { toAttachmentMediaHints } from "../projectors/atproto/post-shared.js";
import { AtprotoAttachmentMediaResolver } from "../runtime/AtprotoAttachmentMediaResolver.js";
import type { AtProjectionCommand, TranslationContext } from "../ports/ProtocolBridgePorts.js";

const CID = "bafkreid455fptxrxzwyixf7nps3ht255himtakfjne6pt4yxoldgzx6ccy";
const VTT_CID = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const link = (href: string) => ({ type: "Link", mediaType: "text/vtt", href });
const video = (subtitleLanguage: unknown) => ({ type: "Video", mediaType: "video/mp4", url: "https://pod.example/a.mp4", subtitleLanguage });

describe("captions from the fediverse", () => {
  it("reads PeerTube's shape, one file for each language", () => {
    const [attachment] = buildAttachments([video([
      { identifier: "en", name: "English", automaticallyGenerated: true, url: [{ type: "Link", mediaType: "application/x-mpegURL", href: "https://pod.example/en.m3u8" }, link("https://pod.example/en.vtt")] },
      { identifier: "en", url: link("https://pod.example/second.vtt") },
      { identifier: "pt_br", url: "https://pod.example/pt.vtt", automaticallyGenerated: "false" },
      { identifier: "not a language", url: link("https://pod.example/x.vtt") },
      { identifier: "de", url: link("javascript:alert(1)") },
      { identifier: "fr", url: link("https://user:pass@pod.example/fr.vtt") },
      null,
    ])], "https://pod.example/notes/1");
    expect(attachment?.captions).toEqual([
      { language: "en", url: "https://pod.example/en.vtt", automatic: true },
      { language: "pt-BR", url: "https://pod.example/pt.vtt" },
    ]);
  });

  it("leaves a picture and a video without captions as they were", () => {
    const [plain, picture] = buildAttachments([video(undefined), { type: "Image", mediaType: "image/png", url: "https://pod.example/a.png", subtitleLanguage: [{ identifier: "en", url: link("https://pod.example/en.vtt") }] }], "https://pod.example/notes/1");
    expect(plain).not.toHaveProperty("captions");
    expect(picture).not.toHaveProperty("captions");
  });

  it("writes the same shape back", () => {
    const attachments = buildAttachments([video({ identifier: "en", automaticallyGenerated: true, url: link("https://pod.example/en.vtt") })], "https://pod.example/notes/1");
    expect(canonicalAttachmentsToApAttachments(attachments)[0]?.["subtitleLanguage"]).toEqual([
      { identifier: "en", name: "English", automaticallyGenerated: true, url: link("https://pod.example/en.vtt") },
    ]);
  });
});

describe("captions on Bluesky", () => {
  const attachments = buildAttachments([video([{ identifier: "en", url: link("https://pod.example/en.vtt") }, { identifier: "fr", url: link("https://pod.example/fr.vtt") }])], "https://pod.example/notes/1");
  const command: AtProjectionCommand = {
    kind: "createRecord", collection: "app.bsky.feed.post", repoDid: "did:plc:alice", rkey: "3lbq5zxk2c22a",
    record: { $type: "app.bsky.feed.post", text: "Hi", createdAt: "2026-12-27T10:00:00.000Z" },
    attachmentMediaHints: toAttachmentMediaHints(attachments),
  };
  const blob = (cid: string, mimeType: string) => ({ $type: "blob", ref: { $link: cid }, mimeType, size: 100 });
  const send = async (resolveCaptionsBlob: (did: string, url: string) => Promise<unknown>) => {
    const createRecord = vi.fn(async (_request: { record: Record<string, unknown> }) => ({ uri: "at://did:plc:alice/app.bsky.feed.post/3lbq5zxk2c22a", cid: CID }));
    const port = new AtprotoWriteGatewayPort(
      { createRecord } as never,
      { resolveByIdentifier: vi.fn(async () => ({ canonicalAccountId: "acct:alice", did: "did:plc:alice", handle: "alice.example.com", atprotoSource: "local", atprotoManaged: true })) } as never,
      { attachmentMediaResolver: { resolveAttachmentBlob: async () => blob(CID, "video/mp4"), resolveCaptionsBlob } },
    );
    await port.apply([command]);
    return createRecord.mock.calls[0]![0].record["embed"] as Record<string, unknown>;
  };

  it("puts each file in the video's embed", async () => {
    const embed = await send(async () => blob(VTT_CID, "text/vtt"));
    expect(embed["captions"]).toEqual([{ lang: "en", file: blob(VTT_CID, "text/vtt") }, { lang: "fr", file: blob(VTT_CID, "text/vtt") }]);
  });

  it("sends the video without captions that can't be used", async () => {
    const embed = await send(async (_did, url) => {
      if (url.endsWith("fr.vtt")) throw new Error("unreadable");
      return null;
    });
    expect(embed["$type"]).toBe("app.bsky.embed.video");
    expect(embed).not.toHaveProperty("captions");
  });

  describe("after an edit", () => {
    const old = { lang: "en", file: blob("bafkreioldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldoldo", "text/vtt") };
    const gone = { ...old, lang: "de" };
    const edit = async (media: Record<string, unknown>[], resolveCaptionsBlob: (did: string, url: string) => Promise<unknown>, quote = false) => {
      const stored = { $type: "app.bsky.embed.video", video: blob(CID, "video/mp4"), captions: [old, gone] };
      const record = { $type: "app.bsky.embed.record", record: { uri: "at://did:plc:bob/app.bsky.feed.post/3lbq5zxk2c22b", cid: CID } };
      const putRecord = vi.fn(async (_request: { record: Record<string, unknown> }) => ({ uri: "at://did:plc:alice/app.bsky.feed.post/3lbq5zxk2c22a", cid: CID }));
      const resolveAttachmentBlob = vi.fn();
      const port = new AtprotoWriteGatewayPort(
        { putRecord } as never,
        { resolveByIdentifier: vi.fn(async () => ({ canonicalAccountId: "acct:alice", did: "did:plc:alice", handle: "alice.example.com", atprotoSource: "local", atprotoManaged: true })) } as never,
        {
          attachmentMediaResolver: { resolveAttachmentBlob, resolveCaptionsBlob },
          recordReader: { getRecord: async () => ({ cid: CID, value: { ...command.record, embed: quote ? { $type: "app.bsky.embed.recordWithMedia", media: stored, record } : stored } }) } as never,
        },
      );
      await port.apply([{
        ...command, kind: "updateRecord", record: { ...command.record, text: "Edited", ...(quote ? { embed: record } : {}) },
        attachmentMediaHints: toAttachmentMediaHints(buildAttachments([video(media)], "https://pod.example/notes/1")),
      } as AtProjectionCommand]);
      // The video itself is not uploaded again.
      expect(resolveAttachmentBlob).not.toHaveBeenCalled();
      const embed = putRecord.mock.calls[0]![0].record["embed"] as Record<string, unknown>;
      return (quote ? embed["media"] : embed) as Record<string, unknown>;
    };
    const [en, fr] = ["en", "fr"].map((identifier) => ({ identifier, url: link(`https://pod.example/${identifier}.vtt`) }));

    it("has the captions as they are now, and not the ones taken away", async () => {
      const now = [{ lang: "en", file: blob(VTT_CID, "text/vtt") }, { lang: "fr", file: blob(VTT_CID, "text/vtt") }];
      expect((await edit([en!, fr!], async () => blob(VTT_CID, "text/vtt")))["captions"]).toEqual(now);
      expect((await edit([en!, fr!], async () => blob(VTT_CID, "text/vtt"), true))["captions"]).toEqual(now);
      expect(await edit([], async () => blob(VTT_CID, "text/vtt"))).not.toHaveProperty("captions");
    });

    it("keeps the earlier file where the new one can't be used", async () => {
      expect((await edit([en!, fr!], async () => null))["captions"]).toEqual([old]);
    });
  });

  it("tries again later when the Pod can't answer now", async () => {
    await expect(send(async () => { throw new ProtocolBridgeAdapterError("AP_BRIDGE_MEDIA_TRANSIENT", "busy", 503, true); })).rejects.toThrow("busy");
  });

  it("reads them from a post made in the Bluesky app", async () => {
    const context: TranslationContext = {
      now: () => new Date("2026-12-27T10:00:00.000Z"),
      resolveActorRef: async (ref) => ({ ...ref, canonicalAccountId: "acct:alice", did: "did:plc:alice" }),
      resolveObjectRef: async (ref) => ref,
      resolveBlobUrl: async (did, cid) => `https://cdn.example.com/${did}/${cid}`,
    };
    const intent = await new AtprotoToCanonicalTranslator().translate({
      repoDid: "did:plc:alice", uri: "at://did:plc:alice/app.bsky.feed.post/3kcaptions2", rkey: "3kcaptions2", canonicalAccountId: "acct:alice", operation: "create",
      record: {
        $type: "app.bsky.feed.post", text: "Hi", createdAt: "2026-12-27T10:00:00.000Z",
        embed: { $type: "app.bsky.embed.video", video: blob(CID, "video/mp4"), captions: [{ lang: "en", file: blob(VTT_CID, "text/vtt") }, { lang: "de", file: blob(CID, "image/png") }] },
      },
    } as never, context);
    expect(intent?.kind === "PostCreate" ? intent.content.attachments[0]?.captions : null).toEqual([
      { language: "en", url: `https://cdn.example.com/did:plc:alice/${VTT_CID}` },
    ]);
  });
});

describe("a captions file as a blob", () => {
  const putBlob = vi.fn(async (did: string, bytes: Uint8Array, mimeType: string) => ({ did, cid: VTT_CID, mimeType, size: bytes.byteLength }));
  const uploads = new DefaultAtBlobUploadService({ putBlob } as never, { toAtBlobRef: (meta: unknown) => meta } as never);
  const text = (value: string) => new TextEncoder().encode(value);

  it("takes WebVTT within the lexicon's limit and nothing else", async () => {
    expect(await uploads.ensureCaptions("did:plc:alice", text("WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n"))).toMatchObject({ mimeType: "text/vtt" });
    expect(await uploads.ensureCaptions("did:plc:alice", text("\uFEFFWEBVTT\n"))).toMatchObject({ mimeType: "text/vtt" });
    expect(await uploads.ensureCaptions("did:plc:alice", text("<html>"))).toBeNull();
    expect(await uploads.ensureCaptions("did:plc:alice", text("WEBVTTX"))).toBeNull();
    expect(await uploads.ensureCaptions("did:plc:alice", new Uint8Array([...text("WEBVTT\n"), 0xff]))).toBeNull();
    expect(await uploads.ensureCaptions("did:plc:alice", text(`WEBVTT\n${"a".repeat(20_000)}`))).toBeNull();
  });

  it("is read from the Pod only as a captions file", async () => {
    const resolver = (mimeType: string) => new AtprotoAttachmentMediaResolver({ resolve: async () => ({ mimeType, bytes: text("WEBVTT\n") }) } as never, uploads);
    expect(await resolver("text/vtt").resolveCaptionsBlob("did:plc:alice", "https://pod.example/en.vtt")).toMatchObject({ mimeType: "text/vtt" });
    expect(await resolver("video/mp4").resolveCaptionsBlob("did:plc:alice", "https://pod.example/en.vtt")).toBeNull();
  });
});
