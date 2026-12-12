/**
 * Our users' interactions with a bridged post go to the bridge's copy on the
 * network the post wasn't written on; with an unbridged post, nothing goes to
 * that network.
 */

import { describe, expect, it, vi } from "vitest";
import { BridgedAccountChecker, createBridgedTargetResolver, withBridgedPostRefs } from "../runtime/BridgedTargetResolver.js";
import { PostCreateToAtProjector } from "../projectors/atproto/PostCreateToAtProjector.js";
import { InMemoryBridgedCopyStore } from "../../search/aliases/BridgedCopyStore.js";
import { ShareAddToApProjector } from "../projectors/activitypub/ShareAddToApProjector.js";
import { ShareAddToAtProjector } from "../projectors/atproto/ShareAddToAtProjector.js";
import type { CanonicalShareAddIntent } from "../canonical/CanonicalIntent.js";
import type { ProjectionContext } from "../ports/ProtocolBridgePorts.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";

const ERIN_DID = "did:plc:abcdefghijklmnopqrstuvwx";
const ERIN_POST = `at://${ERIN_DID}/app.bsky.feed.post/3kerin1`;
const FAY_POST = `at://did:plc:ffffffffffffffffffffffff/app.bsky.feed.post/3kfay1`;
const ALICE_DID = "did:plc:aliceaaaaaaaaaaaaaaaaaaa";
const ALICE_POST = `at://${ALICE_DID}/app.bsky.feed.post/3kalice1`;
const DAVE_POST = "https://mstdn.social/users/dave/statuses/1";
const DAVE_COPY = "at://did:plc:bridgeddavebridgeddavebr/app.bsky.feed.post/3kdave1";
const CHELSEA_POST = "https://mastodon.social/users/chelsea/statuses/1";

function checker(store: InMemoryBridgedCopyStore, webfinger: Record<string, string> = {}) {
  const getJson = vi.fn(async (url: string) => {
    const resource = new URL(url).searchParams.get("resource") ?? "";
    const href = webfinger[resource];
    return href ? { subject: resource, links: [{ rel: "self", type: "application/activity+json", href }] } : null;
  });
  return {
    getJson,
    checker: new BridgedAccountChecker({
      store,
      resolveHandle: async (did) => (did === ERIN_DID ? "erin.bsky.social" : "fay.bsky.social"),
      getJson,
    }),
  };
}

describe("choosing the target on each network", () => {
  it("points a fediverse post at Bridgy's Bluesky copy when one was indexed, and leaves others alone", async () => {
    const store = new InMemoryBridgedCopyStore();
    await store.setCopy({ protocol: "ap", id: DAVE_POST }, { protocol: "at", uri: DAVE_COPY, cid: "bafydave" });
    const resolve = createBridgedTargetResolver({ store, isLocalDid: async () => false });

    await expect(resolve({ canonicalObjectId: "x", activityPubObjectId: DAVE_POST })).resolves.toMatchObject({
      activityPubObjectId: DAVE_POST,
      atUri: DAVE_COPY,
      cid: "bafydave",
    });
    // Chelsea is not bridged: no ATProto target, so the ATProto projector sends nothing.
    const chelsea = await resolve({ canonicalObjectId: "y", activityPubObjectId: CHELSEA_POST });
    expect(chelsea.atUri).toBeUndefined();
  });

  it("points a bridged Bluesky post at Bridgy's fediverse copy, and marks an unbridged one as ATProto-only", async () => {
    const store = new InMemoryBridgedCopyStore();
    const { checker: accounts, getJson } = checker(store, {
      "acct:erin.bsky.social@bsky.brid.gy": `https://bsky.brid.gy/ap/${ERIN_DID}`,
    });
    const resolve = createBridgedTargetResolver({ store, checker: accounts, isLocalDid: async (did) => did === ALICE_DID });

    await expect(resolve({ canonicalObjectId: "e", atUri: ERIN_POST, cid: "bafyerin" })).resolves.toMatchObject({
      atUri: ERIN_POST,
      activityPubObjectId: `https://bsky.brid.gy/convert/ap/${ERIN_POST}`,
    });
    // Asked once; the answer is kept.
    await resolve({ canonicalObjectId: "e", atUri: ERIN_POST, cid: "bafyerin" });
    expect(getJson).toHaveBeenCalledTimes(1);
    expect(await store.isAccountMarkedBridged({ protocol: "at", id: ERIN_DID })).toBe(true);

    await expect(resolve({ canonicalObjectId: "f", atUri: FAY_POST })).resolves.toMatchObject({ onlyOnAtproto: true });
    // Our own users' posts are on both networks already: untouched.
    await expect(resolve({ canonicalObjectId: "a", atUri: ALICE_POST })).resolves.toEqual({ canonicalObjectId: "a", atUri: ALICE_POST });
  });

  it("uses a fediverse copy the index saw before asking Bridgy, and refuses a WebFinger answer for another DID", async () => {
    const store = new InMemoryBridgedCopyStore();
    await store.setCopy({ protocol: "at", id: ERIN_POST }, { protocol: "ap", uri: "https://bsky.brid.gy/convert/ap/seen" });
    const { checker: accounts, getJson } = checker(store, {
      "acct:fay.bsky.social@bsky.brid.gy": `https://bsky.brid.gy/ap/did:plc:someoneelsesomeoneelseso`,
    });
    const resolve = createBridgedTargetResolver({ store, checker: accounts, isLocalDid: async () => false });
    await expect(resolve({ canonicalObjectId: "e", atUri: ERIN_POST })).resolves.toMatchObject({
      activityPubObjectId: "https://bsky.brid.gy/convert/ap/seen",
    });
    expect(getJson).not.toHaveBeenCalled();
    await expect(resolve({ canonicalObjectId: "f", atUri: FAY_POST })).resolves.toMatchObject({ onlyOnAtproto: true });
  });
});

describe("projecting a repost by one of our users", () => {
  const intent = (object: CanonicalObjectRef): CanonicalShareAddIntent => ({
    kind: "ShareAdd",
    canonicalIntentId: "intent-1",
    sourceProtocol: "activitypub",
    sourceEventId: "evt-1",
    sourceAccountRef: { canonicalAccountId: "alice" },
    createdAt: "2026-12-12T18:00:00.000Z",
    observedAt: "2026-12-12T18:00:00.000Z",
    visibility: "public",
    provenance: { originProtocol: "activitypub", originEventId: "evt-1", projectionMode: "native" },
    warnings: [],
    object,
  } as unknown as CanonicalShareAddIntent);

  function ctx(resolveObjectRef: (ref: CanonicalObjectRef) => Promise<CanonicalObjectRef>): ProjectionContext {
    return {
      now: () => new Date(),
      resolveActorRef: async () => ({
        canonicalAccountId: "alice",
        did: ALICE_DID,
        activityPubActorUri: "https://pods.example/alice",
      }),
      resolveObjectRef,
      buildIntentId: () => "id",
    } as unknown as ProjectionContext;
  }

  it("reposts Bridgy's Bluesky copy of Dave's post on ATProto", async () => {
    const store = new InMemoryBridgedCopyStore();
    await store.setCopy({ protocol: "ap", id: DAVE_POST }, { protocol: "at", uri: DAVE_COPY, cid: "bafydave" });
    const resolve = createBridgedTargetResolver({ store, isLocalDid: async () => false });
    const result = await new ShareAddToAtProjector().project(
      intent({ canonicalObjectId: DAVE_POST, activityPubObjectId: DAVE_POST }) as any,
      ctx(resolve),
    );
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(result.commands[0]).toMatchObject({ record: { subject: { uri: DAVE_COPY, cid: "bafydave" } } });
  });

  it("sends nothing to ActivityPub for a repost of an unbridged Bluesky post", async () => {
    const resolve = async (ref: CanonicalObjectRef) => ({ ...ref, onlyOnAtproto: true });
    const result = await new ShareAddToApProjector().project(intent({ canonicalObjectId: FAY_POST, atUri: FAY_POST }) as any, ctx(resolve));
    expect(result).toMatchObject({ kind: "error", code: "AP_TARGET_ONLY_ON_ATPROTO" });
  });
});

describe("bridge evidence that arrives later", () => {
  it("a copy indexed after a negative WebFinger answer makes the account bridged at once", async () => {
    const store = new InMemoryBridgedCopyStore();
    const { checker: accounts, getJson } = checker(store);
    await expect(accounts.isBlueskyAccountBridged(ERIN_DID)).resolves.toBe(false);
    expect(getJson).toHaveBeenCalledTimes(1);

    // Search indexes Bridgy's fediverse copy of one of Erin's posts.
    await store.markAccountBridged({ protocol: "at", id: ERIN_DID });
    await expect(accounts.isBlueskyAccountBridged(ERIN_DID)).resolves.toBe(true);
    // Bridgy was not asked again.
    expect(getJson).toHaveBeenCalledTimes(1);
  });
});

describe("replies and quotes of bridged posts", () => {
  it("fills each reply and quote target from the bridge's copy, and keeps a ref whose lookup fails", async () => {
    const store = new InMemoryBridgedCopyStore();
    await store.setCopy({ protocol: "ap", id: DAVE_POST }, { protocol: "at", uri: DAVE_COPY, cid: "bafydave" });
    const resolve = createBridgedTargetResolver({ store, isLocalDid: async () => false });
    const intent = {
      inReplyTo: { canonicalObjectId: DAVE_POST, activityPubObjectId: DAVE_POST },
      replyRoot: { canonicalObjectId: DAVE_POST, activityPubObjectId: DAVE_POST },
      quoteOf: null,
      other: 1,
    };
    const filled = await withBridgedPostRefs(intent, { resolveBridgedObjectRef: resolve });
    expect(filled.inReplyTo).toMatchObject({ atUri: DAVE_COPY, cid: "bafydave" });
    expect(filled.replyRoot).toMatchObject({ atUri: DAVE_COPY, cid: "bafydave" });
    expect(filled.quoteOf).toBeNull();
    expect(filled.other).toBe(1);

    const failing = await withBridgedPostRefs(intent, {
      resolveBridgedObjectRef: async () => {
        throw new Error("down");
      },
    });
    expect(failing.inReplyTo).toEqual(intent.inReplyTo);
    // Without the bridge lookup nothing changes.
    expect(await withBridgedPostRefs(intent, {})).toBe(intent);
  });

  it("threads a Bluesky reply to Dave's bridged post under Bridgy's at:// copy", async () => {
    const store = new InMemoryBridgedCopyStore();
    await store.setCopy({ protocol: "ap", id: DAVE_POST }, { protocol: "at", uri: DAVE_COPY, cid: "bafydave" });
    const resolve = createBridgedTargetResolver({ store, isLocalDid: async () => false });
    const intent = {
      kind: "PostCreate",
      canonicalIntentId: "intent-2",
      sourceProtocol: "activitypub",
      sourceEventId: "evt-2",
      sourceAccountRef: { canonicalAccountId: "alice" },
      createdAt: "2026-12-12T18:00:00.000Z",
      observedAt: "2026-12-12T18:00:00.000Z",
      visibility: "public",
      provenance: { originProtocol: "activitypub", originEventId: "evt-2", projectionMode: "native" },
      warnings: [],
      object: { canonicalObjectId: "reply-1" },
      content: { kind: "note", plaintext: "nice", blocks: [], facets: [], attachments: [], externalUrl: null, title: null, summary: null },
      inReplyTo: { canonicalObjectId: DAVE_POST, activityPubObjectId: DAVE_POST },
    } as any;
    const ctx = {
      now: () => new Date("2026-12-12T18:00:00.000Z"),
      resolveActorRef: async () => ({ canonicalAccountId: "alice", did: ALICE_DID, activityPubActorUri: "https://pods.example/alice" }),
      resolveObjectRef: async (ref: CanonicalObjectRef) => ref,
      resolveBridgedObjectRef: resolve,
      buildIntentId: () => "id",
    } as unknown as ProjectionContext;
    const result = await new PostCreateToAtProjector().project(intent, ctx);
    expect(result.kind).toBe("success");
    if (result.kind !== "success") return;
    expect(result.commands[0]).toMatchObject({
      record: { reply: { parent: { uri: DAVE_COPY, cid: "bafydave" }, root: { uri: DAVE_COPY, cid: "bafydave" } } },
    });
  });
});
