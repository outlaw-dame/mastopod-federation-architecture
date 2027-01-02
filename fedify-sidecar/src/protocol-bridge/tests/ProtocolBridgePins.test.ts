/**
 * Pins: an ActivityPub Add/Remove on the actor's own featured collection becomes
 * PinAdd/PinRemove, and projects to a pinnedPost-only patch of the Bluesky profile.
 * The profile merge keeps a pin through an ActivityPub profile edit.
 */
import { describe, expect, it, vi } from "vitest";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { supportsPinActivity } from "../activitypub/translators/social.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import type { ProjectionContext, TranslationContext } from "../ports/ProtocolBridgePorts.js";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import { isNoopProfilePatch, mergeProfileRecord } from "../../at-adapter/projection/AtProjectionWorker.js";

const ACTOR = "https://pod.example/alice";
const POST = "https://pod.example/alice/data/post-1";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const DID = "did:plc:alice";
const AT_POST = `at://${DID}/app.bsky.feed.post/3kpost`;
const CID = "bafyreib2rxk3rybk3aobmv5cjuql3bm2twh4jo5uxgf5lwh7c4xdzgj2la";
const BRIDGE = { canonicalIntentId: "i1", sourceProtocol: "activitypub" } as never;

function pinActivity(type: "Add" | "Remove", overrides: Record<string, unknown> = {}) {
  return {
    id: `${ACTOR}#${type.toLowerCase()}-featured-1`,
    type,
    actor: ACTOR,
    object: POST,
    target: `${ACTOR}/featured`,
    to: `${ACTOR}/followers`,
    cc: PUBLIC,
    ...overrides,
  };
}

function translationCtx(): TranslationContext {
  return {
    resolveActorRef: vi.fn(async (ref: CanonicalActorRef) => ({
      activityPubActorUri: ref.activityPubActorUri ?? null,
      did: null,
      canonicalAccountId: ACTOR,
      webId: ACTOR,
      handle: null,
    })),
    resolveObjectRef: vi.fn(async (ref) => ref),
    now: () => new Date("2026-12-18T00:00:00.000Z"),
  } as unknown as TranslationContext;
}

function projectionCtx(target: { atUri?: string | null; cid?: string | null }): ProjectionContext {
  return {
    resolveActorRef: vi.fn(async (ref: CanonicalActorRef) => ({ ...ref, did: DID, canonicalAccountId: ACTOR })),
    resolveObjectRef: vi.fn(async (ref) => ({ ...ref, ...target })),
  } as unknown as ProjectionContext;
}

describe("pin translation", () => {
  it("reads Add and Remove on the actor's own featured collection as pins", () => {
    expect(supportsPinActivity(pinActivity("Add"))).toBe(true);
    expect(supportsPinActivity(pinActivity("Remove"))).toBe(true);
  });

  it("ignores an Add to another collection or to another origin's featured collection", () => {
    expect(supportsPinActivity(pinActivity("Add", { target: `${ACTOR}/likes` }))).toBe(false);
    expect(supportsPinActivity(pinActivity("Add", { target: "https://evil.example/alice/featured" }))).toBe(false);
    expect(supportsPinActivity(pinActivity("Add", { target: undefined }))).toBe(false);
  });

  it("builds PinAdd and PinRemove intents through the registry", async () => {
    const registry = new ActivityPubToCanonicalTranslator();
    const add = await registry.translate(pinActivity("Add"), translationCtx());
    const remove = await registry.translate(pinActivity("Remove"), translationCtx());
    expect(add?.kind).toBe("PinAdd");
    expect(remove?.kind).toBe("PinRemove");
    expect(add && "object" in add ? add.object.activityPubObjectId : null).toBe(POST);
    expect(add?.visibility).toBe("unlisted");
    expect(add?.canonicalIntentId).not.toBe(remove?.canonicalIntentId);
  });
});

describe("pin projection to Bluesky", () => {
  it("patches pinnedPost alone with the post's strong ref", async () => {
    const intent = await new ActivityPubToCanonicalTranslator().translate(pinActivity("Add"), translationCtx());
    const result = await new CanonicalToAtprotoProjector().project(intent!, projectionCtx({ atUri: AT_POST, cid: CID }));
    expect(result.kind).toBe("success");
    const command = result.kind === "success" ? result.commands[0] as unknown as Record<string, unknown> : null;
    expect(command?.["collection"]).toBe("app.bsky.actor.profile");
    expect(command?.["record"]).toEqual({
      $type: "app.bsky.actor.profile",
      pinnedPost: { uri: AT_POST, cid: CID },
      _bridgeProfilePatch: ["pinnedPost"],
    });
  });

  it("skips a post with no Bluesky record, or someone else's post", async () => {
    const intent = await new ActivityPubToCanonicalTranslator().translate(pinActivity("Add"), translationCtx());
    const projector = new CanonicalToAtprotoProjector();
    expect((await projector.project(intent!, projectionCtx({ atUri: null, cid: null }))).kind).toBe("unsupported");
    expect((await projector.project(intent!, projectionCtx({
      atUri: "at://did:plc:bob/app.bsky.feed.post/3kx",
      cid: CID,
    }))).kind).toBe("unsupported");
  });

  it("clears the pin only while it points at the unpinned post", async () => {
    const intent = await new ActivityPubToCanonicalTranslator().translate(pinActivity("Remove"), translationCtx());
    const result = await new CanonicalToAtprotoProjector().project(intent!, projectionCtx({ atUri: AT_POST, cid: CID }));
    const command = result.kind === "success" ? result.commands[0] as unknown as Record<string, unknown> : null;
    expect(command?.["record"]).toEqual({
      $type: "app.bsky.actor.profile",
      pinnedPost: null,
      _bridgeProfileUnpinIfUri: AT_POST,
      _bridgeProfilePatch: ["pinnedPost"],
    });
  });
});

describe("profile merge", () => {
  const existing = {
    $type: "app.bsky.actor.profile",
    displayName: "Alice",
    description: "old bio",
    pinnedPost: { uri: AT_POST, cid: CID },
  };

  it("keeps the pin when an ActivityPub profile edit arrives", () => {
    const built = { $type: "app.bsky.actor.profile", displayName: "Alice B", description: "new bio" };
    expect(mergeProfileRecord(built, existing, { bridge: BRIDGE })).toEqual({
      $type: "app.bsky.actor.profile",
      displayName: "Alice B",
      description: "new bio",
      pinnedPost: { uri: AT_POST, cid: CID },
    });
  });

  it("drops an owned field that the edit removed", () => {
    const built = { $type: "app.bsky.actor.profile", displayName: "Alice" };
    expect(mergeProfileRecord(built, existing, { bridge: BRIDGE })).not.toHaveProperty("description");
  });

  it("replaces the whole record on a native ATProto write", () => {
    const built = { $type: "app.bsky.actor.profile", displayName: "Alice" };
    expect(mergeProfileRecord(built, existing, {})).toEqual(built);
  });

  it("changes pinnedPost alone on a pin patch", () => {
    const pin = { uri: `at://${DID}/app.bsky.feed.post/3knew`, cid: CID };
    const merged = mergeProfileRecord({}, existing, {
      bridge: BRIDGE,
      patchFields: ["pinnedPost"],
      nativeRecord: { $type: "app.bsky.actor.profile", pinnedPost: pin },
    });
    expect(merged).toEqual({ ...existing, pinnedPost: pin });
  });

  it("clears the pin on unpin of the current pin, and keeps a newer pin otherwise", () => {
    const unpin = (uri: string) => ({
      bridge: BRIDGE,
      patchFields: ["pinnedPost"],
      unpinIfUri: uri,
      nativeRecord: { $type: "app.bsky.actor.profile", pinnedPost: null },
    });
    expect(mergeProfileRecord({}, existing, unpin(AT_POST))).not.toHaveProperty("pinnedPost");
    const kept = mergeProfileRecord({}, existing, unpin(`at://${DID}/app.bsky.feed.post/older`));
    expect(kept).toEqual(existing);
    expect(isNoopProfilePatch(kept, existing, unpin("x"))).toBe(true);
  });

  it("never patches a field outside pinnedPost", () => {
    const merged = mergeProfileRecord({}, existing, {
      bridge: BRIDGE,
      patchFields: ["displayName"],
      nativeRecord: { $type: "app.bsky.actor.profile", displayName: "Mallory" },
    });
    expect(merged["displayName"]).toBe("Alice");
  });

  it("writes nothing for an unpin when there is no profile record", () => {
    const event = {
      bridge: BRIDGE,
      patchFields: ["pinnedPost"],
      unpinIfUri: AT_POST,
      nativeRecord: { $type: "app.bsky.actor.profile", pinnedPost: null },
    };
    const merged = mergeProfileRecord({ $type: "app.bsky.actor.profile", pinnedPost: null }, null, event);
    expect(isNoopProfilePatch(merged, null, event)).toBe(true);
  });
});
