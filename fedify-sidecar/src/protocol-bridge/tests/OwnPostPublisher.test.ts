import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAtAliasStore, type AtAliasRecord } from "../../at-adapter/repo/AtAliasStore.js";
import type { AtCommitV1 } from "../../at-adapter/events/AtRepoEvents.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import type { ActivityPubBridgeIngressEvent } from "../events/ActivityPubBridgeEvents.js";
import { InMemoryProjectionLedger } from "../idempotency/ProjectionLedger.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { createProtocolBridgeContexts } from "../runtime/createProtocolBridgeContexts.js";
import { OwnPostPublisher, type OwnPostPublisherDeps } from "../runtime/OwnPostPublisher.js";
import { RedisPostLinkStore } from "../runtime/PostLinkStore.js";
import { ProtocolBridgeRuntime } from "../runtime/ProtocolBridgeRuntime.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const FRIEND = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
const LONER = "did:plc:cccccccccccccccccccccccc";
const ACTOR = "https://pod.example/alice";
const postUri = (did: string, rkey: string) => `at://${did}/app.bsky.feed.post/${rkey}`;

type Op = AtCommitV1["ops"][number];
let rev = 0;
const commit = (op: Partial<Op> & Pick<Op, "action" | "rkey">, did = DID): AtCommitV1 => ({
  did,
  canonicalAccountId: "acct-1",
  rev: `rev${++rev}`,
  commitCid: "bafycommit",
  prevCommitCid: null,
  repoVersion: 3,
  emittedAt: "2026-12-25T10:00:00.000Z",
  ops: [{ collection: "app.bsky.feed.post", uri: postUri(did, op.rkey), canonicalRefId: `uuid-${op.rkey}`, cid: "bafypost", ...op }],
});
const record = (text: string, extra: Record<string, unknown> = {}) => ({
  $type: "app.bsky.feed.post",
  text,
  createdAt: "2026-12-25T09:59:00.000Z",
  ...extra,
});

function fakeRedis() {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes("NX") && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
  };
}

function setup(gates?: OwnPostPublisherDeps["gates"]) {
  const redis = fakeRedis();
  const links = new RedisPostLinkStore(redis);
  const aliases = new InMemoryAtAliasStore();
  const binding = { canonicalAccountId: "acct-1", atprotoDid: DID, activityPubActorUri: ACTOR, webId: ACTOR, atprotoHandle: "alice.example" };
  const identities = {
    getByCanonicalAccountId: async (id: string) => (id === "acct-1" ? binding : null),
    getByAtprotoDid: async (did: string) => (did === DID ? binding : null),
    getByActivityPubActorUri: async (uri: string) => (uri === ACTOR ? binding : null),
    getByWebId: async () => null,
    getByAtprotoHandle: async () => null,
  };
  const { translationContext, projectionContext } = createProtocolBridgeContexts(identities as never, aliases, {
    postLinks: links,
    bridgedTargets: async (ref) =>
      ref.activityPubObjectId || !ref.atUri
        ? ref
        : ref.atUri.includes(FRIEND)
          ? { ...ref, activityPubObjectId: `https://bsky.brid.gy/convert/ap/${ref.atUri}` }
          : ref.atUri.includes(LONER) ? { ...ref, onlyOnAtproto: true } : ref,
  });
  const sent: ActivityPubBridgeIngressEvent[] = [];
  let next = 0;
  const pod = {
    deliver: vi.fn(async (event: ActivityPubBridgeIngressEvent) => {
      sent.push(event);
      return event.activity["type"] === "Create" ? { activityId: `${ACTOR}/a/${++next}`, objectId: `${ACTOR}/note/${next}` } : {};
    }),
  };
  let clock = 1_000_000;
  const publisher = new OwnPostPublisher({
    pod,
    links,
    ledger: new InMemoryProjectionLedger(),
    projectors: new CanonicalToActivityPubProjector(),
    translationContext: { ...translationContext, fetchLinkPreviews: false },
    projectionContext,
    failures: redis,
    ...(gates ? { gates } : {}),
    now: () => clock,
  });
  const run = async (event: AtCommitV1) => {
    for (const op of event.ops) await publisher.publish(event, op);
  };
  const objects = () => sent.map((event) => event.activity["object"] as Record<string, unknown>);
  return { run, sent, objects, links, aliases, pod, translationContext, publisher, advance: (ms: number) => { clock += ms; } };
}

describe("own accounts' ATProto posts on the fediverse", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it("sends a post, and its edit, with the limits kept beside it, and waits when they can't be read", async () => {
    const stored: Record<string, unknown> = {
      "app.bsky.feed.threadgate": { $type: "app.bsky.feed.threadgate", post: postUri(DID, "p1"), allow: [] },
      "app.bsky.feed.postgate": { $type: "app.bsky.feed.postgate", post: postUri(DID, "p1"), embeddingRules: [{ $type: "app.bsky.feed.postgate#disableRule" }], createdAt: "2026-12-25T09:59:00.000Z" },
    };
    let down = false;
    const limited = setup({
      getRecord: async (_did, collection, rkey) => {
        if (down) throw new Error("shard down");
        return rkey === "p1" ? ({ value: stored[collection] } as never) : null;
      },
    });
    const only = { canReply: { automaticApproval: [ACTOR] }, canQuote: { automaticApproval: [ACTOR] } };
    await limited.run(commit({ action: "create", rkey: "p1", record: record("hello") }));
    await limited.run(commit({ action: "update", rkey: "p1", record: record("hello again") }));
    expect(limited.objects().map((object) => object["interactionPolicy"])).toEqual([only, only]);
    await limited.run(commit({ action: "create", rkey: "p2", record: record("open") }));
    expect(limited.objects()[2]!["interactionPolicy"]).toMatchObject({ canReply: { automaticApproval: expect.stringContaining("#Public") } });
    down = true;
    await expect(limited.run(commit({ action: "create", rkey: "p3", record: record("unknown") }))).rejects.toThrow("shard down");
    expect(limited.sent).toHaveLength(3);
  });

  it("publishes a post, then its edit and delete under the id the Pod gave", async () => {
    const create = commit({ action: "create", rkey: "p1", record: record("hello") });
    await t.run(create);
    expect(t.sent[0]).toMatchObject({
      actor: ACTOR,
      activity: { type: "Create", object: { type: "Note", attributedTo: ACTOR } },
      bridge: {
        sourceProtocol: "atproto",
        provenance: { originProtocol: "atproto", projectionMode: "native" },
        object: { canonicalRefId: "uuid-p1", atUri: postUri(DID, "p1") },
      },
    });
    expect(t.objects()[0]!["content"]).toContain("hello");
    // Reading the commit again publishes nothing twice.
    await t.run(create);
    expect(t.sent).toHaveLength(1);

    await t.run(commit({ action: "update", rkey: "p1", record: record("hello again") }));
    expect(t.sent[1]!.activity).toMatchObject({ type: "Update", object: { id: `${ACTOR}/note/1`, updated: "2026-12-25T10:00:00.000Z", attachment: [] } });
    // Back to the first wording: an edit of its own.
    await t.run(commit({ action: "update", rkey: "p1", record: record("hello") }));
    await t.run(commit({ action: "update", rkey: "p1", record: record("hello again") }));
    expect(t.sent).toHaveLength(4);
    expect(new Set(t.sent.map((event) => event.bridge.canonicalIntentId)).size).toBe(4);

    await t.run(commit({ action: "delete", rkey: "p1" }));
    expect(t.sent[4]!.activity).toMatchObject({ type: "Delete", object: `${ACTOR}/note/1` });
  });

  it("threads replies, and does not send one whose parent is not on the fediverse", async () => {
    await t.run(commit({ action: "create", rkey: "p1", record: record("root") }));
    const reply = (uri: string) => ({ reply: { root: { uri, cid: "c" }, parent: { uri, cid: "c" } } });
    await t.run(commit({ action: "create", rkey: "r1", record: record("own thread", reply(postUri(DID, "p1"))) }));
    await t.run(commit({ action: "create", rkey: "r2", record: record("to a friend", reply(postUri(FRIEND, "x"))) }));
    await t.run(commit({ action: "create", rkey: "r3", record: record("to a loner", reply(postUri(LONER, "y"))) }));
    expect(t.objects().map((object) => object["inReplyTo"])).toEqual([
      undefined,
      `${ACTOR}/note/1`,
      `https://bsky.brid.gy/convert/ap/${postUri(FRIEND, "x")}`,
    ]);
    // Nothing of the reply that was not sent follows later either.
    await t.run(commit({ action: "update", rkey: "r3", record: record("edited", reply(postUri(LONER, "y"))) }));
    await t.run(commit({ action: "delete", rkey: "r3" }));
    expect(t.sent).toHaveLength(3);
  });

  it("quotes a post on the fediverse, and links to one that is not", async () => {
    const quote = (uri: string) => ({ embed: { $type: "app.bsky.embed.record", record: { uri, cid: "c" } } });
    await t.run(commit({ action: "create", rkey: "q1", record: record("look", quote(postUri(FRIEND, "x"))) }));
    await t.run(commit({ action: "create", rkey: "q2", record: record("look", quote(postUri(LONER, "y"))) }));
    expect(t.objects()[0]!["quote"]).toBe(`https://bsky.brid.gy/convert/ap/${postUri(FRIEND, "x")}`);
    expect(t.objects()[1]!["quote"]).toBeUndefined();
    expect(t.objects()[1]!["content"]).toContain(`RE: <a href="https://bsky.app/profile/${LONER}/post/y">`);
  });

  it("leaves alone what came from the Pod, and article teasers", async () => {
    const mirrored = {
      canonicalIntentId: "i", sourceProtocol: "activitypub",
      provenance: { originProtocol: "activitypub", originEventId: "e", projectionMode: "native" },
    } as never;
    await t.run(commit({ action: "update", rkey: "m1", record: record("edited there"), canonicalRefId: `${ACTOR}/note/76`, bridge: mirrored }));
    await t.run(commit({ action: "delete", rkey: "m1", canonicalRefId: `${ACTOR}/note/76`, bridge: mirrored }));
    await t.run(commit({ action: "create", rkey: "m1", record: record("from the Pod"), bridge: mirrored }));
    await t.run(commit({ action: "create", rkey: "m2", record: record("from the Pod"), canonicalRefId: `${ACTOR}/note/77` }));
    await t.run(commit({ action: "delete", rkey: "m3", canonicalRefId: `${ACTOR}/article/1::teaser` }));
    await t.run(commit({ action: "create", rkey: "x1", record: record("no such account") }, LONER));
    expect(t.sent).toHaveLength(0);
  });

  it("edits and deletes a post that was written to the Pod, keeping its media there", async () => {
    const ref = `${ACTOR}/note/77`;
    await t.run(commit({ action: "update", rkey: "m2", record: record("changed"), canonicalRefId: ref }));
    await t.run(commit({ action: "delete", rkey: "m2", canonicalRefId: ref }));
    expect(t.objects()[0]).toMatchObject({ id: ref });
    expect(t.objects()[0]).not.toHaveProperty("attachment");
    expect(t.sent[1]!.activity["object"]).toBe(ref);
  });

  it("tries a failing post again, and gives it up in the end so the rest can go on", async () => {
    const event = commit({ action: "create", rkey: "f1", record: record("hm") });
    t.pod.deliver.mockRejectedValue(new ProtocolBridgeAdapterError("X", "boom", 500, true));
    await expect(t.run(event)).rejects.toMatchObject({ transient: true });
    t.advance(16 * 60 * 1000);
    await expect(t.run(event)).rejects.toMatchObject({ code: "OWN_POST_GIVEN_UP", transient: false });
    // A Pod that is down is waited for, however long.
    t.pod.deliver.mockRejectedValue(new ProtocolBridgeAdapterError("X", "down", 503, true));
    await expect(t.run(event)).rejects.toMatchObject({ transient: true, status: 503 });
  });

  it("finds the ATProto side of the post when it is edited or deleted on the Pod", async () => {
    await t.run(commit({ action: "create", rkey: "p1", record: record("hello") }));
    await t.aliases.put({
      canonicalRefId: "uuid-p1", canonicalType: "post", did: DID, collection: "app.bsky.feed.post", rkey: "p1",
      atUri: postUri(DID, "p1"), cid: "bafypost", createdAt: "", updatedAt: "",
    } satisfies AtAliasRecord);
    const intent = await new ActivityPubToCanonicalTranslator().translate(
      { id: `${ACTOR}/a/9`, type: "Delete", actor: ACTOR, object: `${ACTOR}/note/1`, to: ["https://www.w3.org/ns/activitystreams#Public"] },
      t.translationContext,
    );
    expect(intent).toMatchObject({ kind: "PostDelete", object: { canonicalObjectId: "uuid-p1", atUri: postUri(DID, "p1") } });
  });

  it("runs without the general AT-to-AP worker, and does not write the post to ATProto again", async () => {
    const process = vi.fn(async () => null);
    const subscribed: string[] = [];
    const runtime = new ProtocolBridgeRuntime({
      config: {
        brokers: [], clientId: "t", consumerGroupId: "g", apSourceTopic: "ap", atCommitTopic: "at.commit.v1",
        atVerifiedIngressTopic: "at.verified-ingress.v1", apIngressTopic: "in", enableApToAt: true, enableAtToAp: false,
      },
      translationContext: t.translationContext,
      apToAtWorker: { process } as never,
      ownPosts: t.publisher,
      consumerFactory: () => ({
        connect: async () => {}, run: async () => {}, stop: async () => {}, disconnect: async () => {},
        subscribe: async ({ topic }) => { subscribed.push(topic); },
      }),
    });
    await runtime.start();
    expect(subscribed).toEqual(["ap", "at.commit.v1"]);
    await runtime.handleAtCommitEvent(commit({ action: "create", rkey: "p1", record: record("hello") }));
    await runtime.handleAtCommitEvent(commit({ action: "create", rkey: "l1", collection: "app.bsky.feed.like", record: {} }));
    expect(t.sent).toHaveLength(1);

    const { bridge } = t.sent[0]!;
    const activity = { id: `${ACTOR}/a/1`, type: "Create", actor: ACTOR, object: { id: `${ACTOR}/note/1`, type: "Note" } };
    await runtime.handleApSourceEvent({
      activity,
      meta: { protocolBridge: { ...bridge, provenance: { ...bridge.provenance, projectionMode: "mirrored" } } },
    });
    expect(process).not.toHaveBeenCalled();
    await runtime.handleApSourceEvent({ activity, meta: { isPublicActivity: true } });
    expect(process).toHaveBeenCalledTimes(1);
  });
});
