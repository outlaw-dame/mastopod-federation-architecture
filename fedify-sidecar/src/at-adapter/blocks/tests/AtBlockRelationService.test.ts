import { describe, expect, it, vi } from "vitest";
import { AtBlockRelationService, atBlockRemoteReverifyMs } from "../AtBlockRelationService.js";
import { InMemoryAtBlockRelationStore } from "../AtBlockRelationStore.js";
import { InMemoryAtAliasStore, type AtAliasRecord } from "../../repo/AtAliasStore.js";
import { AtListMembershipResolver } from "../AtListMembershipResolver.js";
import { AtRemoteBlockChecker } from "../AtRemoteBlockChecker.js";
import { FakeRemoteRepos } from "./fakeRemoteRepos.js";

const ALICE = "did:plc:alice"; // ours, hosted here
const CAROL = "did:plc:carol"; // ours, a binding left over from retired linking (repo on another PDS)
const MALLORY = "did:plc:mallory"; // remote
const ZED = "did:plc:zed"; // remote

function binding(canonicalAccountId: string, did: string, external = false) {
  return {
    canonicalAccountId,
    atprotoDid: did,
    atprotoSource: external ? "external" : "local",
    atprotoManaged: !external,
    status: "active",
  } as any;
}

function harness(options: {
  notifier?: { notify: (event: any) => Promise<void> };
  remoteChecker?: { blocks: (remoteDid: string, localDid: string) => Promise<boolean | null>; applyCommit: (commit: any) => void };
  now?: () => Date;
  remoteReverifyMs?: number;
} = {}) {
  const bindings: Record<string, any> = {
    [ALICE]: binding("https://pod.example/alice", ALICE),
    [CAROL]: binding("https://pod.example/carol", CAROL, true),
  };
  const identityRepo = { getByAtprotoDid: vi.fn(async (did: string) => bindings[did] ?? null) };
  const notifier = options.notifier ?? { notify: vi.fn(async (_event: any) => undefined) };
  const logger = { warn: vi.fn() };
  const store = new InMemoryAtBlockRelationStore();
  const service = new AtBlockRelationService({
    store,
    identityRepo,
    notifier,
    logger,
    now: options.now ?? (() => new Date("2026-12-04T10:00:00.000Z")),
    ...(options.remoteChecker ? { remoteChecker: options.remoteChecker } : {}),
    ...(options.remoteReverifyMs !== undefined ? { remoteReverifyMs: options.remoteReverifyMs } : {}),
  });
  return { service, store, notifier, logger, identityRepo };
}

const block = (repoDid: string, rkey: string, subject: string, source: "network" | "local-repo" = "network") => ({
  repoDid,
  operation: "create" as const,
  collection: "app.bsky.graph.block",
  rkey,
  record: { $type: "app.bsky.graph.block", subject, createdAt: "2026-12-04T09:00:00.000Z" },
  source,
});

const unblock = (repoDid: string, rkey: string, source: "network" | "local-repo" = "network") => ({
  repoDid,
  operation: "delete" as const,
  collection: "app.bsky.graph.block",
  rkey,
  record: null,
  source,
});

describe("AtBlockRelationService", () => {
  it("records an incoming block of one of our accounts and tells ActivityPods", async () => {
    const { service, notifier } = harness();

    await service.observe(block(MALLORY, "3kblock1", ALICE));

    expect(await service.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: true });
    expect(await service.relationship(MALLORY, ALICE)).toEqual({ blocking: true, blockedBy: false });
    expect(notifier.notify).toHaveBeenCalledWith({
      event: "block.created",
      blockerDid: MALLORY,
      subjectDid: ALICE,
      rkey: "3kblock1",
      uri: `at://${MALLORY}/app.bsky.graph.block/3kblock1`,
      blockerCanonicalAccountId: null,
      subjectCanonicalAccountId: "https://pod.example/alice",
      source: "network",
      occurredAt: "2026-12-04T10:00:00.000Z",
    });
  });

  it("forgets an incoming block when its record is deleted (the delete names no subject)", async () => {
    const { service, notifier } = harness();
    await service.observe(block(MALLORY, "3kblock1", ALICE));

    await service.observe(unblock(MALLORY, "3kblock1"));

    expect(await service.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: false });
    expect(notifier.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ event: "block.deleted", blockerDid: MALLORY, subjectDid: ALICE }),
    );
  });

  it("is idempotent: a replayed create neither duplicates nor re-notifies", async () => {
    const { service, notifier } = harness();
    await service.observe(block(MALLORY, "3kblock1", ALICE));
    await service.observe(block(MALLORY, "3kblock1", ALICE));
    expect(notifier.notify).toHaveBeenCalledTimes(1);
  });

  it("keeps a block while another record still blocks the same account", async () => {
    const { service } = harness();
    await service.observe(block(MALLORY, "3kblock1", ALICE));
    await service.observe(block(MALLORY, "3kblock2", ALICE));

    await service.observe(unblock(MALLORY, "3kblock1"));
    expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);

    await service.observe(unblock(MALLORY, "3kblock2"));
    expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(false);
  });

  it("ignores blocks between two accounts that are not ours", async () => {
    const { service, notifier } = harness();
    await service.observe(block(MALLORY, "3kblock1", ZED));
    expect(await service.relationship(MALLORY, ZED)).toEqual({ blocking: false, blockedBy: false });
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("records our own accounts' blocks: from our write path, and from the network for accounts on another PDS", async () => {
    const { service, notifier } = harness();

    await service.observe(block(ALICE, "3kself", MALLORY, "local-repo"));
    await service.observe(block(CAROL, "3kcarol", ZED, "network"));

    expect(await service.relationship(ALICE, MALLORY)).toEqual({ blocking: true, blockedBy: false });
    expect(await service.relationship(CAROL, ZED)).toEqual({ blocking: true, blockedBy: false });
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "block.created",
        blockerDid: ALICE,
        blockerCanonicalAccountId: "https://pod.example/alice",
        subjectCanonicalAccountId: null,
        source: "local-repo",
      }),
    );
  });

  it("does not let a late network copy of our own repo's commit undo a local delete", async () => {
    const { service } = harness();
    await service.observe(block(ALICE, "3kself", MALLORY, "local-repo"));
    await service.observe(unblock(ALICE, "3kself", "local-repo"));

    await service.observe(block(ALICE, "3kself", MALLORY, "network"));

    expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(false);
  });

  it("follows an update that changes the subject", async () => {
    const { service } = harness();
    await service.observe(block(MALLORY, "3kblock1", ALICE));
    await service.observe({ ...block(MALLORY, "3kblock1", ZED), operation: "update" });
    expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(false);
  });

  it("ignores records that do not name a DID, self-blocks and other collections", async () => {
    const { service, notifier } = harness();
    await service.observe(block(MALLORY, "3k1", "alice.example.com"));
    await service.observe(block(ALICE, "3k2", ALICE, "local-repo"));
    await service.observe({ ...block(MALLORY, "3k3", ALICE), collection: "app.bsky.graph.follow" });
    expect(await service.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: false });
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("never throws: a failing store or notifier is logged and the caller goes on", async () => {
    const failingNotifier = { notify: vi.fn().mockRejectedValue(new Error("pod down")) };
    const { service, logger, store } = harness({ notifier: failingNotifier });

    await expect(service.observe(block(MALLORY, "3kblock1", ALICE))).resolves.toBeUndefined();
    expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      "[at-blocks] could not tell ActivityPods about a block change",
      expect.objectContaining({ error: "pod down" }),
    );

    vi.spyOn(store, "put").mockRejectedValueOnce(new Error("redis down"));
    await expect(service.observe(block(MALLORY, "3kblock9", ALICE))).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      "[at-blocks] could not record a block record",
      expect.objectContaining({ error: "redis down" }),
    );
  });

  const blockAlias = (canonicalRefId: string, rkey: string, subjectDid: string, deletedAt?: string): AtAliasRecord => ({
    canonicalRefId,
    canonicalType: "block",
    did: ALICE,
    collection: "app.bsky.graph.block",
    rkey,
    atUri: `at://${ALICE}/app.bsky.graph.block/${rkey}`,
    subjectDid,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: deletedAt ?? "2026-12-01T00:00:00.000Z",
    ...(deletedAt ? { deletedAt } : {}),
  });

  /** The alias list as it was now (a copy), with reads of single aliases going to the live store. */
  async function snapshotOf(aliasStore: InMemoryAtAliasStore) {
    const snapshot = structuredClone(await aliasStore.listActive());
    return {
      listActive: vi.fn(async () => snapshot),
      getByCanonicalRefId: vi.fn((id: string) => aliasStore.getByCanonicalRefId(id)),
    };
  }

  it("backfills our repos' block records from the alias store", async () => {
    const { service } = harness();
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put(blockAlias("b1", "3kb1", MALLORY));
    await aliasStore.put(blockAlias("b2", "3kb2", ZED, "2026-12-02T00:00:00.000Z"));

    expect(await service.backfillFromAliases(aliasStore)).toEqual({ recorded: 1 });
    expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(true);
    expect((await service.relationship(ALICE, ZED)).blocking).toBe(false);
    expect(await service.backfillFromAliases(aliasStore)).toEqual({ recorded: 0 }); // idempotent
  });

  it("backfill never undoes an unblock made after its snapshot", async () => {
    const { service } = harness();
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put(blockAlias("b1", "3kb1", MALLORY));
    await service.observe(block(ALICE, "3kb1", MALLORY, "local-repo"));
    const stale = await snapshotOf(aliasStore);

    // The live unblock: alias marked deleted, then the record reported.
    await aliasStore.markDeleted("b1", "2026-12-04T09:00:00.000Z");
    await service.observe(unblock(ALICE, "3kb1", "local-repo"));

    expect(await service.backfillFromAliases(stale)).toEqual({ recorded: 0 });
    expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(false);
  });

  it("backfill never undoes a subject change made after its snapshot", async () => {
    const { service } = harness();
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put(blockAlias("b1", "3kb1", MALLORY));
    await service.observe(block(ALICE, "3kb1", MALLORY, "local-repo"));
    const stale = await snapshotOf(aliasStore);

    // putRecord over the record: alias rewritten in place, then the update reported.
    await aliasStore.put(blockAlias("b1", "3kb1", ZED));
    await service.observe({ ...block(ALICE, "3kb1", ZED, "local-repo"), operation: "update" });

    await service.backfillFromAliases(stale);
    expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(false);
    expect((await service.relationship(ALICE, ZED)).blocking).toBe(true);
  });

  it("a live unblock that arrives while the backfill holds the record goes after it, and wins", async () => {
    const { service } = harness();
    const aliasStore = new InMemoryAtAliasStore();
    await aliasStore.put(blockAlias("b1", "3kb1", MALLORY));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading: () => void = () => undefined;
    const readStarted = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const slow = {
      listActive: () => aliasStore.listActive(),
      // Reads the alias while it is still live, and answers only later.
      getByCanonicalRefId: async (id: string) => {
        const alias = structuredClone(await aliasStore.getByCanonicalRefId(id));
        reading();
        await gate;
        return alias;
      },
    };

    const backfill = service.backfillFromAliases(slow);
    await readStarted;
    await aliasStore.markDeleted("b1", "2026-12-04T09:00:00.000Z");
    const live = service.observe(unblock(ALICE, "3kb1", "local-repo"));
    release();
    await Promise.all([backfill, live]);

    expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(false);
  });

  describe("blocks recorded from the network are confirmed again once old", () => {
    const HOUR = 60 * 60_000;
    function reverifyHarness(answer: boolean | null, reverifyMs?: number) {
      let now = Date.parse("2026-12-04T10:00:00.000Z");
      const remoteChecker = { blocks: vi.fn(async (_remote: string, _local: string) => answer), applyCommit: vi.fn() };
      const h = harness({
        remoteChecker,
        now: () => new Date(now),
        ...(reverifyMs !== undefined ? { remoteReverifyMs: reverifyMs } : {}),
      });
      return { ...h, remoteChecker, advance: (ms: number) => (now += ms) };
    }
    const checkedPairs = (checker: { blocks: { mock: { calls: unknown[][] } } }) => checker.blocks.mock.calls.map(([remote, local]) => `${remote}>${local}`);

    it("a block whose deletion was missed is dropped once the remote repo no longer has it (and the Pod is told)", async () => {
      const { service, store, notifier, remoteChecker, advance } = reverifyHarness(false);
      await service.observe(block(MALLORY, "3kb1", ALICE));
      expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      advance(5 * HOUR);
      expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      expect(checkedPairs(remoteChecker)).not.toContain(`${MALLORY}>${ALICE}`); // young enough: not asked

      advance(2 * HOUR); // 7 hours old, past the 6-hour default
      (notifier.notify as any).mockClear();
      expect(await service.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: false });
      expect(remoteChecker.blocks).toHaveBeenCalledWith(MALLORY, ALICE);
      expect(await store.isBlocking(MALLORY, ALICE)).toBe(false);
      expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({
        event: "block.deleted",
        blockerDid: MALLORY,
        subjectDid: ALICE,
        rkey: "3kb1",
        subjectCanonicalAccountId: "https://pod.example/alice",
        source: "network",
      }));
    });

    it("fails closed: a check that cannot answer keeps the block; a confirmed one is not asked again for a while", async () => {
      const unknown = reverifyHarness(null);
      await unknown.service.observe(block(MALLORY, "3kb1", ALICE));
      unknown.advance(7 * HOUR);
      expect((await unknown.service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      expect(await unknown.store.isBlocking(MALLORY, ALICE)).toBe(true);

      const confirmed = reverifyHarness(true);
      await confirmed.service.observe(block(MALLORY, "3kb1", ALICE));
      confirmed.advance(7 * HOUR);
      expect((await confirmed.service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      const asked = checkedPairs(confirmed.remoteChecker).length;
      confirmed.advance(HOUR);
      expect((await confirmed.service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      expect(checkedPairs(confirmed.remoteChecker).length).toBe(asked); // confirmed an hour ago
    });

    it("a pair recorded without a confirmation time (older data) is checked at once", async () => {
      const { service, store, remoteChecker } = reverifyHarness(false);
      await store.put(MALLORY, "3kold", ALICE);
      expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(false);
      expect(remoteChecker.blocks).toHaveBeenCalledWith(MALLORY, ALICE);
    });

    it("a block record seen on the network while the repo was read keeps the pair", async () => {
      const { service, store, remoteChecker, advance } = reverifyHarness(false);
      await service.observe(block(MALLORY, "3kb1", ALICE));
      advance(7 * HOUR);
      remoteChecker.blocks.mockImplementationOnce(async () => {
        await service.observe(block(MALLORY, "3kb2", ALICE)); // arrives during the read
        return false;
      });
      expect((await service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      expect(await store.isBlocking(MALLORY, ALICE)).toBe(true);
    });

    it("a cached read older than the last confirmation never drops the block (two replicas, one sees the commit)", async () => {
      let now = Date.parse("2026-12-04T10:00:00.000Z");
      const repos = new FakeRemoteRepos();
      const store = new InMemoryAtBlockRelationStore(); // shared, like Redis
      const replica = () => {
        const lists = new AtListMembershipResolver({ reader: repos, now: () => now });
        const remoteChecker = new AtRemoteBlockChecker({ reader: repos, lists, now: () => now });
        const { identityRepo } = harness();
        const service = new AtBlockRelationService({
          store,
          identityRepo,
          remoteChecker,
          now: () => new Date(now),
          remoteReverifyMs: 60_000,
        });
        return { service, remoteChecker };
      };
      const a = replica(); // ingests the firehose
      const b = replica(); // answers a check
      // B reads MALLORY's repo before the block exists and caches "no block" (10-minute TTL).
      expect(await b.service.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: false });
      now += 1_000;
      repos.put(MALLORY, "app.bsky.graph.block", "3kb1", { subject: ALICE, createdAt: "x" });
      await a.service.observe(block(MALLORY, "3kb1", ALICE)); // only A sees the commit
      now += 2 * 60_000; // past the 1-minute re-confirmation age, inside B's cache TTL
      expect((await b.service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
      expect(await store.isBlocking(MALLORY, ALICE)).toBe(true);
    });

    it("never expires a block made by an account hosted here", async () => {
      const { service, remoteChecker, advance } = reverifyHarness(false);
      await service.observe(block(ALICE, "3kmine", MALLORY, "local-repo"));
      advance(1_000 * HOUR);
      expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(true);
      expect(checkedPairs(remoteChecker)).not.toContain(`${ALICE}>${MALLORY}`);
    });

    it("AT_BLOCK_REMOTE_REVERIFY_MS: 6 hours by default, at least a minute, 0 turns it off", async () => {
      expect(atBlockRemoteReverifyMs({})).toBe(6 * HOUR);
      expect(atBlockRemoteReverifyMs({ AT_BLOCK_REMOTE_REVERIFY_MS: "7200000" })).toBe(2 * HOUR);
      expect(atBlockRemoteReverifyMs({ AT_BLOCK_REMOTE_REVERIFY_MS: "1000" })).toBe(60_000);
      expect(atBlockRemoteReverifyMs({ AT_BLOCK_REMOTE_REVERIFY_MS: "nonsense" })).toBe(6 * HOUR);
      expect(atBlockRemoteReverifyMs({ AT_BLOCK_REMOTE_REVERIFY_MS: "0" })).toBe(0);

      const off = reverifyHarness(false, 0);
      await off.service.observe(block(MALLORY, "3kb1", ALICE));
      off.advance(1_000 * HOUR);
      expect((await off.service.relationship(ALICE, MALLORY)).blockedBy).toBe(true);
    });
  });
});
