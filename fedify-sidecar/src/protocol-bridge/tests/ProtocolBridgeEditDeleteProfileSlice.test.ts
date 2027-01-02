import { describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { buildCanonicalIntentId } from "../idempotency/CanonicalIntentIdBuilder.js";
import type { ProjectionContext, TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import { deriveArticleTeaserRkey } from "../projectors/atproto/post-shared.js";

const NOTE_AP_URI = "https://example.com/notes/1";
const NOTE_AT_URI = "at://did:plc:alice/app.bsky.feed.post/3kpost";
const ARTICLE_AP_URI = "https://example.com/articles/1";
const ARTICLE_AT_URI = "at://did:plc:alice/site.standard.document/3karticle";
const ARTICLE_TEASER_AT_URI = "at://did:plc:alice/app.bsky.feed.post/3kteaser";

const translationContext: TranslationContext = {
  now: () => new Date("2026-04-03T10:00:00.000Z"),
  resolveActorRef: async (ref: CanonicalActorRef) => ({
    canonicalAccountId: ref.canonicalAccountId ?? "acct:alice",
    did: ref.did ?? "did:plc:alice",
    activityPubActorUri: ref.activityPubActorUri ?? "https://example.com/users/alice",
    handle: ref.handle ?? "alice.example.com",
    webId: ref.webId ?? "https://example.com/alice/profile/card#me",
  }),
  resolveObjectRef: async (ref: CanonicalObjectRef) => {
    if (
      ref.canonicalObjectId === NOTE_AP_URI ||
      ref.activityPubObjectId === NOTE_AP_URI ||
      ref.atUri === NOTE_AT_URI
    ) {
      return {
        canonicalObjectId: NOTE_AP_URI,
        atUri: NOTE_AT_URI,
        cid: "bafy-note-1",
        activityPubObjectId: NOTE_AP_URI,
        canonicalUrl: NOTE_AP_URI,
      };
    }

    if (
      ref.canonicalObjectId === ARTICLE_AP_URI ||
      ref.activityPubObjectId === ARTICLE_AP_URI ||
      ref.atUri === ARTICLE_AT_URI
    ) {
      return {
        canonicalObjectId: ARTICLE_AP_URI,
        atUri: ARTICLE_AT_URI,
        cid: "bafy-article-1",
        activityPubObjectId: ARTICLE_AP_URI,
        canonicalUrl: ARTICLE_AP_URI,
      };
    }

    if (ref.canonicalObjectId === `${ARTICLE_AP_URI}::teaser`) {
      return {
        canonicalObjectId: `${ARTICLE_AP_URI}::teaser`,
        atUri: ARTICLE_TEASER_AT_URI,
        cid: "bafy-teaser-1",
        canonicalUrl: ARTICLE_AP_URI,
      };
    }

    return {
      canonicalObjectId: ref.canonicalObjectId,
      atUri: ref.atUri ?? null,
      cid: ref.cid ?? null,
      activityPubObjectId: ref.activityPubObjectId ?? null,
      canonicalUrl: ref.canonicalUrl ?? null,
    };
  },
  resolveBlobUrl: async (did: string, cid: string) =>
    `https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`,
};

const projectionContext: ProjectionContext = {
  ...translationContext,
  buildIntentId: buildCanonicalIntentId,
};

const projectionContextWithoutTeaserAlias: ProjectionContext = {
  ...projectionContext,
  resolveObjectRef: async (ref: CanonicalObjectRef) => {
    if (ref.canonicalObjectId === `${ARTICLE_AP_URI}::teaser`) {
      return {
        canonicalObjectId: `${ARTICLE_AP_URI}::teaser`,
        atUri: null,
        cid: null,
        canonicalUrl: ARTICLE_AP_URI,
      };
    }
    return projectionContext.resolveObjectRef(ref);
  },
};

describe("protocol bridge edit/delete/profile slice", () => {
  it("translates AP Update(Note) to a canonical edit and projects to AT putRecord", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const intent = await translator.translate(
      {
        id: "https://example.com/activities/update-note-1",
        type: "Update",
        actor: "https://example.com/users/alice",
        object: {
          id: NOTE_AP_URI,
          type: "Note",
          updated: "2026-04-03T12:00:00.000Z",
          content: "<p>Edited note body #edit</p>",
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostEdit");
    if (!intent || intent.kind !== "PostEdit") return;

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands).toEqual([
      expect.objectContaining({
        kind: "updateRecord",
        collection: "app.bsky.feed.post",
        repoDid: "did:plc:alice",
        rkey: "3kpost",
        canonicalRefIdHint: NOTE_AP_URI,
      }),
    ]);
  });

  it("translates AP Delete(Article) to AT deletes for both the document and teaser", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const intent = await translator.translate(
      {
        id: "https://example.com/activities/delete-article-1",
        type: "Delete",
        actor: "https://example.com/users/alice",
        object: {
          id: ARTICLE_AP_URI,
          type: "Article",
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostDelete");
    if (!intent || intent.kind !== "PostDelete") return;

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands.map((command) => `${command.collection}:${command.rkey}`)).toEqual([
      "site.standard.document:3karticle",
      "app.bsky.feed.post:3kteaser",
    ]);
  });

  it("derives the AT article teaser update target when the teaser alias is missing", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const intent = await translator.translate(
      {
        id: "https://example.com/activities/update-article-1",
        type: "Update",
        actor: "https://example.com/users/alice",
        object: {
          id: ARTICLE_AP_URI,
          type: "Article",
          updated: "2026-04-03T12:30:00.000Z",
          name: "Updated article",
          summary: "Updated summary",
          url: ARTICLE_AP_URI,
          content: "<p>Updated article body</p>",
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostEdit");
    if (!intent || intent.kind !== "PostEdit") return;

    const projected = await projector.project(intent, projectionContextWithoutTeaserAlias);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands.map((command) => `${command.collection}:${command.rkey}`)).toEqual([
      "site.standard.document:3karticle",
      `app.bsky.feed.post:${deriveArticleTeaserRkey("3karticle")}`,
    ]);
    expect(projected.warnings.some((warning) => warning.code === "AT_ARTICLE_TEASER_UPDATE_SKIPPED")).toBe(false);
  });

  it("derives the AT article teaser delete target when the teaser alias is missing", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const intent = await translator.translate(
      {
        id: "https://example.com/activities/delete-article-fallback-1",
        type: "Delete",
        actor: "https://example.com/users/alice",
        object: {
          id: ARTICLE_AP_URI,
          type: "Article",
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostDelete");
    if (!intent || intent.kind !== "PostDelete") return;

    const projected = await projector.project(intent, projectionContextWithoutTeaserAlias);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands.map((command) => `${command.collection}:${command.rkey}`)).toEqual([
      "site.standard.document:3karticle",
      `app.bsky.feed.post:${deriveArticleTeaserRkey("3karticle")}`,
    ]);
    expect(projected.warnings.some((warning) => warning.code === "AT_ARTICLE_TEASER_DELETE_SKIPPED")).toBe(false);
  });

  it("translates AT profile updates to canonical profile intents and AP Update(Person)", async () => {
    const translator = new AtprotoToCanonicalTranslator();
    const projector = new CanonicalToActivityPubProjector();

    const intent = await translator.translate(
      {
        repoDid: "did:plc:alice",
        uri: "at://did:plc:alice/app.bsky.actor.profile/self",
        rkey: "self",
        operation: "update",
        record: {
          $type: "app.bsky.actor.profile",
          displayName: "Alice Example",
          description: "Bridge profile bio",
          avatar: {
            $type: "blob",
            ref: { $link: "bafy-avatar" },
            mimeType: "image/png",
            size: 1234,
          },
          banner: {
            $type: "blob",
            ref: { $link: "bafy-banner" },
            mimeType: "image/jpeg",
            size: 5678,
          },
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("ProfileUpdate");
    if (!intent || intent.kind !== "ProfileUpdate") return;

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands[0]?.activity).toEqual(
      expect.objectContaining({
        type: "Update",
        actor: "https://example.com/users/alice",
        object: expect.objectContaining({
          type: "Person",
          name: "Alice Example",
          icon: expect.objectContaining({
            type: "Image",
            mediaType: "image/png",
            url: "https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aalice&cid=bafy-avatar",
          }),
          image: expect.objectContaining({
            type: "Image",
            mediaType: "image/jpeg",
            url: "https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aalice&cid=bafy-banner",
          }),
        }),
      }),
    );
  });

  it("projects AP profile avatar and banner into bridged AT profile media descriptors", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const intent = await translator.translate(
      {
        id: "https://example.com/activities/update-profile-media-1",
        type: "Update",
        actor: "https://example.com/users/alice",
        object: {
          id: "https://example.com/users/alice",
          type: "Person",
          name: "Alice Example",
          summary: "<p>Updated bio</p>",
          icon: {
            type: "Image",
            url: "https://cdn.example.com/avatar.png",
            mediaType: "image/png",
            width: 256,
            height: 256,
          },
          image: {
            type: "Image",
            url: "https://cdn.example.com/banner.jpg",
            mediaType: "image/jpeg",
            width: 1500,
            height: 500,
          },
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("ProfileUpdate");
    if (!intent || intent.kind !== "ProfileUpdate") return;

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands[0]).toEqual(
      expect.objectContaining({
        kind: "updateRecord",
        collection: "app.bsky.actor.profile",
        record: expect.objectContaining({
          _bridgeProfileMedia: {
            avatar: expect.objectContaining({
              role: "avatar",
              sourceUrl: "https://cdn.example.com/avatar.png",
              mimeType: "image/png",
            }),
            banner: expect.objectContaining({
              role: "banner",
              sourceUrl: "https://cdn.example.com/banner.jpg",
              mimeType: "image/jpeg",
            }),
          },
        }),
      }),
    );
  });

  it("translates AT post delete envelopes to AP Delete activities", async () => {
    const translator = new AtprotoToCanonicalTranslator();
    const projector = new CanonicalToActivityPubProjector();

    const intent = await translator.translate(
      {
        repoDid: "did:plc:alice",
        uri: NOTE_AT_URI,
        rkey: "3kpost",
        collection: "app.bsky.feed.post",
        canonicalRefId: NOTE_AP_URI,
        operation: "delete",
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostDelete");
    if (!intent || intent.kind !== "PostDelete") return;

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;

    expect(projected.commands[0]?.activity).toEqual(
      expect.objectContaining({
        type: "Delete",
        object: NOTE_AP_URI,
      }),
    );
  });
  it("keeps the original publish time as createdAt on an AP edit and carries the edit time as editedAt", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const intent = await translator.translate(
      {
        id: "https://example.com/activities/update-note-times",
        type: "Update",
        actor: "https://example.com/users/alice",
        object: {
          id: NOTE_AP_URI,
          type: "Note",
          published: "2026-04-01T09:00:00.000Z",
          updated: "2026-04-03T12:00:00.000Z",
          content: "<p>Edited later</p>",
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostEdit");
    if (!intent || intent.kind !== "PostEdit") return;
    expect(intent.createdAt).toBe("2026-04-01T09:00:00.000Z");
    expect(intent.editedAt).toBe("2026-04-03T12:00:00.000Z");

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;
    expect(projected.commands[0]?.record).toMatchObject({ createdAt: "2026-04-01T09:00:00.000Z" });
  });

  it("sends an ATProto edit to ActivityPub with the original time as published and the edit time as updated", async () => {
    const translator = new AtprotoToCanonicalTranslator();
    const projector = new CanonicalToActivityPubProjector();

    const intent = await translator.translate(
      {
        seq: 42,
        eventType: "#commit",
        did: "did:plc:alice",
        verifiedAt: "2026-04-03T12:05:00.000Z",
        commit: {
          operation: "update",
          collection: "app.bsky.feed.post",
          rkey: "3kpost",
          cid: "bafy-note-edited",
          record: {
            $type: "app.bsky.feed.post",
            text: "Edited on Bluesky",
            createdAt: "2026-04-01T09:00:00.000Z",
          },
        },
      },
      translationContext,
    );

    expect(intent?.kind).toBe("PostEdit");
    if (!intent || intent.kind !== "PostEdit") return;
    expect(intent.createdAt).toBe("2026-04-01T09:00:00.000Z");
    expect(intent.editedAt).toBe("2026-04-03T12:05:00.000Z");

    const projected = await projector.project(intent, projectionContext);
    expect(projected.kind).toBe("success");
    if (projected.kind !== "success") return;
    const activity = projected.commands[0]?.activity as Record<string, unknown>;
    expect(activity["type"]).toBe("Update");
    expect(activity["published"]).toBe("2026-04-03T12:05:00.000Z");
    expect(activity["object"]).toMatchObject({
      published: "2026-04-01T09:00:00.000Z",
      updated: "2026-04-03T12:05:00.000Z",
    });
  });
  it("names the thread's top post as the ATProto reply root for a deeper reply", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const projector = new CanonicalToAtprotoProjector();

    const translated = await translator.translate(
      {
        id: "https://example.com/activities/create-deep-reply",
        type: "Create",
        actor: "https://example.com/users/alice",
        object: {
          id: "https://example.com/notes/deep-reply",
          type: "Note",
          published: "2026-04-03T12:00:00.000Z",
          inReplyTo: NOTE_AP_URI,
          content: "<p>Deep reply</p>",
          to: ["https://www.w3.org/ns/activitystreams#Public"],
        },
      },
      translationContext,
    );
    expect(translated?.kind).toBe("PostCreate");
    if (!translated || translated.kind !== "PostCreate") return;

    const rootRef = {
      canonicalObjectId: "https://example.com/notes/thread-top",
      atUri: "at://did:plc:bob/app.bsky.feed.post/3ktop",
      cid: "bafy-top",
    };
    for (const [replyRoot, expectedRoot] of [
      [rootRef, { uri: rootRef.atUri, cid: rootRef.cid }],
      // No ATProto record known for the top post: the parent stands in as the root.
      [{ canonicalObjectId: "https://example.com/notes/thread-top" }, { uri: NOTE_AT_URI, cid: "bafy-note-1" }],
    ] as const) {
      const projected = await projector.project({ ...translated, replyRoot }, projectionContext);
      expect(projected.kind).toBe("success");
      if (projected.kind !== "success") return;
      const post = projected.commands.find((command) => command.collection === "app.bsky.feed.post");
      expect(post?.record?.["reply"]).toEqual({
        root: expectedRoot,
        parent: { uri: NOTE_AT_URI, cid: "bafy-note-1" },
      });
    }
  });
});
