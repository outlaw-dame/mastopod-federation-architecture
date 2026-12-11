/**
 * app.bsky.graph.block on the native write path (normalizer -> policy gate ->
 * canonical write service -> projection), and interactions refused across a
 * block at write time.
 */
import { describe, expect, it, vi } from "vitest";
import { recordingRepoWriter } from '../../repo/tests/recordingRepoWriter.js';
import { DefaultAtWriteNormalizer } from "../../writes/DefaultAtWriteNormalizer.js";
import { DefaultAtWritePolicyGate } from "../../writes/DefaultAtWritePolicyGate.js";
import { DefaultAtWriteGateway } from "../../writes/DefaultAtWriteGateway.js";
import { DefaultCanonicalClientWriteService } from "../../writes/DefaultCanonicalClientWriteService.js";
import { SUPPORTED_COLLECTIONS, type CanonicalMutationEnvelope } from "../../writes/AtWriteTypes.js";
import { DefaultAtProjectionWorker } from "../../projection/AtProjectionWorker.js";
import { InMemoryAtAliasStore } from "../../repo/AtAliasStore.js";
import { XrpcError } from "../../xrpc/middleware/XrpcErrorMapper.js";
import { AtBlockRelationService } from "../AtBlockRelationService.js";
import { AtBlockWriteService, blockCanonicalRefId, blockRkey } from "../AtBlockWriteService.js";
import { InMemoryAtBlockRelationStore } from "../AtBlockRelationStore.js";

const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const CAROL = "did:plc:carol";
const OWNER = "acct:alice";
const auth = { canonicalAccountId: OWNER, did: ALICE, handle: "alice.example.com", scope: "full" } as any;
const activeBinding = {
  canonicalAccountId: OWNER,
  atprotoDid: ALICE,
  atprotoHandle: "alice.example.com",
  atprotoSource: "local",
  atprotoManaged: true,
  status: "active",
};

function mutation(mutationType: CanonicalMutationEnvelope["mutationType"], payload: Record<string, unknown>): CanonicalMutationEnvelope {
  return {
    clientMutationId: "m-1",
    canonicalAccountId: OWNER,
    mutationType,
    payload: { _atRepo: ALICE, _operation: "create", ...payload },
    submittedAt: "2026-12-04T10:00:00.000Z",
    source: "xrpc_client",
  };
}

function gateWith(relationship: { blocking: boolean; blockedBy: boolean } | Error, options: { enabled?: boolean } = {}) {
  const relations = {
    relationship: vi.fn(async () => {
      if (relationship instanceof Error) throw relationship;
      return relationship;
    }),
  };
  const logger = { warn: vi.fn() };
  const gate = new DefaultAtWritePolicyGate(
    { getByCanonicalAccountId: vi.fn().mockResolvedValue(activeBinding) } as any,
    new InMemoryAtAliasStore(),
    {
      blockRelations: relations,
      blockEnforcementEnabled: () => options.enabled ?? true,
      logger,
    },
  );
  return { gate, relations, logger };
}

const post = (extra: Record<string, unknown>) =>
  mutation("post_create", { _collection: "app.bsky.feed.post", $type: "app.bsky.feed.post", text: "hi", ...extra });

describe("app.bsky.graph.block on the write path", () => {
  it("is a supported collection with create and delete mutations", async () => {
    expect(SUPPORTED_COLLECTIONS.has("app.bsky.graph.block")).toBe(true);
    const normalizer = new DefaultAtWriteNormalizer();
    const created = await normalizer.normalizeCreate(
      { repo: ALICE, collection: "app.bsky.graph.block", record: { $type: "app.bsky.graph.block", subject: BOB } },
      auth,
    );
    expect(created.mutationType).toBe("block_create");
    const deleted = await normalizer.normalizeDelete(
      { repo: ALICE, collection: "app.bsky.graph.block", rkey: "3kblock" },
      auth,
    );
    expect(deleted.mutationType).toBe("block_delete");
  });

  it("policy: a block names another account's DID", async () => {
    const { gate } = gateWith({ blocking: false, blockedBy: false });
    expect(await gate.evaluate(mutation("block_create", { _collection: "app.bsky.graph.block", subject: BOB }), auth))
      .toEqual({ decision: "ACCEPT" });
    expect(await gate.evaluate(mutation("block_create", { _collection: "app.bsky.graph.block", subject: "bob.example.com" }), auth))
      .toMatchObject({ decision: "REJECT", reasonCode: "InvalidRequest" });
    expect(await gate.evaluate(mutation("block_create", { _collection: "app.bsky.graph.block", subject: ALICE }), auth))
      .toMatchObject({ decision: "REJECT", reasonCode: "InvalidRequest", message: "An account cannot block itself" });
  });

  it("policy: deleting a block needs the record to have been written here", async () => {
    const aliasStore = new InMemoryAtAliasStore();
    const gate = new DefaultAtWritePolicyGate(
      { getByCanonicalAccountId: vi.fn().mockResolvedValue(activeBinding) } as any,
      aliasStore,
    );
    const del = mutation("block_delete", { _collection: "app.bsky.graph.block", _rkey: "3kblock", _operation: "delete" });
    expect((await gate.evaluate(del, auth)).decision).toBe("REJECT");
    await aliasStore.put({
      canonicalRefId: "b1",
      canonicalType: "block",
      did: ALICE,
      collection: "app.bsky.graph.block",
      rkey: "3kblock",
      atUri: `at://${ALICE}/app.bsky.graph.block/3kblock`,
      subjectDid: BOB,
      createdAt: "x",
      updatedAt: "x",
    });
    expect(await gate.evaluate(del, auth)).toEqual({ decision: "ACCEPT" });
  });

  it("refuses likes, reposts, replies, quotes and mentions aimed at an account the author blocked", async () => {
    const { gate } = gateWith({ blocking: true, blockedBy: false });
    const subject = { uri: `at://${BOB}/app.bsky.feed.post/3kpost`, cid: "bafy" };
    const cases: Array<[CanonicalMutationEnvelope, string]> = [
      [mutation("like_create", { _collection: "app.bsky.feed.like", subject }), "like a post by"],
      [mutation("repost_create", { _collection: "app.bsky.feed.repost", subject }), "repost a post by"],
      [post({ reply: { root: subject, parent: subject } }), "reply to"],
      [post({ embed: { $type: "app.bsky.embed.record", record: subject } }), "quote"],
      [post({ embed: { $type: "app.bsky.embed.recordWithMedia", record: { record: subject }, media: {} } }), "quote"],
      [post({ facets: [{ index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: "app.bsky.richtext.facet#mention", did: BOB }] }] }), "mention"],
    ];
    for (const [write, verb] of cases) {
      expect(await gate.evaluate(write, auth)).toEqual({
        decision: "REJECT",
        reasonCode: "BlockedActor",
        message: `Cannot ${verb} ${BOB}: you have blocked this account`,
      });
    }
  });

  it("refuses them just the same when the other account blocked the author (mutual)", async () => {
    const { gate, relations } = gateWith({ blocking: false, blockedBy: true });
    const decision = await gate.evaluate(
      mutation("like_create", { _collection: "app.bsky.feed.like", subject: { uri: `at://${BOB}/app.bsky.feed.post/3k`, cid: "c" } }),
      auth,
    );
    expect(decision).toEqual({
      decision: "REJECT",
      reasonCode: "BlockedByActor",
      message: `Cannot like a post by ${BOB}: this account has blocked you`,
    });
    expect(relations.relationship).toHaveBeenCalledWith(ALICE, BOB);
  });

  it("refuses a new follow of an account in a block relationship, both directions", async () => {
    const follow = mutation("follow_create", { _collection: "app.bsky.graph.follow", subject: BOB });

    const blocking = gateWith({ blocking: true, blockedBy: false });
    expect(await blocking.gate.evaluate(follow, auth)).toEqual({
      decision: "REJECT",
      reasonCode: "BlockedActor",
      message: `Cannot follow ${BOB}: you have blocked this account`,
    });
    expect(blocking.relations.relationship).toHaveBeenCalledWith(ALICE, BOB);

    const blockedBy = gateWith({ blocking: false, blockedBy: true });
    expect(await blockedBy.gate.evaluate(follow, auth)).toEqual({
      decision: "REJECT",
      reasonCode: "BlockedByActor",
      message: `Cannot follow ${BOB}: this account has blocked you`,
    });

    const off = gateWith({ blocking: true, blockedBy: true }, { enabled: false });
    expect(await off.gate.evaluate(follow, auth)).toEqual({ decision: "ACCEPT" });
  });

  it("leaves existing follows alone: deleting a follow is never refused for a block", async () => {
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put({
      canonicalRefId: "f1",
      canonicalType: "follow",
      did: ALICE,
      collection: "app.bsky.graph.follow",
      rkey: "3kfollow",
      atUri: `at://${ALICE}/app.bsky.graph.follow/3kfollow`,
      subjectDid: BOB,
      createdAt: "x",
      updatedAt: "x",
    });
    const relations = { relationship: vi.fn().mockResolvedValue({ blocking: true, blockedBy: true }) };
    const gate = new DefaultAtWritePolicyGate(
      { getByCanonicalAccountId: vi.fn().mockResolvedValue(activeBinding) } as any,
      aliasStore,
      { blockRelations: relations, blockEnforcementEnabled: () => true },
    );
    const unfollow = mutation("follow_delete", { _collection: "app.bsky.graph.follow", _rkey: "3kfollow", _operation: "delete" });
    expect(await gate.evaluate(unfollow, auth)).toEqual({ decision: "ACCEPT" });
    expect(relations.relationship).not.toHaveBeenCalled();
  });

  it("accepts interactions outside a block", async () => {
    const clear = gateWith({ blocking: false, blockedBy: false });
    expect(await clear.gate.evaluate(mutation("follow_create", { _collection: "app.bsky.graph.follow", subject: BOB }), auth))
      .toEqual({ decision: "ACCEPT" });
    expect(await clear.gate.evaluate(post({ reply: { root: { uri: `at://${BOB}/app.bsky.feed.post/3k` }, parent: { uri: `at://${BOB}/app.bsky.feed.post/3k` } } }), auth))
      .toEqual({ decision: "ACCEPT" });
  });

  it("does not check the author's own content, and AT_BLOCK_ENFORCEMENT=false turns the refusal off", async () => {
    const self = gateWith({ blocking: true, blockedBy: true });
    expect(await self.gate.evaluate(post({ reply: { root: { uri: `at://${ALICE}/app.bsky.feed.post/3k` }, parent: { uri: `at://${ALICE}/app.bsky.feed.post/3k` } } }), auth))
      .toEqual({ decision: "ACCEPT" });

    const off = gateWith({ blocking: true, blockedBy: true }, { enabled: false });
    expect(await off.gate.evaluate(mutation("like_create", { _collection: "app.bsky.feed.like", subject: { uri: `at://${BOB}/app.bsky.feed.post/3k` } }), auth))
      .toEqual({ decision: "ACCEPT" });
    expect(off.relations.relationship).not.toHaveBeenCalled();
  });

  it("fails open when the block check cannot run (logged)", async () => {
    const { gate, logger } = gateWith(new Error("redis down"));
    expect(await gate.evaluate(mutation("like_create", { _collection: "app.bsky.feed.like", subject: { uri: `at://${BOB}/app.bsky.feed.post/3k` } }), auth))
      .toEqual({ decision: "ACCEPT" });
    expect(logger.warn).toHaveBeenCalledWith(
      "[at-blocks] block check failed, allowing the write",
      expect.objectContaining({ actorDid: ALICE, targetDid: BOB, error: "redis down" }),
    );
  });

  it("the gateway answers a refused interaction with a clear XRPC error", async () => {
    const { gate } = gateWith({ blocking: false, blockedBy: true });
    const writeService = { applyClientMutation: vi.fn() };
    const gateway = new DefaultAtWriteGateway({
      normalizer: new DefaultAtWriteNormalizer(),
      policyGate: gate,
      writeService,
      resultStore: { waitForResult: vi.fn().mockResolvedValue(null) } as any,
    });
    const attempt = gateway.createRecord(
      {
        repo: ALICE,
        collection: "app.bsky.feed.like",
        record: { $type: "app.bsky.feed.like", subject: { uri: `at://${BOB}/app.bsky.feed.post/3k`, cid: "c" } },
      },
      auth,
    );
    await expect(attempt).rejects.toBeInstanceOf(XrpcError);
    await expect(attempt).rejects.toMatchObject({ status: 400, error: "BlockedByActor" });

    // The same gateway serves ATProto apps (XRPC) and projected ActivityPub follows (AtprotoWriteGatewayPort).
    await expect(
      gateway.createRecord(
        {
          repo: ALICE,
          collection: "app.bsky.graph.follow",
          record: { $type: "app.bsky.graph.follow", subject: BOB, createdAt: "2026-12-04T10:00:00.000Z" },
        },
        auth,
      ),
    ).rejects.toMatchObject({ status: 400, error: "BlockedByActor", message: `Cannot follow ${BOB}: this account has blocked you` });
    expect(writeService.applyClientMutation).not.toHaveBeenCalled();
  });
});

describe("block records through the canonical write service and projection", () => {
  function projectionHarness() {
    const aliasStore = new InMemoryAtAliasStore();
    const repoWriter = recordingRepoWriter();
    const identityRepo = { getByCanonicalAccountId: vi.fn().mockResolvedValue(activeBinding) };
    const worker = new DefaultAtProjectionWorker(
      { canProjectSocialAction: vi.fn().mockReturnValue({ allowed: true }) } as any,
      identityRepo as any,
      repoWriter as any,
      {} as any,
      {} as any,
      {} as any,
      { postRkey: vi.fn().mockReturnValue("3kgenerated") } as any,
      aliasStore,
      { publish: vi.fn().mockResolvedValue(undefined) } as any,
      {
        mediaResolver: {} as any,
        facetBuilder: {} as any,
        embedBuilder: {} as any,
        recordRefResolver: {} as any,
        subjectResolver: {} as any,
        targetAliasResolver: {} as any,
        followSerializer: {} as any,
        likeSerializer: {} as any,
        repostSerializer: {} as any,
      });
    const notifier = { notify: vi.fn(async (_event: any) => undefined) };
    const relations = new AtBlockRelationService({
      store: new InMemoryAtBlockRelationStore(),
      identityRepo: { getByAtprotoDid: vi.fn(async (did: string) => (did === ALICE ? activeBinding : null)) as any },
      notifier,
    });
    const resultStore = { publishResult: vi.fn().mockResolvedValue(undefined) };
    const service = new DefaultCanonicalClientWriteService({
      projectionWorker: worker,
      aliasStore,
      resultStore: resultStore as any,
      identityRepo: identityRepo as any,
      blockObserver: relations,
    });
    return { service, aliasStore, repoWriter, relations, resultStore, notifier };
  }

  /** Settings blocks (AtBlockWriteService) through the real normalizer and canonical write service. */
  function settingsOver(harness: ReturnType<typeof projectionHarness>) {
    const normalizer = new DefaultAtWriteNormalizer();
    const writeGateway = {
      createRecord: vi.fn(async (input: any, session: any) => {
        await harness.service.applyClientMutation(await normalizer.normalizeCreate(input, session));
        return { uri: `at://${input.repo}/${input.collection}/${input.rkey}`, cid: "c" };
      }),
      deleteRecord: vi.fn(async (input: any, session: any) => {
        await harness.service.applyClientMutation(await normalizer.normalizeDelete(input, session));
        return {};
      }),
    };
    return new AtBlockWriteService({
      writeGateway,
      identityRepo: {
        getByCanonicalAccountId: vi.fn(async (id: string) => (id === OWNER ? (activeBinding as any) : null)),
        getByAtprotoHandle: vi.fn().mockResolvedValue(null),
      },
      aliasStore: harness.aliasStore,
      repo: harness.repoWriter,
    });
  }

  const put = (rkey: string, subject: string, clientMutationId: string): CanonicalMutationEnvelope => ({
    ...mutation("block_create", {
      _collection: "app.bsky.graph.block",
      _rkey: rkey,
      _operation: "update",
      $type: "app.bsky.graph.block",
      subject,
      createdAt: "2026-12-04T09:30:00.000Z",
    }),
    clientMutationId,
  });

  it("commits an app.bsky.graph.block record, keeps its alias and records the block", async () => {
    const { service, aliasStore, repoWriter, relations, resultStore } = projectionHarness();

    await service.applyClientMutation(
      mutation("block_create", {
        _collection: "app.bsky.graph.block",
        _rkey: "3kblock",
        _bridgeCanonicalRefId: "block-ref-1",
        $type: "app.bsky.graph.block",
        subject: BOB,
        createdAt: "2026-12-04T09:00:00.000Z",
      }),
    );

    expect(repoWriter.commit).toHaveBeenCalledWith([
      expect.objectContaining({
        opType: "create",
        collection: "app.bsky.graph.block",
        rkey: "3kblock",
        record: { $type: "app.bsky.graph.block", subject: BOB, createdAt: "2026-12-04T09:00:00.000Z" },
      }),
    ],
      expect.anything(),
    );
    expect(await aliasStore.getByCanonicalRefId("block-ref-1")).toMatchObject({
      canonicalType: "block",
      collection: "app.bsky.graph.block",
      rkey: "3kblock",
      subjectDid: BOB,
    });
    expect(resultStore.publishResult).toHaveBeenCalledWith("m-1", expect.objectContaining({
      uri: `at://${ALICE}/app.bsky.graph.block/3kblock`,
    }));
    expect(await relations.relationship(ALICE, BOB)).toEqual({ blocking: true, blockedBy: false });

    await service.applyClientMutation({
      ...mutation("block_delete", { _collection: "app.bsky.graph.block", _rkey: "3kblock", _operation: "delete" }),
      clientMutationId: "m-2",
    });

    expect(repoWriter.commit).toHaveBeenLastCalledWith([
      expect.objectContaining({ opType: "delete", collection: "app.bsky.graph.block", rkey: "3kblock" }),
    ],
      expect.anything(),
    );
    expect((await aliasStore.getByCanonicalRefId("block-ref-1"))?.deletedAt).toBeTruthy();
    expect(await relations.relationship(ALICE, BOB)).toEqual({ blocking: false, blockedBy: false });
  });

  it("putRecord over a block record replaces it: one alias, the old block ends (announced), the new one begins", async () => {
    const harness = projectionHarness();
    const { service, aliasStore, repoWriter, relations, notifier, resultStore } = harness;
    await service.applyClientMutation(
      mutation("block_create", { _collection: "app.bsky.graph.block", _rkey: "3kblock", subject: BOB, createdAt: "2026-12-04T09:00:00.000Z" }),
    );
    const [first] = await aliasStore.listByDid(ALICE);
    notifier.notify.mockClear();

    await service.applyClientMutation(put("3kblock", CAROL, "m-2"));

    expect(repoWriter.commit).toHaveBeenLastCalledWith([
      expect.objectContaining({
        opType: "update",
        collection: "app.bsky.graph.block",
        rkey: "3kblock",
        record: { $type: "app.bsky.graph.block", subject: CAROL, createdAt: "2026-12-04T09:30:00.000Z" },
      }),
    ],
      expect.anything(),
    );
    const live = (await aliasStore.listByDid(ALICE)).filter((alias) => !alias.deletedAt);
    expect(live).toEqual([
      expect.objectContaining({ canonicalRefId: first!.canonicalRefId, rkey: "3kblock", subjectDid: CAROL, createdAt: first!.createdAt }),
    ]);
    expect(resultStore.publishResult).toHaveBeenLastCalledWith("m-2", expect.objectContaining({ uri: `at://${ALICE}/app.bsky.graph.block/3kblock` }));
    expect(await relations.relationship(ALICE, BOB)).toEqual({ blocking: false, blockedBy: false });
    expect(await relations.relationship(ALICE, CAROL)).toEqual({ blocking: true, blockedBy: false });
    expect(notifier.notify.mock.calls.map(([event]) => [event.event, event.subjectDid, event.rkey])).toEqual([
      ["block.deleted", BOB, "3kblock"],
      ["block.created", CAROL, "3kblock"],
    ]);

    // Settings sees one block, of the new subject; unblocking the old one leaves the record that now blocks the new.
    const settings = settingsOver(harness);
    expect((await settings.list(OWNER)).blocks.map((block) => block.subjectDid)).toEqual([CAROL]);
    expect(await settings.unblock(OWNER, BOB)).toEqual({ deleted: 0, subjectDid: BOB });
    expect(await relations.relationship(ALICE, CAROL)).toEqual({ blocking: true, blockedBy: false });
    expect(await settings.unblock(OWNER, CAROL)).toEqual({ deleted: 1, subjectDid: CAROL });
    expect(await relations.relationship(ALICE, CAROL)).toEqual({ blocking: false, blockedBy: false });
    expect(repoWriter.commit).toHaveBeenLastCalledWith([
      expect.objectContaining({ opType: "delete", collection: "app.bsky.graph.block", rkey: "3kblock" }),
    ],
      expect.anything(),
    );
  });

  it("a putRecord to a record key with no record yet is a create; a create never takes over another record", async () => {
    const { service, aliasStore, repoWriter, relations } = projectionHarness();
    await service.applyClientMutation(put("3knew", BOB, "m-1"));
    expect(repoWriter.commit).toHaveBeenLastCalledWith([
      expect.objectContaining({ opType: "create", rkey: "3knew" }),
    ],
      expect.anything(),
    );
    await service.applyClientMutation({
      ...mutation("block_create", { _collection: "app.bsky.graph.block", _rkey: "3kother", subject: CAROL }),
      clientMutationId: "m-2",
    });
    const live = (await aliasStore.listByDid(ALICE)).filter((alias) => !alias.deletedAt);
    expect(live.map((alias) => [alias.rkey, alias.subjectDid])).toEqual([["3knew", BOB], ["3kother", CAROL]]);
    expect(new Set(live.map((alias) => alias.canonicalRefId)).size).toBe(2);
    expect((await relations.relationship(ALICE, BOB)).blocking).toBe(true);
    expect((await relations.relationship(ALICE, CAROL)).blocking).toBe(true);
  });

  it("Settings: a block whose derived record an app has pointed at someone else gets a record of its own", async () => {
    const harness = projectionHarness();
    const { relations } = harness;
    const settings = settingsOver(harness);
    const derived = blockRkey(blockCanonicalRefId(ALICE, BOB));
    expect(await settings.block(OWNER, BOB)).toMatchObject({ created: true, rkey: derived });

    // An ATProto app rewrites that record to block CAROL instead.
    await harness.service.applyClientMutation(put(derived, CAROL, "m-9"));
    expect((await relations.relationship(ALICE, BOB)).blocking).toBe(false);

    const again = await settings.block(OWNER, BOB);
    expect(again.created).toBe(true);
    expect(again.rkey).not.toBe(derived);
    expect(await relations.relationship(ALICE, BOB)).toEqual({ blocking: true, blockedBy: false });
    expect(await relations.relationship(ALICE, CAROL)).toEqual({ blocking: true, blockedBy: false });
    expect((await settings.list(OWNER)).blocks.map((block) => [block.rkey, block.subjectDid])).toEqual([
      [derived, CAROL],
      [again.rkey, BOB],
    ]);
    expect((await settings.block(OWNER, BOB)).created).toBe(false); // idempotent from here
  });

  it("Settings: a block whose first commit failed is written again, not reported as already blocked", async () => {
    const harness = projectionHarness();
    const settings = settingsOver(harness);
    const derived = blockRkey(blockCanonicalRefId(ALICE, BOB));
    harness.repoWriter.commit.mockRejectedValueOnce(new Error("shard unavailable"));
    await expect(settings.block(OWNER, BOB)).rejects.toThrow("shard unavailable");
    // The alias was written before the failed commit; the repository holds no record.
    expect((await harness.aliasStore.getByCanonicalRefId(blockCanonicalRefId(ALICE, BOB)))?.deletedAt).toBeFalsy();
    expect(await harness.repoWriter.recordExists(ALICE, "app.bsky.graph.block", derived)).toBe(false);

    expect(await settings.block(OWNER, BOB)).toMatchObject({ created: true, rkey: derived });
    expect(harness.repoWriter.commit).toHaveBeenLastCalledWith([
      expect.objectContaining({ opType: "create", rkey: derived }),
    ],
      expect.anything(),
    );
    expect(await harness.repoWriter.recordExists(ALICE, "app.bsky.graph.block", derived)).toBe(true);
    expect((await settings.block(OWNER, BOB)).created).toBe(false);
    expect(await settings.unblock(OWNER, BOB)).toEqual({ deleted: 1, subjectDid: BOB });
    expect(await harness.repoWriter.recordExists(ALICE, "app.bsky.graph.block", derived)).toBe(false);
  });

  it("Settings: unblocking a block that never reached the repository clears it without asking the shard", async () => {
    const harness = projectionHarness();
    const settings = settingsOver(harness);
    harness.repoWriter.commit.mockRejectedValueOnce(new Error("shard unavailable"));
    await expect(settings.block(OWNER, BOB)).rejects.toThrow("shard unavailable");
    const commits = harness.repoWriter.commit.mock.calls.length;

    expect(await settings.unblock(OWNER, BOB)).toEqual({ deleted: 1, subjectDid: BOB });
    expect(harness.repoWriter.commit.mock.calls.length).toBe(commits); // no delete sent for a record that is not there
    expect((await harness.aliasStore.getByCanonicalRefId(blockCanonicalRefId(ALICE, BOB)))?.deletedAt).toBeTruthy();
    expect((await settings.list(OWNER)).blocks).toEqual([]);
  });

  it("refuses a block record without a DID subject", async () => {
    const { service } = projectionHarness();
    await expect(
      service.applyClientMutation(mutation("block_create", { _collection: "app.bsky.graph.block", subject: "bob.example.com" })),
    ).rejects.toThrow("block_create: subject (DID) is required in payload");
  });
});
