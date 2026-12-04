/**
 * Bluesky block lists (app.bsky.graph.listblock), honoured both ways:
 * subscribing from Settings / ATProto apps, membership from the list owner's
 * repo, mutual refusal at write time, incoming remote list blocks, and the
 * notices to ActivityPods.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { DefaultAtWriteNormalizer } from "../../writes/DefaultAtWriteNormalizer.js";
import { DefaultAtWritePolicyGate } from "../../writes/DefaultAtWritePolicyGate.js";
import { DefaultCanonicalClientWriteService } from "../../writes/DefaultCanonicalClientWriteService.js";
import { SUPPORTED_COLLECTIONS, type CanonicalMutationEnvelope } from "../../writes/AtWriteTypes.js";
import { DefaultAtProjectionWorker } from "../../projection/AtProjectionWorker.js";
import { InMemoryAtAliasStore, type AtAliasRecord } from "../../repo/AtAliasStore.js";
import { AtBlockRelationService } from "../AtBlockRelationService.js";
import { InMemoryAtBlockRelationStore } from "../AtBlockRelationStore.js";
import { InMemoryAtListBlockSubscriptionStore, RedisAtListBlockSubscriptionStore } from "../AtListBlockSubscriptionStore.js";
import { AtListMembershipResolver } from "../AtListMembershipResolver.js";
import { AtRemoteBlockChecker } from "../AtRemoteBlockChecker.js";
import { AtBlockWriteService } from "../AtBlockWriteService.js";
import { registerAtBlockInternalRoutes } from "../AtBlockInternalRoutes.js";
import { CURATELIST, FakeRemoteRepos, MODLIST } from "./fakeRemoteRepos.js";

const ALICE = "did:plc:alice"; // ours, hosted here
const BOB = "did:plc:bob"; // ours, hosted here
const MALLORY = "did:plc:mallory"; // remote
const LISTER = "did:plc:lister"; // remote list owner
const OWNER = "https://pod.example/alice";
const TOKEN = "internal-secret";

const bindings: Record<string, any> = {
  [ALICE]: { canonicalAccountId: OWNER, atprotoDid: ALICE, atprotoHandle: "alice.example.com", atprotoSource: "local", atprotoManaged: true, status: "active" },
  [BOB]: { canonicalAccountId: "https://pod.example/bob", atprotoDid: BOB, atprotoHandle: "bob.example.com", atprotoSource: "local", atprotoManaged: true, status: "active" },
};
const identityRepo = {
  getByAtprotoDid: vi.fn(async (did: string) => bindings[did] ?? null),
  getByCanonicalAccountId: vi.fn(async (id: string) => Object.values(bindings).find((b: any) => b.canonicalAccountId === id) ?? null),
  getByAtprotoHandle: vi.fn(async () => null),
};

function system() {
  const repos = new FakeRemoteRepos();
  const logger = { warn: vi.fn() };
  const notifier = { notify: vi.fn(async (_event: any) => undefined) };
  const subscriptions = new InMemoryAtListBlockSubscriptionStore();
  let relations!: AtBlockRelationService;
  const lists = new AtListMembershipResolver({
    reader: repos,
    logger,
    onChange: (change) => relations.handleListMembershipChange(change),
  });
  const remoteChecker = new AtRemoteBlockChecker({ reader: repos, lists, logger });
  relations = new AtBlockRelationService({
    store: new InMemoryAtBlockRelationStore(),
    listSubscriptions: subscriptions,
    lists,
    remoteChecker,
    identityRepo: identityRepo as any,
    notifier,
    logger,
    now: () => new Date("2026-12-04T12:00:00.000Z"),
  });
  return { repos, lists, relations, subscriptions, notifier, logger };
}

const listblock = (repoDid: string, rkey: string, subject: string, source: "network" | "local-repo" = "local-repo") => ({
  repoDid,
  operation: "create" as const,
  collection: "app.bsky.graph.listblock",
  rkey,
  record: { $type: "app.bsky.graph.listblock", subject, createdAt: "2026-12-04T09:00:00.000Z" },
  source,
});

describe("block lists in the relationship check", () => {
  it("our account's block list blocks every member, mutually, except the list owner", async () => {
    const { repos, relations, notifier } = system();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, MALLORY);
    repos.addListItem(LISTER, "i2", list, LISTER);

    await relations.observe(listblock(ALICE, "lb1", list));
    expect(notifier.notify).toHaveBeenCalledWith({
      event: "listblock.created",
      subscriberDid: ALICE,
      listUri: list,
      rkey: "lb1",
      uri: `at://${ALICE}/app.bsky.graph.listblock/lb1`,
      subscriberCanonicalAccountId: OWNER,
      source: "local-repo",
      occurredAt: "2026-12-04T12:00:00.000Z",
    });

    expect(await relations.relationship(ALICE, MALLORY)).toMatchObject({ blocking: true, blockingByList: list, blockedBy: false });
    expect(await relations.relationship(MALLORY, ALICE)).toMatchObject({ blocking: false, blockedBy: true, blockedByList: list });
    expect((await relations.relationship(ALICE, LISTER)).blocking).toBe(false);
  });

  it("a curation list blocks nobody", async () => {
    const { repos, relations } = system();
    const list = repos.addList(LISTER, "cur", CURATELIST);
    repos.addListItem(LISTER, "i1", list, MALLORY);
    await relations.observe(listblock(ALICE, "lb1", list));
    expect((await relations.relationship(ALICE, MALLORY)).blocking).toBe(false);
  });

  it("leaving the list (record deleted) ends it; a duplicate record keeps it", async () => {
    const { repos, relations, notifier } = system();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, MALLORY);
    await relations.observe(listblock(ALICE, "lb1", list));
    await relations.observe(listblock(ALICE, "lb2", list));
    await relations.observe({ ...listblock(ALICE, "lb1", list), operation: "delete", record: null });
    expect((await relations.relationship(ALICE, MALLORY)).blocking).toBe(true);
    await relations.observe({ ...listblock(ALICE, "lb2", list), operation: "delete", record: null });
    expect((await relations.relationship(ALICE, MALLORY)).blocking).toBe(false);
    expect(notifier.notify).toHaveBeenLastCalledWith(expect.objectContaining({ event: "listblock.deleted", listUri: list, rkey: "lb2" }));
  });

  it("an incoming remote list block: a remote account's listblock on a list naming our account (lazy repo read)", async () => {
    const { repos, relations } = system();
    const list = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", list, ALICE);
    repos.put(MALLORY, "app.bsky.graph.listblock", "lb1", { subject: list, createdAt: "x" });
    expect(await relations.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: true });
    expect(await relations.relationship(BOB, MALLORY)).toEqual({ blocking: false, blockedBy: false });
  });

  it("network listblock records of remote repos are not recorded as subscriptions, and a late network copy of ours is ignored", async () => {
    const { repos, relations, subscriptions } = system();
    const list = repos.addList(LISTER, "mod", MODLIST);
    await relations.observe(listblock(MALLORY, "lb1", list, "network"));
    await relations.observe(listblock(ALICE, "lb9", list, "network"));
    expect(await subscriptions.allLists()).toEqual([]);
  });

  it("membership changes of a subscribed list tell ActivityPods whose answers are stale", async () => {
    const { repos, relations, notifier, lists } = system();
    const list = repos.addList(LISTER, "mod", MODLIST);
    await relations.observe(listblock(ALICE, "lb1", list));
    await lists.resolve(list);
    await relations.observe({
      repoDid: LISTER,
      operation: "create",
      collection: "app.bsky.graph.listitem",
      rkey: "i5",
      record: { list, subject: BOB },
      source: "network",
    });
    expect(notifier.notify).toHaveBeenLastCalledWith({
      event: "list.members.changed",
      listUri: list,
      added: [BOB],
      removed: [],
      truncated: false,
      reset: false,
      subscriberCanonicalAccountIds: [OWNER],
      memberCanonicalAccountIds: ["https://pod.example/bob"],
      occurredAt: "2026-12-04T12:00:00.000Z",
    });
    expect((await relations.relationship(ALICE, BOB)).blocking).toBe(true);
    expect((await relations.relationship(BOB, ALICE)).blockedBy).toBe(true);
  });

  it("a listitem moved to another list of the owner stops blocking through the old list", async () => {
    const { repos, relations, notifier, lists } = system();
    const a = repos.addList(LISTER, "a", MODLIST);
    const b = repos.addList(LISTER, "b", MODLIST);
    repos.addListItem(LISTER, "i5", a, BOB);
    await relations.observe(listblock(ALICE, "lb1", a));
    await lists.resolve(a);
    await lists.resolve(b);
    expect((await relations.relationship(ALICE, BOB)).blocking).toBe(true);
    notifier.notify.mockClear();

    await relations.observe({
      repoDid: LISTER,
      operation: "update",
      collection: "app.bsky.graph.listitem",
      rkey: "i5",
      record: { list: b, subject: BOB },
      source: "network",
    });
    expect(await relations.relationship(ALICE, BOB)).toMatchObject({ blocking: false, blockedBy: false });
    expect(notifier.notify.mock.calls.map(([event]) => [event.event, event.listUri, event.added, event.removed])).toEqual([
      ["list.members.changed", a, [], [BOB]],
      ["list.members.changed", b, [BOB], []],
    ]);
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({
      listUri: a,
      subscriberCanonicalAccountIds: [OWNER],
      memberCanonicalAccountIds: ["https://pod.example/bob"],
    }));
  });

  const listBlockAlias = (canonicalRefId: string, rkey: string, subjectUri: string, deletedAt?: string): AtAliasRecord => ({
    canonicalRefId,
    canonicalType: "listblock",
    did: ALICE,
    collection: "app.bsky.graph.listblock",
    rkey,
    atUri: `at://${ALICE}/app.bsky.graph.listblock/${rkey}`,
    subjectUri,
    createdAt: "x",
    updatedAt: "x",
    ...(deletedAt ? { deletedAt } : {}),
  });

  /** The alias list as it was now (a copy), with reads of single aliases going to the live store. */
  async function snapshotOf(aliasStore: InMemoryAtAliasStore) {
    const snapshot = structuredClone(await aliasStore.listActive());
    return { listActive: async () => snapshot, getByCanonicalRefId: (id: string) => aliasStore.getByCanonicalRefId(id) };
  }

  it("listblock aliases of our repos are backfilled at start", async () => {
    const { relations, subscriptions } = system();
    const list = `at://${LISTER}/app.bsky.graph.list/mod`;
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put(listBlockAlias("x", "lb1", list));
    await aliasStore.put(listBlockAlias("y", "lb2", list, "x"));
    const result = await relations.backfillFromAliases(aliasStore);
    expect(result.recorded).toBe(1);
    expect(await subscriptions.listsOf(ALICE)).toEqual([list]);
  });

  it("the backfill never brings back a list left, or moved, after its snapshot", async () => {
    const { relations, subscriptions } = system();
    const list = `at://${LISTER}/app.bsky.graph.list/mod`;
    const other = `at://${LISTER}/app.bsky.graph.list/other`;
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put(listBlockAlias("x", "lb1", list));
    await aliasStore.put(listBlockAlias("y", "lb2", list));
    await relations.observe(listblock(ALICE, "lb1", list));
    await relations.observe(listblock(ALICE, "lb2", list));
    const stale = await snapshotOf(aliasStore);

    // lb1 deleted; lb2 rewritten (putRecord) to name another list.
    await aliasStore.markDeleted("x", "2026-12-04T09:00:00.000Z");
    await relations.observe({ ...listblock(ALICE, "lb1", list), operation: "delete", record: null });
    await aliasStore.put(listBlockAlias("y", "lb2", other));
    await relations.observe({ ...listblock(ALICE, "lb2", other), operation: "update" });
    expect(await subscriptions.listsOf(ALICE)).toEqual([other]);

    await relations.backfillFromAliases(stale);
    expect(await subscriptions.listsOf(ALICE)).toEqual([other]);
  });
});

describe("app.bsky.graph.listblock on the write path", () => {
  const auth = { canonicalAccountId: OWNER, did: ALICE, handle: "alice.example.com", scope: "full" } as any;
  const mutation = (mutationType: CanonicalMutationEnvelope["mutationType"], payload: Record<string, unknown>): CanonicalMutationEnvelope => ({
    clientMutationId: "m-1",
    canonicalAccountId: OWNER,
    mutationType,
    payload: { _atRepo: ALICE, _operation: "create", ...payload },
    submittedAt: "2026-12-04T10:00:00.000Z",
    source: "xrpc_client",
  });
  const list = `at://${LISTER}/app.bsky.graph.list/mod`;

  it("is a supported collection; the subject must be a list URI with a DID authority", async () => {
    expect(SUPPORTED_COLLECTIONS.has("app.bsky.graph.listblock")).toBe(true);
    const normalizer = new DefaultAtWriteNormalizer();
    expect((await normalizer.normalizeCreate({ repo: ALICE, collection: "app.bsky.graph.listblock", record: { subject: list } }, auth)).mutationType)
      .toBe("listblock_create");
    expect((await normalizer.normalizeDelete({ repo: ALICE, collection: "app.bsky.graph.listblock", rkey: "x" }, auth)).mutationType)
      .toBe("listblock_delete");

    const gate = new DefaultAtWritePolicyGate(
      { getByCanonicalAccountId: vi.fn().mockResolvedValue(bindings[ALICE]) } as any,
      new InMemoryAtAliasStore(),
    );
    expect(await gate.evaluate(mutation("listblock_create", { _collection: "app.bsky.graph.listblock", subject: list }), auth))
      .toEqual({ decision: "ACCEPT" });
    for (const subject of [`at://lister.example.com/app.bsky.graph.list/mod`, `at://${LISTER}/app.bsky.feed.post/x`, LISTER]) {
      expect(await gate.evaluate(mutation("listblock_create", { _collection: "app.bsky.graph.listblock", subject }), auth))
        .toMatchObject({ decision: "REJECT", reasonCode: "InvalidRequest" });
    }
  });

  function projection() {
    const aliasStore = new InMemoryAtAliasStore();
    const commitBuilder = { buildCommit: vi.fn(async (_s: unknown, ops: unknown[]) => ({ did: ALICE, rev: "2", commitCid: "c", ops })) };
    const worker = new DefaultAtProjectionWorker(
      { canProjectSocialAction: vi.fn().mockReturnValue({ allowed: true }) } as any,
      { getByCanonicalAccountId: vi.fn().mockResolvedValue(bindings[ALICE]) } as any,
      { getRepoState: vi.fn().mockResolvedValue({ did: ALICE, rev: "1", rootCid: "r", collections: [], status: "active" }), register: vi.fn(), update: vi.fn() } as any,
      {} as any, {} as any, {} as any,
      { postRkey: vi.fn().mockReturnValue("3kgen") } as any,
      aliasStore,
      commitBuilder as any,
      { persist: vi.fn().mockResolvedValue(undefined) } as any,
      { publish: vi.fn().mockResolvedValue(undefined) } as any,
      { mediaResolver: {}, facetBuilder: {}, embedBuilder: {}, recordRefResolver: {}, subjectResolver: {}, targetAliasResolver: {}, followSerializer: {}, likeSerializer: {}, repostSerializer: {} } as any,
    );
    const sys = system();
    const service = new DefaultCanonicalClientWriteService({
      projectionWorker: worker,
      aliasStore,
      resultStore: { publishResult: vi.fn().mockResolvedValue(undefined) } as any,
      identityRepo: { getByCanonicalAccountId: vi.fn().mockResolvedValue(bindings[ALICE]) } as any,
      blockObserver: sys.relations,
    });
    return { ...sys, aliasStore, commitBuilder, service };
  }

  it("commits the record, keeps its alias and records the subscription; delete ends it", async () => {
    const { aliasStore, commitBuilder, service, subscriptions } = projection();

    await service.applyClientMutation(mutation("listblock_create", {
      _collection: "app.bsky.graph.listblock",
      _rkey: "3klb",
      _bridgeCanonicalRefId: "lb-ref",
      subject: list,
      createdAt: "2026-12-04T09:00:00.000Z",
    }));
    expect(commitBuilder.buildCommit).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        opType: "create",
        collection: "app.bsky.graph.listblock",
        rkey: "3klb",
        record: { $type: "app.bsky.graph.listblock", subject: list, createdAt: "2026-12-04T09:00:00.000Z" },
      }),
    ]);
    expect(await aliasStore.getByCanonicalRefId("lb-ref")).toMatchObject({ canonicalType: "listblock", subjectUri: list, rkey: "3klb" });
    expect(await subscriptions.listsOf(ALICE)).toEqual([list]);

    await service.applyClientMutation({
      ...mutation("listblock_delete", { _collection: "app.bsky.graph.listblock", _rkey: "3klb", _operation: "delete" }),
      clientMutationId: "m-2",
    });
    expect(commitBuilder.buildCommit).toHaveBeenLastCalledWith(expect.anything(), [
      expect.objectContaining({ opType: "delete", collection: "app.bsky.graph.listblock", rkey: "3klb" }),
    ]);
    expect(await subscriptions.listsOf(ALICE)).toEqual([]);
  });

  it("putRecord over a listblock record moves that subscription: one alias, the old list left (announced)", async () => {
    const { aliasStore, commitBuilder, service, subscriptions, notifier } = projection();
    const other = `at://${LISTER}/app.bsky.graph.list/other`;
    await service.applyClientMutation(mutation("listblock_create", {
      _collection: "app.bsky.graph.listblock",
      _rkey: "3klb",
      subject: list,
      createdAt: "2026-12-04T09:00:00.000Z",
    }));
    const [first] = await aliasStore.listByDid(ALICE);
    notifier.notify.mockClear();

    await service.applyClientMutation({
      ...mutation("listblock_create", {
        _collection: "app.bsky.graph.listblock",
        _rkey: "3klb",
        _operation: "update",
        subject: other,
        createdAt: "2026-12-04T09:30:00.000Z",
      }),
      clientMutationId: "m-2",
    });
    expect(commitBuilder.buildCommit).toHaveBeenLastCalledWith(expect.anything(), [
      expect.objectContaining({ opType: "update", collection: "app.bsky.graph.listblock", rkey: "3klb" }),
    ]);
    const live = (await aliasStore.listByDid(ALICE)).filter((alias) => !alias.deletedAt);
    expect(live).toEqual([
      expect.objectContaining({ canonicalRefId: first!.canonicalRefId, rkey: "3klb", subjectUri: other, createdAt: first!.createdAt }),
    ]);
    expect(await subscriptions.listsOf(ALICE)).toEqual([other]);
    expect(notifier.notify.mock.calls.map(([event]) => [event.event, event.listUri])).toEqual([
      ["listblock.deleted", list],
      ["listblock.created", other],
    ]);

    // Deleting the record ends the one subscription it now holds.
    await service.applyClientMutation({
      ...mutation("listblock_delete", { _collection: "app.bsky.graph.listblock", _rkey: "3klb", _operation: "delete" }),
      clientMutationId: "m-3",
    });
    expect(await subscriptions.listsOf(ALICE)).toEqual([]);
    expect((await aliasStore.listByDid(ALICE)).filter((alias) => !alias.deletedAt)).toEqual([]);
  });

  it("an interaction with a list member is refused, both directions (incoming remote listblock too)", async () => {
    const { repos, relations } = system();
    const modlist = repos.addList(LISTER, "mod", MODLIST);
    repos.addListItem(LISTER, "i1", modlist, MALLORY);
    await relations.observe(listblock(ALICE, "lb1", modlist));
    const gate = new DefaultAtWritePolicyGate(
      { getByCanonicalAccountId: vi.fn().mockResolvedValue(bindings[ALICE]) } as any,
      new InMemoryAtAliasStore(),
      { blockRelations: relations, blockEnforcementEnabled: () => true },
    );
    const follow = (subject: string) => mutation("follow_create", { _collection: "app.bsky.graph.follow", subject });
    expect(await gate.evaluate(follow(MALLORY), auth)).toEqual({
      decision: "REJECT",
      reasonCode: "BlockedActor",
      message: `Cannot follow ${MALLORY}: you have blocked this account`,
    });

    // Someone else subscribes to a list that names Alice: Alice cannot reply to them either.
    const other = "did:plc:zed";
    const theirList = repos.addList(LISTER, "theirs", MODLIST);
    repos.addListItem(LISTER, "i2", theirList, ALICE);
    repos.put(other, "app.bsky.graph.listblock", "lb1", { subject: theirList, createdAt: "x" });
    const reply = mutation("post_create", {
      _collection: "app.bsky.feed.post",
      text: "hi",
      reply: { root: { uri: `at://${other}/app.bsky.feed.post/p` }, parent: { uri: `at://${other}/app.bsky.feed.post/p` } },
    });
    expect(await gate.evaluate(reply, auth)).toEqual({
      decision: "REJECT",
      reasonCode: "BlockedByActor",
      message: `Cannot reply to ${other}: this account has blocked you`,
    });
  });
});

describe("Settings block lists (AtBlockWriteService + internal routes)", () => {
  function writeHarness() {
    const sys = system();
    const aliasStore = new InMemoryAtAliasStore();
    // The write path as the gateway runs it: alias stored, then the record observed (block or listblock).
    const createRecord = vi.fn(async (input: any) => {
      const isBlock = input.collection === "app.bsky.graph.block";
      await aliasStore.put({
        canonicalRefId: input.record._bridgeCanonicalRefId,
        canonicalType: isBlock ? "block" : "listblock",
        did: ALICE,
        collection: input.collection,
        rkey: input.rkey,
        atUri: `at://${ALICE}/${input.collection}/${input.rkey}`,
        ...(isBlock ? { subjectDid: input.record.subject } : { subjectUri: input.record.subject }),
        createdAt: "2026-12-04T10:00:00.000Z",
        updatedAt: "2026-12-04T10:00:00.000Z",
      });
      await sys.relations.observe({
        repoDid: ALICE,
        operation: "create",
        collection: input.collection,
        rkey: input.rkey,
        record: { $type: input.collection, subject: input.record.subject, createdAt: input.record.createdAt },
        source: "local-repo",
      });
      return { uri: `at://${ALICE}/${input.collection}/${input.rkey}`, cid: "c" };
    });
    const deleteRecord = vi.fn(async (input: any) => {
      const alias = (await aliasStore.listByDid(ALICE)).find((a) => a.collection === input.collection && a.rkey === input.rkey)!;
      await aliasStore.markDeleted(alias.canonicalRefId, "2026-12-04T11:00:00.000Z");
      await sys.relations.observe({
        repoDid: ALICE,
        operation: "delete",
        collection: input.collection,
        rkey: input.rkey,
        record: null,
        source: "local-repo",
      });
    });
    const service = new AtBlockWriteService({
      writeGateway: { createRecord, deleteRecord } as any,
      identityRepo: identityRepo as any,
      aliasStore,
      identityResolver: {
        resolveHandleToDid: vi.fn(async (handle: string) => (handle === "lister.example.com" ? LISTER : null)),
        resolveDocument: vi.fn(async (did: string) => ({ did, didDocument: {}, handle: did === LISTER ? "lister.example.com" : null })),
      },
      lists: sys.lists,
      listSubscriptions: sys.subscriptions,
    });
    return { ...sys, service, createRecord, deleteRecord, aliasStore };
  }

  it("subscribe and unsubscribe are idempotent; a bsky.app link or a handle URI is resolved both ways", async () => {
    const { repos, service, createRecord, deleteRecord, relations } = writeHarness();
    const list = repos.addList(LISTER, "mod", MODLIST, "Spam");
    repos.addListItem(LISTER, "i1", list, MALLORY);

    const first = await service.subscribeList(OWNER, "https://bsky.app/profile/lister.example.com/lists/mod");
    expect(first).toMatchObject({ created: true, listUri: list, name: "Spam" });
    const again = await service.subscribeList(OWNER, list);
    expect(again).toMatchObject({ created: false, listUri: list });
    expect(createRecord).toHaveBeenCalledTimes(1);
    expect((await relations.relationship(ALICE, MALLORY)).blocking).toBe(true);

    expect(await service.listSubscriptions(OWNER)).toMatchObject({
      did: ALICE,
      lists: [{ listUri: list, name: "Spam", memberCount: 1, complete: true }],
      removed: [],
    });

    expect(await service.unsubscribeList(OWNER, "at://lister.example.com/app.bsky.graph.list/mod")).toEqual({ deleted: 1, listUri: list });
    expect(await service.unsubscribeList(OWNER, list)).toEqual({ deleted: 0, listUri: list });
    expect(deleteRecord).toHaveBeenCalledTimes(1);
    expect((await relations.relationship(ALICE, MALLORY)).blocking).toBe(false);
    expect((await service.listSubscriptions(OWNER)).removed).toEqual([{ listUri: list, deletedAt: "2026-12-04T11:00:00.000Z" }]);
  });

  it("a direct block made while the subject is list-blocked is written, and outlives the list", async () => {
    const { repos, service, createRecord, deleteRecord, relations } = writeHarness();
    const list = repos.addList(LISTER, "mod", MODLIST, "Spam");
    repos.addListItem(LISTER, "i1", list, MALLORY);
    await service.subscribeList(OWNER, list);
    expect(await relations.relationship(ALICE, MALLORY)).toMatchObject({ blocking: true, blockingByList: list });

    // Blocked through the list only: an explicit block from Settings still writes its own record.
    const blocked = await service.block(OWNER, MALLORY);
    expect(blocked).toMatchObject({ created: true, subjectDid: MALLORY });
    expect(createRecord).toHaveBeenLastCalledWith(
      expect.objectContaining({ collection: "app.bsky.graph.block", record: expect.objectContaining({ subject: MALLORY }) }),
      expect.anything(),
    );
    expect((await service.block(OWNER, MALLORY)).created).toBe(false); // and only once

    // Leaving the list keeps the block the owner asked for.
    expect(await service.unsubscribeList(OWNER, list)).toEqual({ deleted: 1, listUri: list });
    const after = await relations.relationship(ALICE, MALLORY);
    expect(after.blocking).toBe(true);
    expect(after.blockingByList).toBeUndefined();
    expect((await service.list(OWNER)).blocks.map((block) => block.subjectDid)).toEqual([MALLORY]);

    // So does the list owner taking the subject off the list.
    await service.subscribeList(OWNER, list);
    await relations.observe({
      repoDid: LISTER,
      operation: "delete",
      collection: "app.bsky.graph.listitem",
      rkey: "i1",
      record: null,
      source: "network",
    });
    expect((await relations.relationship(ALICE, MALLORY)).blocking).toBe(true);

    // Unblocking deletes the block record only; the list subscription stays.
    repos.addListItem(LISTER, "i2", list, MALLORY);
    await relations.observe({
      repoDid: LISTER,
      operation: "create",
      collection: "app.bsky.graph.listitem",
      rkey: "i2",
      record: { list, subject: MALLORY },
      source: "network",
    });
    deleteRecord.mockClear();
    expect(await service.unblock(OWNER, MALLORY)).toEqual({ deleted: 1, subjectDid: MALLORY });
    expect(deleteRecord).toHaveBeenCalledTimes(1);
    expect(deleteRecord).toHaveBeenCalledWith(expect.objectContaining({ collection: "app.bsky.graph.block" }), expect.anything());
    expect((await service.listSubscriptions(OWNER)).lists.map((entry) => entry.listUri)).toEqual([list]);
    expect(await relations.relationship(ALICE, MALLORY)).toMatchObject({ blocking: true, blockingByList: list });
  });

  it("only moderation lists can be subscribed to", async () => {
    const { repos, service, createRecord } = writeHarness();
    const curated = repos.addList(LISTER, "cur", CURATELIST);
    await expect(service.subscribeList(OWNER, curated)).rejects.toMatchObject({ status: 400, code: "NotAModerationList" });
    await expect(service.subscribeList(OWNER, `at://${LISTER}/app.bsky.graph.list/none`)).rejects.toMatchObject({ status: 404, code: "ListNotFound" });
    repos.failing.add(LISTER);
    await expect(service.subscribeList(OWNER, `at://${LISTER}/app.bsky.graph.list/other`)).rejects.toMatchObject({ status: 502, code: "ListUnavailable" });
    await expect(service.subscribeList(OWNER, "https://example.com/not-a-list")).rejects.toMatchObject({ status: 400, code: "InvalidList" });
    expect(createRecord).not.toHaveBeenCalled();
  });

  it("internal routes: subscribe, list, remove (internal token)", async () => {
    const { repos, service, relations } = writeHarness();
    const list = repos.addList(LISTER, "mod", MODLIST, "Spam");
    const server = Fastify();
    registerAtBlockInternalRoutes(server, { bearerToken: TOKEN, writeService: service, relations, identityRepo: identityRepo as any });
    const headers = { authorization: `Bearer ${TOKEN}` };

    expect((await server.inject({ method: "POST", url: "/api/internal/atproto/blocks/lists", payload: { canonicalAccountId: OWNER, list } })).statusCode)
      .toBe(401);
    const created = await server.inject({ method: "POST", url: "/api/internal/atproto/blocks/lists", headers, payload: { canonicalAccountId: OWNER, list } });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ created: true, listUri: list });
    const listed = await server.inject({ method: "GET", url: `/api/internal/atproto/blocks/lists?canonicalAccountId=${encodeURIComponent(OWNER)}`, headers });
    expect(listed.json().lists).toHaveLength(1);
    const removed = await server.inject({ method: "POST", url: "/api/internal/atproto/blocks/lists/remove", headers, payload: { canonicalAccountId: OWNER, list } });
    expect(removed.json()).toEqual({ deleted: 1, listUri: list });
    const curated = repos.addList(LISTER, "cur", CURATELIST);
    const refused = await server.inject({ method: "POST", url: "/api/internal/atproto/blocks/lists", headers, payload: { canonicalAccountId: OWNER, list: curated } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toBe("NotAModerationList");
  });
});

describe("RedisAtListBlockSubscriptionStore", () => {
  it("keeps records, pairs and the reverse index in step", async () => {
    const strings = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const set = (key: string) => {
      let value = sets.get(key);
      if (!value) {
        value = new Set();
        sets.set(key, value);
      }
      return value;
    };
    const redis = {
      get: async (key: string) => strings.get(key) ?? null,
      set: async (key: string, value: string) => strings.set(key, value),
      del: async (key: string) => strings.delete(key),
      sadd: async (key: string, member: string) => set(key).add(member),
      srem: async (key: string, member: string) => set(key).delete(member),
      scard: async (key: string) => set(key).size,
      smembers: async (key: string) => [...set(key)],
    };
    const store = new RedisAtListBlockSubscriptionStore(redis);
    const list = `at://${LISTER}/app.bsky.graph.list/mod`;
    expect(await store.put(ALICE, "a", list)).toBe(true);
    expect(await store.put(ALICE, "a", list)).toBe(false);
    expect(await store.put(ALICE, "b", list)).toBe(true);
    expect(await store.put(BOB, "c", list)).toBe(true);
    expect(await store.subscribersOf(list)).toEqual([ALICE, BOB]);
    expect(await store.remove(ALICE, "a")).toBe(list);
    expect(await store.listsOf(ALICE)).toEqual([list]);
    await store.remove(ALICE, "b");
    expect(await store.listsOf(ALICE)).toEqual([]);
    expect(await store.allLists()).toEqual([list]);
    await store.remove(BOB, "c");
    expect(await store.allLists()).toEqual([]);
    expect(await store.remove(BOB, "c")).toBeNull();
  });
});
