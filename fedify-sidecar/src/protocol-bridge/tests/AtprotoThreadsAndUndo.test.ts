import { describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { ProjectionContext } from "../ports/ProtocolBridgePorts.js";
import { PostCreateToAtProjector } from "../projectors/atproto/PostCreateToAtProjector.js";
import { PostEditToAtProjector } from "../projectors/atproto/PostEditToAtProjector.js";
import { FollowAddToAtProjector } from "../projectors/atproto/FollowAddToAtProjector.js";
import { FollowRemoveToAtProjector } from "../projectors/atproto/FollowRemoveToAtProjector.js";
import { ReactionAddToAtProjector } from "../projectors/atproto/ReactionAddToAtProjector.js";
import { ShareAddToAtProjector } from "../projectors/atproto/ShareAddToAtProjector.js";
import { TID_PATTERN, deriveSocialRkey } from "../projectors/atproto/social-shared.js";
import { FollowAddToApProjector } from "../projectors/activitypub/FollowAddToApProjector.js";
import { FollowRemoveToApProjector } from "../projectors/activitypub/FollowRemoveToApProjector.js";
import { ProtocolBridgeRuntime } from "../runtime/ProtocolBridgeRuntime.js";
import { InMemoryAtSubjectIndex } from "../runtime/AtSubjectIndex.js";

const ALICE_DID = "did:plc:alice";
const BOB_DID = "did:plc:bob";
const ROOT_AT = "at://did:plc:bob/app.bsky.feed.post/3kroot";
const PARENT_AT = "at://did:plc:carol/app.bsky.feed.post/3kparent";

function postIntent(kind: "PostCreate" | "PostEdit", extra: Record<string, unknown>): any {
  return {
    kind,
    canonicalIntentId: `intent-${kind}`,
    sourceProtocol: "activitypub",
    sourceEventId: "https://pods.example/alice/notes/reply",
    sourceAccountRef: { canonicalAccountId: "alice" },
    createdAt: "2026-12-17T18:00:00.000Z",
    observedAt: "2026-12-17T18:00:00.000Z",
    visibility: "public",
    provenance: { originProtocol: "activitypub", originEventId: "evt", projectionMode: "native" },
    warnings: [],
    object: {
      canonicalObjectId: "https://pods.example/alice/notes/reply",
      atUri: kind === "PostEdit" ? `at://${ALICE_DID}/app.bsky.feed.post/3kreply` : null,
    },
    content: { kind: "note", plaintext: "agreed", blocks: [], facets: [], attachments: [], externalUrl: null, title: null, summary: null },
    ...extra,
  };
}

function projectionContext(overrides: Partial<ProjectionContext> = {}): ProjectionContext {
  return {
    now: () => new Date("2026-12-17T18:00:00.000Z"),
    resolveActorRef: async (ref: CanonicalActorRef) => ({
      canonicalAccountId: ref.canonicalAccountId ?? (ref.did === BOB_DID ? "bob" : "alice"),
      did: ref.did ?? (ref.canonicalAccountId === "bob" ? BOB_DID : ALICE_DID),
      activityPubActorUri:
        ref.activityPubActorUri ?? (ref.did === BOB_DID || ref.canonicalAccountId === "bob"
          ? "https://remote.example/users/bob"
          : "https://pods.example/alice"),
    }),
    resolveObjectRef: async (ref: CanonicalObjectRef) => ref,
    buildIntentId: () => "id",
    ...overrides,
  } as ProjectionContext;
}

describe("ATProto reply references", () => {
  const parent = { canonicalObjectId: "https://remote.example/notes/parent", atUri: PARENT_AT, cid: "bafyparent" };
  const root = { canonicalObjectId: "https://remote.example/notes/root", atUri: ROOT_AT, cid: "bafyroot" };

  it("names the thread's first post as root when replying to a reply", async () => {
    const result = await new PostCreateToAtProjector().project(
      postIntent("PostCreate", { inReplyTo: parent, replyRoot: root }),
      projectionContext(),
    );
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(result.commands.at(-1)).toMatchObject({
      record: {
        reply: {
          root: { uri: ROOT_AT, cid: "bafyroot" },
          parent: { uri: PARENT_AT, cid: "bafyparent" },
        },
      },
    });
  });

  it("uses the parent as root for a direct reply to the first post", async () => {
    const result = await new PostCreateToAtProjector().project(
      postIntent("PostCreate", { inReplyTo: root, replyRoot: root }),
      projectionContext(),
    );
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(result.commands.at(-1)).toMatchObject({
      record: { reply: { root: { uri: ROOT_AT }, parent: { uri: ROOT_AT } } },
    });
  });

  it("falls back to the parent as root, with a warning, when the first post has no ATProto copy", async () => {
    const result = await new PostCreateToAtProjector().project(
      postIntent("PostCreate", {
        inReplyTo: parent,
        replyRoot: { canonicalObjectId: "https://mastodon.example/notes/root", activityPubObjectId: "https://mastodon.example/notes/root" },
      }),
      projectionContext(),
    );
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(result.commands.at(-1)).toMatchObject({
      record: { reply: { root: { uri: PARENT_AT }, parent: { uri: PARENT_AT } } },
    });
    expect(result.warnings.map((warning) => warning.code)).toContain("AT_REPLY_ROOT_UNRESOLVED");
  });

  it("sends nothing to ATProto for a reply whose parent has no ATProto copy, instead of a top-level post", async () => {
    const result = await new PostCreateToAtProjector().project(
      postIntent("PostCreate", {
        inReplyTo: { canonicalObjectId: "https://mastodon.example/notes/1", activityPubObjectId: "https://mastodon.example/notes/1" },
      }),
      projectionContext(),
    );
    expect(result.kind).toBe("unsupported");
  });

  it("keeps the reply reference on an edit, and never turns an edited reply into a top-level post", async () => {
    const edited = await new PostEditToAtProjector().project(
      postIntent("PostEdit", { inReplyTo: parent, replyRoot: root }),
      projectionContext(),
    );
    expect(edited.kind).toBe("success");
    if (edited.kind === "success") {
      expect(edited.commands[0]).toMatchObject({
        record: { reply: { root: { uri: ROOT_AT }, parent: { uri: PARENT_AT } } },
      });
    }

    const orphaned = await new PostEditToAtProjector().project(
      postIntent("PostEdit", { inReplyTo: { canonicalObjectId: "https://mastodon.example/notes/1" } }),
      projectionContext(),
    );
    expect(orphaned.kind).toBe("unsupported");
  });
});

function followIntent(kind: "FollowAdd" | "FollowRemove", extra: Record<string, unknown> = {}): any {
  return {
    kind,
    canonicalIntentId: `intent-${kind}`,
    sourceProtocol: "activitypub",
    sourceEventId: "https://pods.example/alice/follow/1",
    sourceAccountRef: { canonicalAccountId: "alice" },
    createdAt: "2026-12-17T18:00:00.000Z",
    observedAt: "2026-12-17T18:00:00.000Z",
    visibility: "direct",
    provenance: { originProtocol: "activitypub", originEventId: "evt", projectionMode: "native" },
    warnings: [],
    subject: { did: BOB_DID },
    ...extra,
  };
}

describe("ATProto record keys for follows, likes and reposts", () => {
  it("derives keys that read as TIDs, as app.bsky.graph.follow, feed.like and feed.repost require", () => {
    for (let i = 0; i < 2000; i += 1) {
      expect(deriveSocialRkey(`ref-${i}`)).toMatch(TID_PATTERN);
    }
    expect(deriveSocialRkey("same")).toBe(deriveSocialRkey("same"));
  });

  it("gives a follow and its unfollow the same TID-shaped key", async () => {
    const ctx = projectionContext();
    const added = await new FollowAddToAtProjector().project(followIntent("FollowAdd"), ctx);
    const removed = await new FollowRemoveToAtProjector().project(followIntent("FollowRemove"), ctx);
    expect(added.kind).toBe("success");
    expect(removed.kind).toBe("success");
    if (added.kind !== "success" || removed.kind !== "success") return;
    expect(added.commands[0]!.rkey).toMatch(TID_PATTERN);
    expect(removed.commands[0]!.rkey).toBe(added.commands[0]!.rkey);
  });

  it("keys a follow on the two DIDs, so it is still found to undo after the account details change", async () => {
    const before = await new FollowAddToAtProjector().project(followIntent("FollowAdd"), projectionContext());
    const after = await new FollowRemoveToAtProjector().project(
      followIntent("FollowRemove"),
      projectionContext({
        resolveActorRef: async (ref: CanonicalActorRef) => ({
          canonicalAccountId: ref.did === BOB_DID ? "bob-on-new-provider" : "alice-on-new-provider",
          did: ref.did ?? ALICE_DID,
          activityPubActorUri: ref.did === BOB_DID ? "https://other.example/bob" : "https://newpods.example/alice",
        }),
      }),
    );
    if (before.kind !== "success" || after.kind !== "success") throw new Error("projection failed");
    expect(after.commands[0]!.rkey).toBe(before.commands[0]!.rkey);
  });

  it("uses TID-shaped keys for likes and reposts too", async () => {
    const target = { canonicalObjectId: "post", atUri: ROOT_AT, cid: "bafyroot" };
    const base = {
      sourceProtocol: "activitypub",
      sourceEventId: "https://pods.example/alice/like/1",
      sourceAccountRef: { canonicalAccountId: "alice" },
      createdAt: "2026-12-17T18:00:00.000Z",
      observedAt: "2026-12-17T18:00:00.000Z",
      visibility: "public",
      provenance: { originProtocol: "activitypub", originEventId: "evt", projectionMode: "native" },
      warnings: [],
      object: target,
    };
    const like = await new ReactionAddToAtProjector().project(
      { ...base, kind: "ReactionAdd", canonicalIntentId: "like", reactionType: "like" } as any,
      projectionContext(),
    );
    const repost = await new ShareAddToAtProjector().project(
      { ...base, kind: "ShareAdd", canonicalIntentId: "share" } as any,
      projectionContext(),
    );
    if (like.kind !== "success" || repost.kind !== "success") throw new Error("projection failed");
    expect(like.commands[0]!.rkey).toMatch(TID_PATTERN);
    expect(repost.commands[0]!.rkey).toMatch(TID_PATTERN);
  });
});

describe("ActivityPub Follow ids for follows made on ATProto", () => {
  const atFollow = (kind: "FollowAdd" | "FollowRemove", rkey: string) =>
    followIntent(kind, {
      sourceProtocol: "atproto",
      sourceEventId: `at://${BOB_DID}/app.bsky.graph.follow/${rkey}`,
      sourceAccountRef: { did: BOB_DID },
      provenance: { originProtocol: "atproto", originEventId: "evt", projectionMode: "native" },
      subject: { canonicalAccountId: "alice", did: ALICE_DID },
    });

  it("gives a re-follow a new Follow id, and points each Undo at its own Follow", async () => {
    const ctx = projectionContext();
    const first = await new FollowAddToApProjector().project(atFollow("FollowAdd", "3kfirst"), ctx);
    const undo = await new FollowRemoveToApProjector().project(atFollow("FollowRemove", "3kfirst"), ctx);
    const second = await new FollowAddToApProjector().project(atFollow("FollowAdd", "3ksecond"), ctx);
    if (first.kind !== "success" || undo.kind !== "success" || second.kind !== "success") {
      throw new Error("projection failed");
    }
    const firstId = (first.commands[0] as any).activity.id;
    const secondId = (second.commands[0] as any).activity.id;
    const undoActivity = (undo.commands[0] as any).activity;
    expect(secondId).not.toBe(firstId);
    expect(undoActivity.object.id).toBe(firstId);
    expect(undoActivity.id).not.toBe(`${secondId}#undo`);
  });
});

describe("Unfollows, unlikes and unreposts from outside ATProto accounts", () => {
  function runtimeWith(process: ReturnType<typeof vi.fn>) {
    return new ProtocolBridgeRuntime({
      config: {
        brokers: [],
        clientId: "test",
        consumerGroupId: "test",
        apSourceTopic: "ap",
        atCommitTopic: "at",
        apIngressTopic: "ingress",
        enableApToAt: false,
        enableAtToAp: true,
      },
      translationContext: {} as any,
      atToApWorker: { process } as any,
      atSubjectIndex: new InMemoryAtSubjectIndex(),
    });
  }

  const commit = (operation: "create" | "delete", collection: string, rkey: string, record?: unknown) => ({
    did: BOB_DID,
    eventType: "#commit",
    commit: { operation, collection, rkey, ...(record ? { record } : {}) },
  });

  it("carries the followed account over to the delete, so the unfollow reaches ActivityPub", async () => {
    const process = vi.fn(async (_input: unknown, _ctx?: unknown) => null);
    const runtime = runtimeWith(process);
    await runtime.handleAtVerifiedIngressEvent(
      commit("create", "app.bsky.graph.follow", "3kfollow", { $type: "app.bsky.graph.follow", subject: ALICE_DID, createdAt: "x" }),
    );
    await runtime.handleAtVerifiedIngressEvent(commit("delete", "app.bsky.graph.follow", "3kfollow"));
    expect(process).toHaveBeenCalledTimes(2);
    expect(process.mock.calls[1]![0]).toMatchObject({ operation: "delete", subjectDid: ALICE_DID });
  });

  it("carries the liked post over to the delete", async () => {
    const process = vi.fn(async (_input: unknown, _ctx?: unknown) => null);
    const runtime = runtimeWith(process);
    const subject = { uri: `at://${ALICE_DID}/app.bsky.feed.post/3kpost`, cid: "bafypost" };
    await runtime.handleAtVerifiedIngressEvent(
      commit("create", "app.bsky.feed.like", "3klike", { $type: "app.bsky.feed.like", subject, createdAt: "x" }),
    );
    await runtime.handleAtVerifiedIngressEvent(commit("delete", "app.bsky.feed.like", "3klike"));
    expect(process.mock.calls[1]![0]).toMatchObject({ subjectUri: subject.uri, subjectCid: subject.cid });
  });

  it("passes a delete it has no record of through unchanged", async () => {
    const process = vi.fn(async (_input: unknown, _ctx?: unknown) => null);
    const runtime = runtimeWith(process);
    await runtime.handleAtVerifiedIngressEvent(commit("delete", "app.bsky.graph.follow", "3kunknown"));
    expect(process.mock.calls[0]![0]).not.toHaveProperty("subjectDid");
  });
});
