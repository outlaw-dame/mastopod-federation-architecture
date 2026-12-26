import { describe, expect, it, vi } from "vitest";
import { UnprojectedRecordWriteGateway } from "./UnprojectedRecordWriteGateway.js";

const AUTH = {
  did: "did:plc:alice",
  canonicalAccountId: "acct",
  handle: "alice.example",
  scope: "full",
} as never;
const COMMIT = { cid: "bafycommit", rev: "3lrev" };

function setup() {
  const inner = {
    createRecord: vi.fn(async () => ({
      uri: "at://did:plc:alice/app.bsky.feed.post/1",
      cid: "bafypost",
    })),
    putRecord: vi.fn(async () => ({ uri: "x", cid: "y" })),
    deleteRecord: vi.fn(async () => ({})),
  };
  const applyWrites = vi.fn(
    async (input: { writes: { collection: string; rkey?: string }[] }) => ({
      commit: COMMIT,
      results: input.writes.map((w) => ({
        action: "create" as const,
        uri: `at://did:plc:alice/${w.collection}/${w.rkey}`,
        cid: "bafyraw",
      })),
    }),
  );
  const gateway = new UnprojectedRecordWriteGateway(
    inner as never,
    { applyWrites } as never,
  );
  return { gateway, inner, applyWrites };
}

describe("UnprojectedRecordWriteGateway", () => {
  it("keeps Germ’s declaration in the repo as it is, with no ActivityPub copy", async () => {
    const { gateway, inner, applyWrites } = setup();
    const record = {
      $type: "com.germnetwork.declaration",
      version: "2.0.0",
      currentKey: { $bytes: "AAEC" },
    };
    const result = await gateway.putRecord(
      {
        repo: "did:plc:alice",
        collection: "com.germnetwork.declaration",
        rkey: "self",
        record,
      },
      AUTH,
    );
    expect(inner.putRecord).not.toHaveBeenCalled();
    expect(applyWrites).toHaveBeenCalledWith({
      did: "did:plc:alice",
      writes: [
        {
          action: "update",
          collection: "com.germnetwork.declaration",
          rkey: "self",
          value: record,
        },
      ],
    });
    expect(result).toEqual({
      uri: "at://did:plc:alice/com.germnetwork.declaration/self",
      cid: "bafyraw",
      commit: COMMIT,
      validationStatus: "unknown",
    });
  });

  it("still sends the collections we translate the canonical way", async () => {
    const { gateway, inner, applyWrites } = setup();
    await gateway.createRecord(
      {
        repo: "did:plc:alice",
        collection: "app.bsky.feed.post",
        record: { text: "hi" },
      },
      AUTH,
    );
    expect(inner.createRecord).toHaveBeenCalled();
    expect(applyWrites).not.toHaveBeenCalled();
  });

  it("makes a record key when none is given, and deletes such a record the same way", async () => {
    const { gateway, applyWrites } = setup();
    const made = await gateway.createRecord(
      {
        repo: "did:plc:alice",
        collection: "chat.bsky.actor.declaration",
        record: { allowIncoming: "following" },
      },
      AUTH,
    );
    expect(made.uri).toMatch(
      /^at:\/\/did:plc:alice\/chat\.bsky\.actor\.declaration\/[a-z2-7]{13}$/,
    );
    await gateway.deleteRecord(
      {
        repo: "did:plc:alice",
        collection: "chat.bsky.actor.declaration",
        rkey: "self",
      },
      AUTH,
    );
    expect(applyWrites).toHaveBeenLastCalledWith({
      did: "did:plc:alice",
      writes: [
        {
          action: "delete",
          collection: "chat.bsky.actor.declaration",
          rkey: "self",
        },
      ],
    });
  });

  it("refuses a malformed collection, and a check against a lexicon it does not have", async () => {
    const { gateway } = setup();
    await expect(
      gateway.createRecord(
        { repo: "did:plc:alice", collection: "not a nsid", record: {} },
        AUTH,
      ),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      gateway.createRecord(
        {
          repo: "did:plc:alice",
          collection: "com.example.thing",
          validate: true,
          record: {},
        },
        AUTH,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
