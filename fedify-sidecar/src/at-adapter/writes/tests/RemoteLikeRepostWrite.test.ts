/**
 * A native app.bsky.feed.like / app.bsky.feed.repost createRecord of a REMOTE
 * Bluesky post (one this server holds no alias for) writes the record to the
 * caller's repository and completes, and the record can be deleted again.
 *
 * Before: the projection worker returned early (the alias resolver only
 * knows local posts), no result was ever published, and the gateway timed
 * out with writeTimeout after 10 s.
 */
import { describe, expect, it, vi } from "vitest";
import { recordingRepoWriter } from "../../repo/tests/recordingRepoWriter.js";
import { DefaultAtWriteNormalizer } from "../DefaultAtWriteNormalizer.js";
import { DefaultAtWritePolicyGate } from "../DefaultAtWritePolicyGate.js";
import { DefaultAtWriteGateway } from "../DefaultAtWriteGateway.js";
import { DefaultCanonicalClientWriteService } from "../DefaultCanonicalClientWriteService.js";
import { InMemoryAtWriteResultStore } from "../AtWriteResultStore.js";
import { DefaultAtProjectionWorker } from "../../projection/AtProjectionWorker.js";
import { DefaultLikeRecordSerializer } from "../../projection/serializers/LikeRecordSerializer.js";
import { DefaultRepostRecordSerializer } from "../../projection/serializers/RepostRecordSerializer.js";
import { InMemoryAtAliasStore } from "../../repo/AtAliasStore.js";
import { DefaultAtTargetAliasResolver, toValidStrongRef } from "../../repo/AtTargetAliasResolver.js";

const ALICE = "did:plc:aliceaaaaaaaaaaaaaaaaaaa";
const REMOTE = "did:plc:bobbbbbbbbbbbbbbbbbbbbbb";
const OWNER = "acct:alice";
const REMOTE_POST = {
  uri: `at://${REMOTE}/app.bsky.feed.post/3lremotepost22`,
  cid: "bafyreicmndexnolbzknod23ukqt3iz4tk5wcmzyn3ha3s7fyx4crrryyoe",
};
const auth = { canonicalAccountId: OWNER, did: ALICE, handle: "alice.example.com", scope: "full" } as any;
const activeBinding = {
  canonicalAccountId: OWNER,
  atprotoDid: ALICE,
  atprotoHandle: "alice.example.com",
  atprotoSource: "local",
  atprotoManaged: true,
  status: "active",
};

function harness(options: { repoExists?: boolean } = {}) {
  const aliasStore = new InMemoryAtAliasStore();
  const repoWriter = recordingRepoWriter(options.repoExists === undefined ? {} : { exists: options.repoExists });
  // As AtRepoCommitService does after a commit: record the written record's CID and revision on its alias.
  const recordCommit = repoWriter.commit.getMockImplementation()!;
  repoWriter.commit.mockImplementation(async (ops, commitOptions) => {
    const result = await recordCommit(ops, commitOptions);
    for (const op of result.ops) {
      if (op.cid) await aliasStore.updateCidAndRev(op.canonicalRefId, op.cid, result.rev, result.commitCid);
    }
    return result;
  });
  const identityRepo = {
    getByCanonicalAccountId: vi.fn().mockResolvedValue(activeBinding),
    getByAtprotoHandle: vi.fn().mockResolvedValue(activeBinding),
  };
  let rkeys = 0;
  const worker = new DefaultAtProjectionWorker(
    { canProjectSocialAction: vi.fn().mockReturnValue({ allowed: true }) } as any,
    identityRepo as any,
    repoWriter as any,
    {} as any,
    {} as any,
    {} as any,
    { postRkey: vi.fn(() => `3lgenerated${++rkeys}`) } as any,
    aliasStore,
    { publish: vi.fn().mockResolvedValue(undefined) } as any,
    {
      mediaResolver: {} as any,
      facetBuilder: {} as any,
      embedBuilder: {} as any,
      recordRefResolver: {} as any,
      subjectResolver: {} as any,
      targetAliasResolver: new DefaultAtTargetAliasResolver(aliasStore),
      followSerializer: {} as any,
      likeSerializer: new DefaultLikeRecordSerializer(),
      repostSerializer: new DefaultRepostRecordSerializer(),
    },
  );
  const resultStore = new InMemoryAtWriteResultStore();
  const writeService = new DefaultCanonicalClientWriteService({
    projectionWorker: worker,
    aliasStore,
    resultStore,
    identityRepo: identityRepo as any,
  });
  const gateway = new DefaultAtWriteGateway({
    normalizer: new DefaultAtWriteNormalizer(),
    policyGate: new DefaultAtWritePolicyGate(identityRepo as any, aliasStore, {
      recordExists: (did, collection, rkey) => repoWriter.recordExists(did, collection, rkey),
    }),
    writeService,
    resultStore,
    // A missing result fails fast instead of waiting the production 10 s.
    writeTimeoutMs: 500,
  });
  return { gateway, aliasStore, repoWriter };
}

const cases = [
  { collection: "app.bsky.feed.like", type: "like" },
  { collection: "app.bsky.feed.repost", type: "repost" },
] as const;

describe("like / repost of a remote Bluesky post", () => {
  for (const { collection, type } of cases) {
    it(`${collection}: createRecord writes the record with the client's subject and completes`, async () => {
      const { gateway, repoWriter, aliasStore } = harness();

      const result = await gateway.createRecord(
        {
          repo: ALICE,
          collection,
          record: { $type: collection, subject: REMOTE_POST, createdAt: "2026-12-19T10:00:00.000Z" },
        },
        auth,
      );

      expect(result.uri).toMatch(new RegExp(`^at://${ALICE}/${collection.replace(/\./g, "\\.")}/3lgenerated1$`));
      expect(result.cid).toBe("bafyreitestrecord");
      expect(repoWriter.commit).toHaveBeenCalledTimes(1);
      const [ops] = repoWriter.commit.mock.calls[0]!;
      expect(ops[0]).toMatchObject({ opType: "create", did: ALICE, collection });
      expect((ops[0]!.record as any).subject).toEqual(REMOTE_POST);
      const alias = (await aliasStore.listByDid(ALICE)).find((a) => a.collection === collection);
      expect(alias).toMatchObject({ canonicalType: type, subjectUri: REMOTE_POST.uri, subjectCid: REMOTE_POST.cid });
    });

    it(`${collection}: the record written for a remote post can be deleted`, async () => {
      const { gateway, repoWriter, aliasStore } = harness();
      const created = await gateway.createRecord(
        { repo: ALICE, collection, record: { $type: collection, subject: REMOTE_POST, createdAt: "2026-12-19T10:00:00.000Z" } },
        auth,
      );
      const rkey = created.uri.split("/").pop()!;

      await expect(gateway.deleteRecord({ repo: ALICE, collection, rkey }, auth)).resolves.toEqual({});

      const lastCommit = repoWriter.commit.mock.calls.at(-1)![0];
      expect(lastCommit[0]).toMatchObject({ opType: "delete", collection, rkey });
      const alias = (await aliasStore.listByDid(ALICE)).find((a) => a.rkey === rkey);
      expect(alias?.deletedAt).toBeTruthy();
    });

    it(`${collection}: a record in the caller's own repo with no alias here can still be deleted`, async () => {
      const { gateway, repoWriter } = harness({ repoExists: true });

      await expect(
        gateway.deleteRecord({ repo: ALICE, collection, rkey: "3lolderrecord" }, auth),
      ).resolves.toEqual({});

      const [ops] = repoWriter.commit.mock.calls.at(-1)!;
      expect(ops[0]).toMatchObject({ opType: "delete", did: ALICE, collection, rkey: "3lolderrecord" });
    });

    it(`${collection}: deleting a record that is neither aliased nor in the caller's repo is refused`, async () => {
      const { gateway, repoWriter } = harness({ repoExists: false });

      await expect(
        gateway.deleteRecord({ repo: ALICE, collection, rkey: "3lnosuchrecord" }, auth),
      ).rejects.toMatchObject({ status: 403, error: "WriteNotAllowed" });
      expect(repoWriter.commit).not.toHaveBeenCalled();
    });
  }

  it("refuses a subject that is not a valid StrongRef (the record is not written)", async () => {
    const { gateway, repoWriter } = harness();
    await expect(
      gateway.createRecord(
        {
          repo: ALICE,
          collection: "app.bsky.feed.like",
          record: { $type: "app.bsky.feed.like", subject: { uri: REMOTE_POST.uri, cid: "not-a-cid" }, createdAt: "2026-12-19T10:00:00.000Z" },
        },
        auth,
      ),
    ).rejects.toBeDefined();
    expect(repoWriter.commit).not.toHaveBeenCalled();
  });
});

describe("toValidStrongRef", () => {
  it("accepts an at:// record URI with a parseable CID and refuses anything else", () => {
    expect(toValidStrongRef(REMOTE_POST)).toEqual(REMOTE_POST);
    expect(toValidStrongRef({ uri: `at://did:web:example.com/app.bsky.feed.post/3k`, cid: REMOTE_POST.cid })).not.toBeNull();
    expect(toValidStrongRef({ uri: "https://bsky.app/profile/x/post/3k", cid: REMOTE_POST.cid })).toBeNull();
    expect(toValidStrongRef({ uri: "at://bob.example.com/app.bsky.feed.post/3k", cid: REMOTE_POST.cid })).toBeNull();
    expect(toValidStrongRef({ uri: `at://${REMOTE}/app.bsky.feed.post`, cid: REMOTE_POST.cid })).toBeNull();
    expect(toValidStrongRef({ uri: REMOTE_POST.uri, cid: "bafy-post-1" })).toBeNull();
    expect(toValidStrongRef({ uri: REMOTE_POST.uri })).toBeNull();
    expect(toValidStrongRef(null)).toBeNull();
  });
});
