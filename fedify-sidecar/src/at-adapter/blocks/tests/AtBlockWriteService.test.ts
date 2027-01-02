import { describe, expect, it, vi } from "vitest";
import { AtBlockWriteError, AtBlockWriteService, blockCanonicalRefId, blockRkey } from "../AtBlockWriteService.js";

const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const OWNER = "https://pod.example/alice";

function harness(overrides: {
  binding?: Record<string, unknown> | null;
  aliases?: any[];
  resolver?: Partial<{ resolveHandleToDid: any; resolveDocument: any }>;
} = {}) {
  const binding = overrides.binding === undefined
    ? {
        canonicalAccountId: OWNER,
        atprotoDid: ALICE,
        atprotoHandle: "alice.pod.example",
        atprotoSource: "local",
        atprotoManaged: true,
        status: "active",
      }
    : overrides.binding;
  const writeGateway = {
    createRecord: vi.fn(async (input: any) => ({
      uri: `at://${input.repo}/${input.collection}/${input.rkey}`,
      cid: "bafy-block",
    })),
    deleteRecord: vi.fn().mockResolvedValue({}),
  };
  const aliases = overrides.aliases ?? [];
  const aliasStore = {
    getByCanonicalRefId: vi.fn(async (id: string) => aliases.find((alias) => alias.canonicalRefId === id) ?? null),
    listBlocksByDid: vi.fn(async (did: string) => aliases.filter((alias) => alias.did === did)),
  };
  const identityRepo = {
    getByCanonicalAccountId: vi.fn(async (id: string) => (binding && id === OWNER ? binding : null)),
    getByAtprotoHandle: vi.fn().mockResolvedValue(null),
  };
  const identityResolver = {
    resolveHandleToDid: vi.fn().mockResolvedValue(BOB),
    resolveDocument: vi.fn().mockResolvedValue({
      did: BOB,
      handle: "bob.example.com",
      didDocument: { id: BOB, alsoKnownAs: ["at://bob.example.com", "https://social.example/users/bob"] },
    }),
    ...overrides.resolver,
  };
  const service = new AtBlockWriteService({
    writeGateway,
    identityRepo: identityRepo as any,
    aliasStore: aliasStore as any,
    identityResolver,
    now: () => new Date("2026-12-04T10:00:00.000Z"),
  });
  return { service, writeGateway, aliasStore, identityRepo, identityResolver };
}

function blockAlias(rkey: string, subjectDid: string, deletedAt: string | null = null, canonicalRefId = `ref-${rkey}`) {
  return {
    canonicalRefId,
    canonicalType: "block",
    did: ALICE,
    collection: "app.bsky.graph.block",
    rkey,
    atUri: `at://${ALICE}/app.bsky.graph.block/${rkey}`,
    subjectDid,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: deletedAt ?? "2026-12-01T00:00:00.000Z",
    deletedAt,
  };
}

describe("AtBlockWriteService", () => {
  it("writes an app.bsky.graph.block record to the owner's own repo through the write gateway", async () => {
    const { service, writeGateway } = harness();

    const result = await service.block(OWNER, BOB);

    const ref = blockCanonicalRefId(ALICE, BOB);
    expect(writeGateway.createRecord).toHaveBeenCalledWith(
      {
        repo: ALICE,
        collection: "app.bsky.graph.block",
        rkey: blockRkey(ref),
        validate: true,
        record: {
          $type: "app.bsky.graph.block",
          subject: BOB,
          createdAt: "2026-12-04T10:00:00.000Z",
          _bridgeCanonicalRefId: ref,
        },
      },
      { canonicalAccountId: OWNER, did: ALICE, handle: "alice.pod.example", scope: "full" },
    );
    expect(result).toEqual({
      created: true,
      subjectDid: BOB,
      uri: `at://${ALICE}/app.bsky.graph.block/${blockRkey(ref)}`,
      rkey: blockRkey(ref),
    });
  });

  it("is idempotent: no second record when the subject is already blocked", async () => {
    const ref = blockCanonicalRefId(ALICE, BOB);
    const existing = harness({ aliases: [blockAlias(blockRkey(ref), BOB, null, ref)] });
    expect(await existing.service.block(OWNER, BOB)).toEqual({
      created: false,
      subjectDid: BOB,
      uri: `at://${ALICE}/app.bsky.graph.block/${blockRkey(ref)}`,
      rkey: blockRkey(ref),
    });
    expect(existing.writeGateway.createRecord).not.toHaveBeenCalled();

    // Blocked already by a record an ATProto app wrote (another record key).
    const byApp = harness({ aliases: [blockAlias("3kapp", BOB), blockAlias("3kzed", "did:plc:zed")] });
    expect(await byApp.service.block(OWNER, BOB)).toEqual({
      created: false,
      subjectDid: BOB,
      uri: `at://${ALICE}/app.bsky.graph.block/3kapp`,
      rkey: "3kapp",
    });
    expect(byApp.writeGateway.createRecord).not.toHaveBeenCalled();

    // A deleted record, a listblock record or a record naming someone else does not make it a duplicate.
    const listblock = {
      ...blockAlias("3klist", BOB),
      canonicalType: "listblock",
      collection: "app.bsky.graph.listblock",
      subjectUri: "at://did:plc:lister/app.bsky.graph.list/mod",
    };
    const notBlocked = harness({
      aliases: [blockAlias("3kgone", BOB, "2026-12-02T00:00:00.000Z"), blockAlias("3kzed", "did:plc:zed"), listblock],
    });
    expect((await notBlocked.service.block(OWNER, BOB)).created).toBe(true);
    expect(notBlocked.writeGateway.createRecord).toHaveBeenCalledTimes(1);
  });

  it("blocks by handle only when the handle and the DID document name each other", async () => {
    const { service, writeGateway, identityResolver } = harness();
    await service.block(OWNER, "@Bob.Example.com");
    expect(identityResolver.resolveHandleToDid).toHaveBeenCalledWith("bob.example.com");
    expect(writeGateway.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({ record: expect.objectContaining({ subject: BOB }) }),
      expect.anything(),
    );
  });

  it("never writes a record for the wrong DID: a one-sided handle claim is refused", async () => {
    const { service, writeGateway } = harness({
      resolver: {
        resolveHandleToDid: vi.fn().mockResolvedValue("did:plc:someoneelse"),
        resolveDocument: vi.fn().mockResolvedValue({
          did: "did:plc:someoneelse",
          handle: "handle.invalid",
          didDocument: { id: "did:plc:someoneelse" },
        }),
      },
    });
    await expect(service.block(OWNER, "bob.example.com")).rejects.toMatchObject({
      status: 404,
      code: "SubjectNotFound",
    });
    expect(writeGateway.createRecord).not.toHaveBeenCalled();
  });

  it("refuses invalid subjects, self-blocks, unknown and externally hosted accounts", async () => {
    const { service, writeGateway } = harness();
    await expect(service.block(OWNER, "not a subject")).rejects.toMatchObject({ code: "InvalidSubject" });
    await expect(service.block(OWNER, "did:plc:")).rejects.toMatchObject({ code: "InvalidSubject" });
    await expect(service.block(OWNER, ALICE)).rejects.toMatchObject({ status: 400, code: "InvalidSubject" });
    await expect(service.block("https://pod.example/nobody", BOB)).rejects.toMatchObject({ code: "AccountNotFound" });

    const external = harness({
      binding: { canonicalAccountId: OWNER, atprotoDid: ALICE, atprotoSource: "external", atprotoManaged: false, status: "active" },
    });
    await expect(external.service.block(OWNER, BOB)).rejects.toMatchObject({ status: 409, code: "ExternalAccount" });
    expect(writeGateway.createRecord).not.toHaveBeenCalled();
    expect(external.writeGateway.createRecord).not.toHaveBeenCalled();
  });

  it("unblock deletes every record of the owner that blocks the subject, and nothing else", async () => {
    const { service, writeGateway } = harness({
      aliases: [
        blockAlias("3kmine", BOB),
        blockAlias("3kapp", BOB),
        blockAlias("3kgone", BOB, "2026-12-02T00:00:00.000Z"),
        blockAlias("3kother", "did:plc:zed"),
        {
          ...blockAlias("3klist", BOB),
          canonicalType: "listblock",
          collection: "app.bsky.graph.listblock",
          subjectUri: "at://did:plc:lister/app.bsky.graph.list/mod",
        },
      ],
    });

    expect(await service.unblock(OWNER, BOB)).toEqual({ deleted: 2, subjectDid: BOB });
    expect(writeGateway.deleteRecord).toHaveBeenCalledTimes(2);
    expect(writeGateway.deleteRecord).toHaveBeenCalledWith(
      { repo: ALICE, collection: "app.bsky.graph.block", rkey: "3kmine", bridgeCanonicalRefId: "ref-3kmine" },
      expect.objectContaining({ did: ALICE }),
    );
    expect(writeGateway.deleteRecord).toHaveBeenCalledWith(
      expect.objectContaining({ rkey: "3kapp" }),
      expect.anything(),
    );
    expect(await harness().service.unblock(OWNER, BOB)).toEqual({ deleted: 0, subjectDid: BOB });
  });

  it("lists the repo's block records and the subjects whose records were all deleted", async () => {
    const { service } = harness({
      aliases: [
        blockAlias("3k1", BOB),
        blockAlias("3k2", "did:plc:zed", "2026-12-02T00:00:00.000Z"),
        blockAlias("3k3", "did:plc:zed", "2026-12-03T00:00:00.000Z"),
        blockAlias("3k4", BOB, "2026-12-03T00:00:00.000Z"),
      ],
    });
    expect(await service.list(OWNER)).toEqual({
      did: ALICE,
      blocks: [{ uri: `at://${ALICE}/app.bsky.graph.block/3k1`, rkey: "3k1", subjectDid: BOB, createdAt: "2026-12-01T00:00:00.000Z" }],
      removed: [{ subjectDid: "did:plc:zed", deletedAt: "2026-12-03T00:00:00.000Z" }],
    });
  });

  it("describes an account (DID, verified handle, alsoKnownAs) for link checks", async () => {
    const { service } = harness();
    expect(await service.describeSubject(BOB)).toEqual({
      did: BOB,
      handle: "bob.example.com",
      alsoKnownAs: ["at://bob.example.com", "https://social.example/users/bob"],
    });
  });

  it("reports a missing identity resolver as unavailable", async () => {
    const service = new AtBlockWriteService({
      writeGateway: { createRecord: vi.fn(), deleteRecord: vi.fn() },
      identityRepo: { getByCanonicalAccountId: vi.fn(), getByAtprotoHandle: vi.fn().mockResolvedValue(null) },
      aliasStore: { getByCanonicalRefId: vi.fn(), listBlocksByDid: vi.fn() },
    });
    await expect(service.resolveSubjectDid("bob.example.com")).rejects.toBeInstanceOf(AtBlockWriteError);
    await expect(service.resolveSubjectDid("bob.example.com")).rejects.toMatchObject({ status: 503 });
  });
});
