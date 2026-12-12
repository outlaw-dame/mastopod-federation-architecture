/**
 * Our users' interactions with a bridged post go to the bridge's copy on the
 * network the post wasn't written on; with an unbridged post, nothing goes to
 * that network.
 */

import { describe, expect, it, vi } from "vitest";
import { BridgedAccountChecker, createBridgedTargetResolver } from "../runtime/BridgedTargetResolver.js";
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
