import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpPodRepoClient } from "../repo/PodRepoClient.js";
import { parsePodRepoShardMap } from "../repo/PodRepoShardMap.js";
import { FakePodRepoShard } from "../repo/tests/fakePodRepoShard.js";
import {
  UnprojectedRecordWriteGateway,
  isValidCollection,
  isValidRecordKey,
} from "./UnprojectedRecordWriteGateway.js";

const TOKEN = "unprojected-test-token";
const DID = "did:plc:unprojectedaaaaaaaaaaaaa";
const AUTH = {
  did: DID,
  canonicalAccountId: "acct",
  handle: "alice.example",
  scope: "full",
} as never;

const shards: FakePodRepoShard[] = [];
afterEach(async () => {
  await Promise.all(shards.splice(0).map((shard) => shard.close()));
});

async function setup(
  status = "active",
  onFeed?: (uri: string, change: string) => Promise<void>,
  contentTerms?: () => never,
) {
  const shard = await FakePodRepoShard.start(TOKEN);
  shards.push(shard);
  await shard.createRepo(DID);
  const podRepo = new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(
      JSON.stringify({ 0: { vshards: "00-ff", url: shard.url } }),
    ),
    token: TOKEN,
    backoffBaseMs: 1,
    backoffMaxMs: 2,
  });
  const inner = {
    createRecord: vi.fn(async () => ({
      uri: `at://${DID}/app.bsky.feed.post/1`,
      cid: "bafypost",
    })),
    putRecord: vi.fn(async () => ({ uri: "x", cid: "y" })),
    deleteRecord: vi.fn(async () => ({})),
  };
  const identityRepo = {
    getByCanonicalAccountId: vi.fn(async () => ({ status }) as never),
  };
  const gateway = new UnprojectedRecordWriteGateway(
    inner as never,
    podRepo,
    identityRepo,
    undefined,
    undefined,
    onFeed,
    contentTerms,
  );
  return { gateway, inner, shard, podRepo };
}

const declaration = {
  $type: "com.germnetwork.declaration",
  version: "2.0.0",
  currentKey: { $bytes: "AAEC" },
  messageMe: {
    showButtonTo: "everyone",
    messageMeUrl: "https://landing.germnetwork.com",
  },
};

describe("UnprojectedRecordWriteGateway", () => {
  it("refuses a story or community comment with a word the server doesn't allow, and screens nothing else", async () => {
    const screenLocalAtproto = vi.fn(async (record: Record<string, unknown>) => ({
      appliedAction: JSON.stringify(record).includes("badword") ? "reject" : "accept",
    }));
    const { gateway } = await setup("active", undefined, () => ({ screenLocalAtproto }) as never);
    const story = (alt: string) => ({
      repo: DID,
      collection: "so.sprk.story.post",
      rkey: "3mabcdefghi2a",
      record: { $type: "so.sprk.story.post", media: { alt }, createdAt: "2026-12-28T00:00:00Z" },
    });
    await expect(gateway.createRecord(story("a badword here"), AUTH)).rejects.toThrow(/doesn't allow/);
    await expect(gateway.putRecord(story("a badword here"), AUTH)).rejects.toThrow(/doesn't allow/);
    await expect(gateway.createRecord(story("a beach"), AUTH)).resolves.toMatchObject({
      uri: `at://${DID}/so.sprk.story.post/3mabcdefghi2a`,
    });
    const comment = (content: string) => ({
      repo: DID,
      collection: "social.coves.community.comment",
      rkey: "3mabcdefghi2b",
      record: { $type: "social.coves.community.comment", content, createdAt: "2027-01-02T00:00:00Z" },
    });
    await expect(gateway.createRecord(comment("a badword here"), AUTH)).rejects.toThrow(/This comment .* doesn't allow/);
    await expect(gateway.putRecord(comment("a badword here"), AUTH)).rejects.toThrow(/doesn't allow/);
    await expect(gateway.createRecord(comment("a beach"), AUTH)).resolves.toMatchObject({
      uri: `at://${DID}/social.coves.community.comment/3mabcdefghi2b`,
    });
    screenLocalAtproto.mockClear();
    await gateway.createRecord(
      { repo: DID, collection: "com.germnetwork.declaration", rkey: "self", record: declaration },
      AUTH,
    );
    expect(screenLocalAtproto).not.toHaveBeenCalled();
  });

  it("lets one write to a record at a time run its blob work and commit", async () => {
    const { podRepo } = await setup();
    const keys = new Map<string, string>();
    const locks = {
      set: vi.fn(async (key: string, value: string) => {
        if (keys.has(key)) return null;
        keys.set(key, value);
        return "OK";
      }),
      eval: vi.fn(
        async (_script: string, _n: number, key: string, token: string) => {
          if (keys.get(key) === token) keys.delete(key);
          return 1;
        },
      ),
    };
    let running = 0;
    let most = 0;
    const lifecycle = {
      prepareWrites: vi.fn(async (did: string, writes: unknown[]) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { did, writes, additions: [] };
      }),
      linkWrites: vi.fn(async () => undefined),
      releaseWrites: vi.fn(async () => {
        running -= 1;
      }),
    };
    const gateway = new UnprojectedRecordWriteGateway(
      {} as never,
      podRepo,
      { getByCanonicalAccountId: async () => ({ status: "active" }) as never },
      lifecycle as never,
      locks as never,
    );
    const put = (version: string) =>
      gateway.putRecord(
        {
          repo: DID,
          collection: "com.germnetwork.declaration",
          rkey: "self",
          record: { ...declaration, version },
        },
        AUTH,
      );
    // Two first puts of a missing record: both succeed, one creating it and the other replacing it.
    const [one, two] = await Promise.all([put("2.0.1"), put("2.0.2")]);
    expect(one.cid).toMatch(/^bafy/);
    expect(two.cid).toMatch(/^bafy/);
    // The blob work and commits never overlapped (each first try leaves one prepare without a release).
    running = 0;
    most = 0;
    await Promise.all([put("2.0.3"), put("2.0.4")]);
    expect(most).toBe(1);
    expect(keys.size).toBe(0);
  });

  it("keeps the blobs such a record references, and releases them when it is deleted", async () => {
    const { shard, podRepo } = await setup();
    const lifecycle = {
      prepareWrites: vi.fn(async (did: string, writes: unknown[]) => ({
        did,
        writes,
        additions: [],
      })),
      linkWrites: vi.fn(async () => undefined),
      releaseWrites: vi.fn(async () => undefined),
    };
    const gateway = new UnprojectedRecordWriteGateway(
      {} as never,
      podRepo,
      { getByCanonicalAccountId: async () => ({ status: "active" }) as never },
      lifecycle as never,
    );
    const record = {
      $type: "app.example.album",
      cover: {
        $type: "blob",
        ref: { $link: "bafkreicover" },
        mimeType: "image/png",
        size: 10,
      },
    };
    await gateway.putRecord(
      { repo: DID, collection: "app.example.album", rkey: "self", record },
      AUTH,
    );
    expect(lifecycle.prepareWrites).toHaveBeenCalledWith(DID, [
      expect.objectContaining({
        uri: `at://${DID}/app.example.album/self`,
        collection: "app.example.album",
        record,
      }),
    ]);
    expect(lifecycle.linkWrites).toHaveBeenCalled();
    await gateway.deleteRecord(
      { repo: DID, collection: "app.example.album", rkey: "self" },
      AUTH,
    );
    expect(lifecycle.prepareWrites).toHaveBeenLastCalledWith(DID, [
      expect.objectContaining({ action: "delete" }),
    ]);
    expect(lifecycle.releaseWrites).toHaveBeenCalled();
    expect(shard.recordCount(DID)).toBe(0);
  });

  it("keeps Germ’s declaration on first put, and replaces it on the next, with no ActivityPub copy", async () => {
    const { gateway, inner, shard, podRepo } = await setup();
    const put = (record: Record<string, unknown>) =>
      gateway.putRecord(
        {
          repo: DID,
          collection: "com.germnetwork.declaration",
          rkey: "self",
          record,
        },
        AUTH,
      );
    const first = await put(declaration);
    expect(first).toMatchObject({
      uri: `at://${DID}/com.germnetwork.declaration/self`,
      validationStatus: "unknown",
    });
    expect(first.cid).toMatch(/^bafy/);
    const second = await put({ ...declaration, version: "2.0.1" });
    expect(second.cid).not.toBe(first.cid);
    expect(shard.recordCount(DID)).toBe(1);
    expect(inner.putRecord).not.toHaveBeenCalled();
    const stored = await podRepo.getRecord(
      DID,
      "com.germnetwork.declaration",
      "self",
    );
    expect(stored.value).toMatchObject({
      version: "2.0.1",
      currentKey: { $bytes: "AAEC" },
    });
  });

  it("never creates a missing record for an update that must find it there (applyWrites#update)", async () => {
    const { gateway, shard } = await setup();
    await expect(
      gateway.putRecord(
        {
          repo: DID,
          collection: "com.germnetwork.declaration",
          rkey: "self",
          record: declaration,
          mustExist: true,
        },
        AUTH,
      ),
    ).rejects.toMatchObject({ error: "RecordNotFound" });
    expect(shard.recordCount(DID)).toBe(0);
  });

  it("still sends the collections we translate the canonical way", async () => {
    const { gateway, inner } = await setup();
    await gateway.createRecord(
      { repo: DID, collection: "app.bsky.feed.post", record: { text: "hi" } },
      AUTH,
    );
    expect(inner.createRecord).toHaveBeenCalled();
  });

  it("makes a record key when none is given, and deletes such a record the same way", async () => {
    const { gateway, shard } = await setup();
    const made = await gateway.createRecord(
      {
        repo: DID,
        collection: "chat.bsky.actor.declaration",
        record: { allowIncoming: "following" },
      },
      AUTH,
    );
    const rkey = made.uri.split("/").pop() as string;
    expect(rkey).toMatch(/^[a-z2-7]{13}$/);
    await gateway.deleteRecord(
      { repo: DID, collection: "chat.bsky.actor.declaration", rkey },
      AUTH,
    );
    expect(shard.recordCount(DID)).toBe(0);
  });

  it("writes nothing for an account taken down or deactivated, whatever its session", async () => {
    const { gateway, shard } = await setup("suspended");
    await expect(
      gateway.putRecord(
        {
          repo: DID,
          collection: "com.germnetwork.declaration",
          rkey: "self",
          record: declaration,
        },
        AUTH,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      gateway.deleteRecord(
        { repo: DID, collection: "com.germnetwork.declaration", rkey: "self" },
        AUTH,
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(shard.recordCount(DID)).toBe(0);
  });

  it("takes the NSIDs the spec allows, as the read and delete routes do", () => {
    expect(isValidCollection("com.123notes.entry")).toBe(true);
    expect(isValidCollection("com.germnetwork.declaration")).toBe(true);
    expect(isValidCollection("1com.example.thing")).toBe(false);
    expect(isValidCollection("com.example")).toBe(false);
    expect(isValidCollection("not a nsid")).toBe(false);
    expect(isValidRecordKey("config.v1")).toBe(true);
    expect(isValidRecordKey("self")).toBe(true);
    expect(isValidRecordKey("..")).toBe(false);
    expect(isValidRecordKey("a/b")).toBe(false);
  });

  it("refuses a malformed collection, and a check against a lexicon it does not have", async () => {
    const { gateway } = await setup();
    await expect(
      gateway.createRecord(
        { repo: DID, collection: "not a nsid", record: {} },
        AUTH,
      ),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      gateway.createRecord(
        {
          repo: DID,
          collection: "com.example.thing",
          validate: true,
          record: {},
        },
        AUTH,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe("a feed (app.bsky.feed.generator)", () => {
  const collection = "app.bsky.feed.generator";
  const feed = {
    $type: collection,
    did: "did:web:feeds.example",
    displayName: "Birds 🐦‍⬛ of Ohio",
    description: "Seen this week",
    avatar: { $type: "blob", ref: { $link: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku" }, mimeType: "image/png", size: 1000 },
    acceptsInteractions: true,
    contentMode: "app.bsky.feed.defs#contentModeUnspecified",
    createdAt: "2026-12-27T21:00:00.000Z",
  };
  const write = (gateway: UnprojectedRecordWriteGateway, record: Record<string, unknown>, extra = {}) =>
    gateway.createRecord({ repo: DID, collection, rkey: "birds", record, ...extra }, AUTH);

  it("is saved as the app wrote it, and we are told when it is published, changed and deleted", async () => {
    const told: string[] = [];
    const { gateway, shard } = await setup("active", async (uri, change) => {
      told.push(`${change} ${uri}`);
      throw new Error("our list is down");
    });
    const uri = `at://${DID}/${collection}/birds`;
    expect((await write(gateway, feed)).uri).toBe(uri);
    await gateway.putRecord({ repo: DID, collection, rkey: "birds", record: { ...feed, displayName: "Birds" } }, AUTH);
    await gateway.deleteRecord({ repo: DID, collection, rkey: "birds" }, AUTH);
    expect(told).toEqual([`written ${uri}`, `written ${uri}`, `deleted ${uri}`]);
    expect(shard).toBeDefined();
  });

  it.each([
    ["did", { did: "https://feeds.example" }],
    ["displayName", { displayName: undefined }],
    ["displayName", { displayName: "x".repeat(25) }],
    ["createdAt", { createdAt: "yesterday" }],
    ["description", { description: "x".repeat(301) }],
    ["avatar", { avatar: { ...feed.avatar, mimeType: "image/webp" } }],
    ["avatar", { avatar: { ...feed.avatar, size: 1_000_001 } }],
  ])("is refused with a wrong %s, as the reference PDS refuses it", async (field, wrong) => {
    const { gateway } = await setup();
    await expect(write(gateway, { ...feed, ...wrong })).rejects.toThrow(field);
    await expect(write(gateway, { ...feed, ...wrong }, { validate: false })).resolves.toBeDefined();
  });
});
