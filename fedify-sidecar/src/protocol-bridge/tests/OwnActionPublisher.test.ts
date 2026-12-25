import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AtCommitV1 } from "../../at-adapter/events/AtRepoEvents.js";
import { InMemoryAtAliasStore } from "../../at-adapter/repo/AtAliasStore.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import type { ActivityPubBridgeIngressEvent } from "../events/ActivityPubBridgeEvents.js";
import { InMemoryProjectionLedger } from "../idempotency/ProjectionLedger.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import { createProtocolBridgeContexts } from "../runtime/createProtocolBridgeContexts.js";
import { OwnActionPublisher } from "../runtime/OwnActionPublisher.js";
import { RedisOwnActionStore } from "../runtime/OwnActionStore.js";
import { RedisPostLinkStore } from "../runtime/PostLinkStore.js";
import { ProtocolBridgeRuntime } from "../runtime/ProtocolBridgeRuntime.js";

const ALICE = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const BOB = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const LONER = "did:plc:cccccccccccccccccccccccc";
const ACTORS: Record<string, string> = { [ALICE]: "https://pod.example/alice", [BOB]: "https://pod.example/bob" };
const LIKE = "app.bsky.feed.like";
const REPOST = "app.bsky.feed.repost";
const FOLLOW = "app.bsky.graph.follow";
const post = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;
const NOTE = "https://pod.example/bob/note/1";

type Op = AtCommitV1["ops"][number];
let rev = 0;
const commit = (op: Partial<Op> & Pick<Op, "action" | "collection" | "rkey">): AtCommitV1 => ({
  did: ALICE, canonicalAccountId: "acct-a", rev: `rev${++rev}`, commitCid: "c", prevCommitCid: null, repoVersion: 3,
  emittedAt: "2026-12-25T10:00:00.000Z",
  ops: [{ uri: `at://${ALICE}/${op.collection}/${op.rkey}`, canonicalRefId: `uuid-${op.rkey}`, cid: "bafy", ...op }],
});
const about = (collection: string, rkey: string, uri: string) =>
  commit({ action: "create", collection, rkey, record: { $type: collection, subject: { uri, cid: "bafypost" }, createdAt: "2026-12-25T09:59:00.000Z" } });
const follow = (rkey: string, did: string) =>
  commit({ action: "create", collection: FOLLOW, rkey, record: { $type: FOLLOW, subject: did, createdAt: "2026-12-25T09:59:00.000Z" } });
const bridge = { canonicalIntentId: "i", sourceProtocol: "activitypub", provenance: { originProtocol: "activitypub", originEventId: "e", projectionMode: "native" } } as never;

function setup() {
  const values = new Map<string, string>();
  const redis = {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes("NX") && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    del: async (key: string) => values.delete(key),
  };
  const links = new RedisPostLinkStore(redis);
  const actions = new RedisOwnActionStore(redis);
  const bindings = Object.entries(ACTORS).map(([atprotoDid, uri]) => ({
    canonicalAccountId: uri, atprotoDid, activityPubActorUri: uri, webId: uri, atprotoHandle: `${uri.split("/").pop()}.example`,
  }));
  const by = (field: string) => async (value: string) => bindings.find((binding) => (binding as Record<string, string>)[field] === value) ?? null;
  const { translationContext, projectionContext } = createProtocolBridgeContexts({
    getByCanonicalAccountId: by("canonicalAccountId"), getByAtprotoDid: by("atprotoDid"),
    getByActivityPubActorUri: by("activityPubActorUri"), getByWebId: by("webId"), getByAtprotoHandle: by("atprotoHandle"),
  } as never, new InMemoryAtAliasStore(), {
    postLinks: links,
    ownActions: actions,
    bridgedTargets: async (ref) => (!ref.activityPubObjectId && ref.atUri?.includes(LONER) ? { ...ref, onlyOnAtproto: true } : ref),
    localPdsOrigin: "https://pds.example",
  });
  const sent: ActivityPubBridgeIngressEvent[] = [];
  const pod = { deliver: vi.fn(async (event: ActivityPubBridgeIngressEvent) => { sent.push(event); return {}; }) };
  const publisher = new OwnActionPublisher({
    pod, links, actions, ledger: new InMemoryProjectionLedger(), projectors: new CanonicalToActivityPubProjector(),
    translationContext, projectionContext, failures: redis,
  });
  const runtime = new ProtocolBridgeRuntime({
    config: { brokers: [], clientId: "t", consumerGroupId: "g", apSourceTopic: "ap", atCommitTopic: "at", apIngressTopic: "in", enableApToAt: false, enableAtToAp: false },
    translationContext,
    ownActions: publisher,
    consumerFactory: () => { throw new Error("not started here"); },
  });
  const activities = () => sent.map((event) => event.activity);
  return { links, actions, pod, sent, activities, translationContext, projectionContext, run: (event: AtCommitV1) => runtime.handleAtCommitEvent(event) };
}

describe("what our accounts do in ATProto apps, on the fediverse", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(async () => {
    t = setup();
    await t.links.save({ atUri: post(BOB, "p1"), activityPubObjectId: NOTE, canonicalRefId: "uuid-p1" });
  });

  it("hands the Pod a like and a repost, and takes them back", async () => {
    const like = about(LIKE, "l1", post(BOB, "p1"));
    await t.run(like);
    await t.run(like);
    await t.run(about(REPOST, "r1", post(BOB, "p1")));
    await t.run(commit({ action: "delete", collection: LIKE, rkey: "l1", subjectUri: post(BOB, "p1") }));
    await t.run(commit({ action: "delete", collection: REPOST, rkey: "r1", subjectUri: post(BOB, "p1") }));
    const actor = ACTORS[ALICE]!;
    expect(t.activities()).toMatchObject([
      { type: "Like", actor, object: NOTE },
      { type: "Announce", actor, object: NOTE },
      { type: "Undo", actor, object: { type: "Like", actor, object: NOTE } },
      { type: "Undo", actor, object: { type: "Announce", actor, object: NOTE } },
    ]);
    expect(t.sent[0]!.bridge).toMatchObject({ sourceProtocol: "atproto", provenance: { originProtocol: "atproto", projectionMode: "native" } });
    // Liked again: not a repeat of the first.
    await t.run(about(LIKE, "l2", post(BOB, "p1")));
    expect(t.sent).toHaveLength(5);
    expect(new Set(t.sent.map((event) => event.bridge.canonicalIntentId)).size).toBe(5);
  });

  it("follows and unfollows accounts of ours, and sends nothing about what is not on the fediverse", async () => {
    await t.run(follow("f1", BOB));
    await t.run(commit({ action: "delete", collection: FOLLOW, rkey: "f1", subjectDid: BOB }));
    await t.run(follow("f2", LONER));
    await t.run(about(LIKE, "l1", post(LONER, "x")));
    // A post of ours that never got a fediverse side.
    await t.run(about(LIKE, "l2", post(BOB, "unknown")));
    expect(t.activities()).toMatchObject([
      { type: "Follow", object: ACTORS[BOB] },
      { type: "Undo", object: { type: "Follow", object: ACTORS[BOB] } },
    ]);
    expect(t.sent).toHaveLength(2);
  });

  it("leaves alone what was done on the Pod", async () => {
    const like = about(LIKE, "derived", post(BOB, "p1"));
    like.ops[0]!.bridge = bridge;
    await t.run(like);
    await t.run(commit({ action: "delete", collection: LIKE, rkey: "derived", subjectUri: post(BOB, "p1"), bridge }));
    expect(t.sent).toHaveLength(0);
  });

  it("finds the record an app made when the Pod takes the action back", async () => {
    const undo = async (type: string, object: string) => {
      const activity = { type, id: `${ACTORS[ALICE]}/a/1`, actor: ACTORS[ALICE], object };
      const intent = await new ActivityPubToCanonicalTranslator().translate(
        { "@context": "https://www.w3.org/ns/activitystreams", id: `${ACTORS[ALICE]}/a/2`, type: "Undo", actor: ACTORS[ALICE], object: activity, to: [ACTORS[BOB]] },
        t.translationContext,
      );
      const result = await new CanonicalToAtprotoProjector().project(intent!, t.projectionContext);
      return result.kind === "success" ? (result.commands[0] as { rkey: string }).rkey : result;
    };
    const derived = await undo("Like", NOTE);
    await t.run(about(LIKE, "3kapplike", post(BOB, "p1")));
    await t.run(about(REPOST, "3kapprepost", post(BOB, "p1")));
    await t.run(follow("3kappfollow", BOB));
    expect(await undo("Like", NOTE)).toBe("3kapplike");
    expect(await undo("Announce", NOTE)).toBe("3kapprepost");
    expect(await undo("Follow", ACTORS[BOB]!)).toBe("3kappfollow");
    // The delete of an earlier copy doesn't hide the one that took its place.
    await t.run(commit({ action: "delete", collection: LIKE, rkey: "3kolder", subjectUri: post(BOB, "p1"), bridge }));
    expect(await undo("Like", NOTE)).toBe("3kapplike");
    await t.run(commit({ action: "delete", collection: LIKE, rkey: "3kapplike", subjectUri: post(BOB, "p1"), bridge }));
    expect(await undo("Like", NOTE)).toBe(derived);
  });

  it("sends the parts of a profile that changed", async () => {
    const blob = (cid: string) => ({ $type: "blob", ref: { $link: cid }, mimeType: "image/jpeg", size: 1 });
    const profile = (fields: object, extra: Partial<Op> = {}) =>
      t.run(commit({ action: "update", collection: "app.bsky.actor.profile", rkey: "self", record: { $type: "app.bsky.actor.profile", ...fields }, ...extra }));
    const first = { displayName: "Alice", description: "Hi", avatar: blob("bafkreia") };
    // As the Pod last had it.
    await profile(first, { bridge });
    await profile({ ...first, description: "Hi there" });
    await profile({ ...first, description: "Hi there" });
    await profile({ displayName: "", description: "Hi there", banner: blob("bafkreib") });
    const actor = ACTORS[ALICE]!;
    expect(t.activities().map((activity) => [activity["type"], activity["object"]])).toEqual([
      ["Update", { id: actor, type: "Person", summary: "<p>Hi there</p>" }],
      ["Update", { id: actor, type: "Person", icon: null, image: expect.objectContaining({ type: "Image", url: expect.stringContaining("bafkreib") }) }],
    ]);
  });

  it("does not note an action as done while the Pod can't take it", async () => {
    t.pod.deliver.mockRejectedValueOnce(new ProtocolBridgeAdapterError("X", "down", 503, true));
    const like = about(LIKE, "l1", post(BOB, "p1"));
    await expect(t.run(like)).rejects.toMatchObject({ transient: true });
    await t.run(like);
    expect(t.sent).toHaveLength(1);
  });
});
