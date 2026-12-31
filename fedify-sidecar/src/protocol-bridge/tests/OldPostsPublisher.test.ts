import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAtAliasStore } from "../../at-adapter/repo/AtAliasStore.js";
import { PodRepoError } from "../../at-adapter/repo/PodRepoClient.js";
import { ProtocolBridgeAdapterError } from "../adapters/ProtocolBridgeAdapterError.js";
import type { ActivityPubBridgeIngressEvent } from "../events/ActivityPubBridgeEvents.js";
import { InMemoryProjectionLedger } from "../idempotency/ProjectionLedger.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { createProtocolBridgeContexts } from "../runtime/createProtocolBridgeContexts.js";
import { OldPostsPublisher, type OldPostsState } from "../runtime/OldPostsPublisher.js";
import { RedisPostLinkStore } from "../runtime/PostLinkStore.js";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const STRANGER = "did:plc:cccccccccccccccccccccccc";
const ACTOR = "https://pod.example/alice";
const MOVED = Date.parse("2026-12-31T12:00:00.000Z");
const postUri = (rkey: string, did = DID) => `at://${did}/app.bsky.feed.post/${rkey}`;

const ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";
/** The record key an app makes at this time. */
function tid(time: number): string {
  let value = BigInt(time) * 1_000n << 10n;
  let key = "";
  for (let i = 0; i < 13; i += 1) {
    key = ALPHABET[Number(value % 32n)]! + key;
    value /= 32n;
  }
  return key;
}
const day = (n: number) => Date.parse("2024-01-01T00:00:00.000Z") + n * 86_400_000;
const post = (time: number, text: string, extra: Record<string, unknown> = {}, rkey = tid(time)) => ({
  uri: postUri(rkey),
  cid: "bafypost",
  value: { $type: "app.bsky.feed.post", text, createdAt: new Date(time).toISOString(), ...extra },
});

function fakeRedis() {
  const values = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const members = (key: string) => sets.get(key) ?? sets.set(key, new Set()).get(key)!;
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string, ...options: unknown[]) => {
      if (options.includes("NX") && values.has(key)) return null;
      values.set(key, value);
      return "OK";
    },
    del: async (key: string) => values.delete(key),
    sadd: async (key: string, member: string) => members(key).add(member),
    srem: async (key: string, member: string) => members(key).delete(member),
    smembers: async (key: string) => [...members(key)],
  };
}

function setup(records: ReturnType<typeof post>[]) {
  const redis = fakeRedis();
  const links = new RedisPostLinkStore(redis);
  const binding = { canonicalAccountId: "acct-1", atprotoDid: DID, activityPubActorUri: ACTOR, webId: ACTOR, atprotoHandle: "alice.example" };
  const { translationContext, projectionContext } = createProtocolBridgeContexts(
    {
      getByCanonicalAccountId: async (id: string) => (id === "acct-1" ? binding : null),
      getByAtprotoDid: async (did: string) => (did === DID ? binding : null),
      getByActivityPubActorUri: async (uri: string) => (uri === ACTOR ? binding : null),
      getByWebId: async () => null,
      getByAtprotoHandle: async () => null,
    } as never,
    new InMemoryAtAliasStore(),
    { postLinks: links, bridgedTargets: async (ref) => (ref.atUri?.includes(STRANGER) ? { ...ref, onlyOnAtproto: true } : ref) },
  );
  const sent: ActivityPubBridgeIngressEvent[] = [];
  const deliver = vi.fn(async (event: ActivityPubBridgeIngressEvent) => {
    sent.push(event);
    return { objectId: `${ACTOR}/note/${sent.length}` };
  });
  const profile = { publish: vi.fn(async () => undefined), publishPictures: vi.fn(async (_commit: { rev: string }) => undefined) };
  const repo = {
    status: async () => ({ did: DID, active: true }),
    getRepoStatus: vi.fn(async (): Promise<never> => (await repo.status()) as never),
    listRecords: vi.fn(async ({ collection, cursor, limit = 50 }: { collection: string; cursor?: string; limit?: number }) => {
      if (collection === "app.bsky.actor.profile") {
        return { records: [{ uri: `at://${DID}/${collection}/self`, cid: "bafyprofile", value: { displayName: "Alice" } }] };
      }
      const key = (uri: string) => uri.split("/").pop()!;
      const after = records
        .filter(({ uri }) => !cursor || key(uri) > cursor)
        .sort((a, b) => (key(a.uri) < key(b.uri) ? -1 : 1))
        .slice(0, limit);
      return { records: after, ...(after.length === limit ? { cursor: key(after[after.length - 1]!.uri) } : {}) };
    }),
  };
  const make = () =>
    new OldPostsPublisher({
      redis,
      repo,
      profile,
      publishing: {
        pod: { deliver },
        links,
        ledger: new InMemoryProjectionLedger(),
        projectors: new CanonicalToActivityPubProjector(),
        translationContext,
        projectionContext,
        failures: redis,
      },
      didOf: async (id) => (id === "acct-1" ? DID : null),
      logger: { info: () => undefined, warn: () => undefined },
      pauseMs: 0,
      retryMs: 0,
      // The timer stays out of the way: the tests call run().
      everyMs: 1e8,
      now: () => MOVED,
    });
  const state = () => JSON.parse(redis.values.get(`protocol-bridge:old-posts:${DID}`)!) as OldPostsState;
  const waiting = () => redis.smembers("protocol-bridge:old-posts:waiting");
  const texts = () => sent.map((event) => String((event.activity["object"] as Record<string, unknown>)["content"]).replace(/<[^>]+>/g, ""));
  const moveIn = async () => {
    const publisher = make();
    await publisher.add("acct-1");
    await publisher.stop();
    return make();
  };
  return { redis, links, sent, deliver, profile, repo, state, waiting, texts, moveIn };
}

describe("the posts an account that moves here brings along", () => {
  const first = post(day(1), "first");
  const records = () => [
    post(day(3), "third"),
    first,
    post(day(2), "a reply to myself", { reply: { root: { uri: first.uri, cid: "c" }, parent: { uri: first.uri, cid: "c" } } }),
  ];
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(records()); });

  it("adds them quietly, under their own dates and in their threads", async () => {
    await (await t.moveIn()).run();
    expect(t.profile.publish).toHaveBeenCalledTimes(1);
    // The reply waits for its parent; the third needn't.
    expect(t.texts()).toEqual(["first", "third", "a reply to myself"]);
    for (const event of t.sent) expect(event.bridge.quiet).toBe(true);
    expect(t.sent[0]!.activity["object"]).toMatchObject({ published: "2024-01-02T00:00:00.000Z", attributedTo: ACTOR });
    expect(t.sent[2]!.activity["object"]).toMatchObject({ inReplyTo: `${ACTOR}/note/1` });
    expect(await t.links.byAtUri(first.uri)).toMatchObject({ activityPubObjectId: `${ACTOR}/note/1` });
    expect(t.state()).toMatchObject({ added: 3, failed: 0 });
    expect(await t.waiting()).toEqual([]);

    // Hearing of the move again starts nothing over.
    await (await t.moveIn()).run();
    expect(t.sent).toHaveLength(3);
    expect(t.profile.publishPictures).not.toHaveBeenCalled();

    // The profile's pictures only reached this server now: they are sent again, once, and the posts are not.
    const publisher = await t.moveIn();
    await publisher.add("acct-1", { mediaArrived: true });
    await publisher.stop();
    const next = await t.moveIn();
    await next.run();
    await next.run();
    expect(t.profile.publish).toHaveBeenCalledTimes(1);
    expect(t.profile.publishPictures).toHaveBeenCalledTimes(1);
    expect(t.profile.publishPictures.mock.calls[0]![0].rev).toMatch(/^pictures-/);
    expect(t.sent).toHaveLength(3);
    expect(await t.waiting()).toEqual([]);
  });

  it("leaves out what was written after the move, is there already, or answers a post that isn't there", async () => {
    const stranger = { uri: postUri("3kaaaaaaaaaa2", STRANGER), cid: "c" };
    t = setup([
      ...records(),
      post(day(4), "to a stranger", { reply: { root: stranger, parent: stranger } }),
      post(MOVED + 60_000, "new"),
      post(MOVED + 60_000, "new, with a key of its own", {}, "zz-own-key"),
    ]);
    await t.links.save({ atUri: first.uri, canonicalRefId: "ref", activityPubObjectId: `${ACTOR}/note/loud` });
    await (await t.moveIn()).run();
    expect(t.texts().sort()).toEqual(["a reply to myself", "third"]);
  });

  it("goes on where it was when the Pod could not be reached, and asks with the same id", async () => {
    const publisher = await t.moveIn();
    const answer = t.deliver.getMockImplementation()!;
    let down = false;
    const tried: string[] = [];
    t.deliver.mockImplementation(async (event) => {
      if (t.sent.length === 1 && !down) down = true;
      if (!down) return answer(event);
      tried.push(event.bridge.canonicalIntentId);
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });
    await publisher.run();
    expect(t.texts()).toEqual(["first"]);
    expect(new Set(tried).size).toBe(2);
    expect(tried).toHaveLength(6);
    expect(t.state()).toMatchObject({ added: 1, cursor: first.uri.split("/").pop() });
    expect(await t.waiting()).toEqual([DID]);

    t.deliver.mockImplementation(answer);
    await publisher.run();
    expect(t.texts().sort()).toEqual(["a reply to myself", "first", "third"]);
    expect(new Set([...tried, ...t.sent.slice(1).map(({ bridge }) => bridge.canonicalIntentId)]).size).toBe(2);
    expect(t.state()).toMatchObject({ added: 3, failed: 0 });
    expect(t.profile.publish).toHaveBeenCalledTimes(1);
  });

  it("passes over a post the Pod refuses", async () => {
    const answer = t.deliver.getMockImplementation()!;
    t.deliver.mockImplementationOnce(async () => {
      throw new ProtocolBridgeAdapterError("AP_BRIDGE_INGRESS_REJECTED", "no", 422, false);
    });
    t.deliver.mockImplementation(answer);
    await (await t.moveIn()).run();
    // The reply to it has nothing to answer either.
    expect(t.texts()).toEqual(["third"]);
    expect(t.state()).toMatchObject({ added: 1, failed: 1 });
  });

  it("waits while the account is switched off, and forgets one that is gone", async () => {
    const publisher = await t.moveIn();
    t.repo.status = async () => ({ did: DID, active: false });
    await publisher.run();
    expect(t.sent).toEqual([]);
    expect(await t.waiting()).toEqual([DID]);
    t.repo.status = async () => { throw new PodRepoError(404, "RepoNotFound", "gone"); };
    await publisher.run();
    expect(await t.waiting()).toEqual([]);
  });

  it("leaves an account alone that another instance is at", async () => {
    const publisher = await t.moveIn();
    t.redis.values.set("protocol-bridge:old-posts:lock", "someone else");
    await publisher.run();
    expect(t.sent).toEqual([]);
    expect(t.redis.values.get("protocol-bridge:old-posts:lock")).toBe("someone else");
  });

  it("adds a few side by side, and begins again after the last one that has none open before it", async () => {
    const all = Array.from({ length: 120 }, (_, n) => post(day(n), `post ${n}`));
    t = setup(all);
    const publisher = await t.moveIn();
    const answer = t.deliver.getMockImplementation()!;
    let open = 0;
    let most = 0;
    let fail = true;
    t.deliver.mockImplementation(async (event) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      open -= 1;
      if (fail && String((event.activity["object"] as { content?: string }).content).includes("post 60<")) {
        throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      }
      return answer(event);
    });
    await publisher.run();
    expect(most).toBe(3);
    expect(t.state().cursor).toBe(all[59]!.uri.split("/").pop());
    expect(await t.waiting()).toEqual([DID]);
    fail = false;
    await publisher.run();
    expect(t.sent).toHaveLength(120);
    expect(new Set(t.texts()).size).toBe(120);
    expect(t.state()).toMatchObject({ added: 120, failed: 0 });
    expect(await t.waiting()).toEqual([]);
  });

  it("lets the account go only when no post is on its way any more", async () => {
    t = setup(Array.from({ length: 6 }, (_, n) => post(day(n), `post ${n}`)));
    const publisher = await t.moveIn();
    const answer = t.deliver.getMockImplementation()!;
    const lock = "protocol-bridge:old-posts:lock";
    const heldAtTheEnd: boolean[] = [];
    t.deliver.mockImplementation(async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      heldAtTheEnd.push(t.redis.values.has(lock));
      return answer(event);
    });
    const get = t.redis.get;
    let looks = 0;
    t.redis.get = async (key: string) => {
      if (key === lock && (looks += 1) === 3) throw new Error("Redis went away");
      return get(key);
    };
    await publisher.run();
    expect(heldAtTheEnd).toEqual([true, true]);
    expect(t.redis.values.has(lock)).toBe(false);
    expect(await t.waiting()).toEqual([DID]);
  });

  it("gives another account its turn after a page", async () => {
    t = setup(Array.from({ length: 60 }, (_, n) => post(day(n), `post ${n}`)));
    const publisher = await t.moveIn();
    const other = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
    const turns: string[] = [];
    const listed = t.repo.listRecords.getMockImplementation()!;
    t.repo.listRecords.mockImplementation(async (query) => {
      const { did, collection } = query as unknown as { did: string; collection: string };
      if (collection === "app.bsky.feed.post") turns.push(did);
      return did === other ? { records: [] } : listed(query);
    });
    await t.redis.set(`protocol-bridge:old-posts:${other}`, JSON.stringify({ ...t.state(), canonicalAccountId: "acct-2" }));
    await t.redis.sadd("protocol-bridge:old-posts:waiting", other);
    await publisher.run();
    expect(turns).toEqual([DID, other, DID]);
    expect(t.sent).toHaveLength(60);
  });
});
