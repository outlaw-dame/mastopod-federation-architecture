import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { ProjectionContext, TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { buildCanonicalIntentId } from "../idempotency/CanonicalIntentIdBuilder.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import { fetchOpenGraph } from "../../utils/opengraph.js";

vi.mock("../../utils/opengraph.js", () => ({
  fetchOpenGraph: vi.fn(),
}));

const mockedFetchOpenGraph = vi.mocked(fetchOpenGraph);

const translationContext: TranslationContext = {
  now: () => new Date("2026-04-03T10:00:00.000Z"),
  resolveActorRef: async (ref: CanonicalActorRef) => ({
    canonicalAccountId: ref.canonicalAccountId ?? "acct:alice",
    did: ref.did ?? "did:plc:alice",
    activityPubActorUri: ref.activityPubActorUri ?? "https://example.com/users/alice",
    handle: ref.handle ?? "alice.example.com",
    webId: ref.webId ?? "https://example.com/alice/profile/card#me",
  }),
  resolveObjectRef: async (ref: CanonicalObjectRef) => ({
    canonicalObjectId: ref.canonicalObjectId,
    atUri: ref.atUri ?? "at://did:plc:alice/app.bsky.feed.post/3knote",
    cid: ref.cid ?? null,
    activityPubObjectId: ref.activityPubObjectId ?? null,
    canonicalUrl: ref.canonicalUrl ?? null,
  }),
};

const projectionContext: ProjectionContext = {
  ...translationContext,
  buildIntentId: buildCanonicalIntentId,
};

describe("note link preview parity", () => {
  beforeEach(() => {
    mockedFetchOpenGraph.mockReset();
  });

  it("translates AP notes with explicit links into canonical link previews and AT card embeds", async () => {
    mockedFetchOpenGraph.mockResolvedValue({
      uri: "https://example.com/page",
      title: "Example Page",
      description: "Example description",
      thumbUrl: "https://cdn.example.com/page-card.png",
    });

    const translator = new ActivityPubToCanonicalTranslator();
    const intent = await translator.translate(
      {
        id: "https://example.com/activities/note-create-1",
        type: "Create",
        actor: "https://example.com/users/alice",
        object: {
          id: "https://example.com/notes/1",
          type: "Note",
          content: "<p>Check https://example.com/page for more.</p>",
        },
      },
      translationContext,
    );

    expect(mockedFetchOpenGraph).toHaveBeenCalledWith("https://example.com/page");
    expect(intent?.kind).toBe("PostCreate");
    if (!intent || intent.kind !== "PostCreate") {
      return;
    }

    expect(intent.content.kind).toBe("note");
    expect(intent.content.linkPreview).toEqual({
      uri: "https://example.com/page",
      title: "Example Page",
      description: "Example description",
      thumbUrl: "https://cdn.example.com/page-card.png",
    });

    const projector = new CanonicalToAtprotoProjector();
    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") {
      return;
    }

    expect(projected.commands).toHaveLength(1);
    expect(projected.commands[0]?.linkPreviewThumbUrlHint).toBe("https://cdn.example.com/page-card.png");
    expect(projected.commands[0]?.record).toEqual(
      expect.objectContaining({
        embed: {
          $type: "app.bsky.embed.external",
          external: {
            uri: "https://example.com/page",
            title: "Example Page",
            description: "Example description",
          },
        },
      }),
    );
  });

  it("prefers an attached Link href over inline body links for AP note preview selection", async () => {
    mockedFetchOpenGraph.mockResolvedValue({
      uri: "https://example.com/attached-card",
      title: "Attached Card",
      description: "Attached card description",
      thumbUrl: "https://cdn.example.com/attached-card.png",
    });

    const translator = new ActivityPubToCanonicalTranslator();
    const intent = await translator.translate(
      {
        id: "https://example.com/activities/note-create-2",
        type: "Create",
        actor: "https://example.com/users/alice",
        object: {
          id: "https://example.com/notes/2",
          type: "Note",
          content: "<p>Inline https://example.com/inline-link should not win.</p>",
          attachment: {
            type: "Link",
            href: "https://example.com/attached-card",
          },
        },
      },
      translationContext,
    );

    expect(mockedFetchOpenGraph).toHaveBeenCalledWith("https://example.com/attached-card");
    expect(intent?.kind).toBe("PostCreate");
    if (!intent || intent.kind !== "PostCreate") {
      return;
    }

    expect(intent.content.attachments).toEqual([]);
    expect(intent.content.linkPreview).toEqual({
      uri: "https://example.com/attached-card",
      title: "Attached Card",
      description: "Attached card description",
      thumbUrl: "https://cdn.example.com/attached-card.png",
    });
  });

  it("consumes publisher-provided attached Link preview data without fetching OpenGraph", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const intent = await translator.translate(
      {
        id: "https://example.com/activities/note-create-3",
        type: "Create",
        actor: "https://example.com/users/alice",
        object: {
          id: "https://example.com/notes/3",
          type: "Note",
          content: "<p>Publisher-specified card.</p>",
          attachment: {
            type: "Link",
            href: "https://example.com/publisher-card",
            preview: {
              type: "Article",
              name: "Publisher Card",
              summary: "Publisher-supplied preview",
              image: {
                type: "Image",
                url: "https://cdn.example.com/publisher-card.png",
              },
              attributedTo: {
                type: "Person",
                name: "Publisher Author",
                url: "https://example.com/authors/publisher",
              },
            },
          },
        },
      },
      translationContext,
    );

    expect(mockedFetchOpenGraph).not.toHaveBeenCalled();
    expect(intent?.kind).toBe("PostCreate");
    if (!intent || intent.kind !== "PostCreate") {
      return;
    }

    expect(intent.content.attachments).toEqual([]);
    expect(intent.content.linkPreview).toEqual({
      uri: "https://example.com/publisher-card",
      title: "Publisher Card",
      description: "Publisher-supplied preview",
      thumbUrl: "https://cdn.example.com/publisher-card.png",
      authorName: "Publisher Author",
      authorUrl: "https://example.com/authors/publisher",
    });
  });

  it("preserves note link previews through AT commit replay, from the card the record carries", async () => {
    mockedFetchOpenGraph.mockReset();
    const resolveBlobUrl = vi.fn(async (did: string, cid: string) => `https://cdn.example.com/${did}/${cid}`);

    const translator = new AtprotoToCanonicalTranslator();
    const intent = await translator.translate(
      {
        repoDid: "did:plc:alice",
        uri: "at://did:plc:alice/app.bsky.feed.post/3knote",
        rkey: "3knote",
        operation: "update",
        record: {
          $type: "app.bsky.feed.post",
          text: "Check https://example.com/page for more.",
          facets: [
            {
              index: { byteStart: 6, byteEnd: 30 },
              features: [
                {
                  $type: "app.bsky.richtext.facet#link",
                  uri: "https://example.com/page",
                },
              ],
            },
          ],
          createdAt: "2026-04-03T10:00:00.000Z",
          embed: {
            $type: "app.bsky.embed.external",
            external: {
              uri: "https://example.com/page",
              title: "Example Page",
              description: "Example description",
              thumb: {
                $type: "blob",
                ref: { $link: "bafkrei-note-thumb" },
                mimeType: "image/png",
                size: 1024,
              },
            },
          },
        },
      },
      { ...translationContext, resolveBlobUrl },
    );

    // The author's client built the card: nothing is fetched again.
    expect(mockedFetchOpenGraph).not.toHaveBeenCalled();
    expect(resolveBlobUrl).toHaveBeenCalledWith("did:plc:alice", "bafkrei-note-thumb");
    expect(intent?.kind).toBe("PostEdit");
    if (!intent || intent.kind !== "PostEdit") {
      return;
    }

    expect(intent.content.linkPreview).toEqual({
      uri: "https://example.com/page",
      title: "Example Page",
      description: "Example description",
      thumbUrl: "https://cdn.example.com/did:plc:alice/bafkrei-note-thumb",
    });
  });

  it("reads a card inside a quote with media, cleans its text, and never fetches for observed posts", async () => {
    mockedFetchOpenGraph.mockReset();
    const translator = new AtprotoToCanonicalTranslator();
    const record = (embed: unknown) => ({
      repoDid: "did:plc:alice",
      uri: "at://did:plc:alice/app.bsky.feed.post/3kq",
      rkey: "3kq",
      operation: "create",
      record: {
        $type: "app.bsky.feed.post",
        text: "Look https://example.com/a",
        facets: [{ index: { byteStart: 5, byteEnd: 26 }, features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://example.com/a" }] }],
        createdAt: "2026-04-03T10:00:00.000Z",
        ...(embed ? { embed } : {}),
      },
    });

    const quoted = await translator.translate(record({
      $type: "app.bsky.embed.recordWithMedia",
      record: { $type: "app.bsky.embed.record", record: { uri: "at://did:plc:bob/app.bsky.feed.post/1", cid: "bafyquoted" } },
      media: {
        $type: "app.bsky.embed.external",
        external: { uri: "javascript:alert(1)", title: "x", description: "" },
      },
    }), translationContext);
    // The javascript: card is dropped; a post by our own account may then build one itself.
    expect(quoted && "content" in quoted ? quoted.content.linkPreview : undefined).toBeNull();
    expect(mockedFetchOpenGraph).toHaveBeenCalledWith("https://example.com/a");

    mockedFetchOpenGraph.mockReset();
    const card = await translator.translate(record({
      $type: "app.bsky.embed.recordWithMedia",
      record: { $type: "app.bsky.embed.record", record: { uri: "at://did:plc:bob/app.bsky.feed.post/1", cid: "bafyquoted" } },
      media: {
        $type: "app.bsky.embed.external",
        external: { uri: "https://example.com/a", title: "Pay \u202Emoc.knab\u202C\u0007", description: "d" },
      },
    }), translationContext);
    expect(card && "content" in card ? card.content.linkPreview : undefined).toEqual({
      uri: "https://example.com/a", title: "Pay moc.knab", description: "d", thumbUrl: null,
    });
    expect(mockedFetchOpenGraph).not.toHaveBeenCalled();

    const observed = await translator.translate(record(undefined), { ...translationContext, fetchLinkPreviews: false });
    expect(observed && "content" in observed ? observed.content.linkPreview : undefined).toBeNull();
    expect(mockedFetchOpenGraph).not.toHaveBeenCalled();
  });
});
