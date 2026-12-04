import { describe, expect, it, vi } from "vitest";
import { AtBlockRelationService } from "../AtBlockRelationService.js";
import { InMemoryAtBlockRelationStore } from "../AtBlockRelationStore.js";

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

function harness(options: { notifier?: { notify: (event: any) => Promise<void> } } = {}) {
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
    now: () => new Date("2026-12-04T10:00:00.000Z"),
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

  it("backfills our repos' block records from the alias store", async () => {
    const { service } = harness();
    const result = await service.backfillFromAliases([
      {
        canonicalRefId: "b1",
        canonicalType: "block",
        did: ALICE,
        collection: "app.bsky.graph.block",
        rkey: "3kb1",
        atUri: `at://${ALICE}/app.bsky.graph.block/3kb1`,
        subjectDid: MALLORY,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        canonicalRefId: "b2",
        canonicalType: "block",
        did: ALICE,
        collection: "app.bsky.graph.block",
        rkey: "3kb2",
        atUri: `at://${ALICE}/app.bsky.graph.block/3kb2`,
        subjectDid: ZED,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
        deletedAt: "2026-12-02T00:00:00.000Z",
      },
    ] as any);

    expect(result).toEqual({ recorded: 1 });
    expect((await service.relationship(ALICE, MALLORY)).blocking).toBe(true);
    expect((await service.relationship(ALICE, ZED)).blocking).toBe(false);
    expect(await service.backfillFromAliases([])).toEqual({ recorded: 0 });
  });
});
