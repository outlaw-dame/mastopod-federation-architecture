import { afterEach, describe, expect, it, vi } from "vitest";
import { mapToXrpcError } from "../xrpc/middleware/XrpcErrorMapper.js";
import { AtRepoCommitService } from "./AtRepoCommitService.js";
import { AtprotoRepositoryNotReadyError, AtprotoRepositoryReadiness } from "./AtprotoRepositoryReadiness.js";
import { HttpPodRepoClient } from "./PodRepoClient.js";
import { parsePodRepoShardMap } from "./PodRepoShardMap.js";
import { FakePodRepoShard } from "./tests/fakePodRepoShard.js";
import { buildPodRepoHarness, TEST_DID, type PodRepoHarness } from "../tests/support/podRepoHarness.js";

const TOKEN = "readiness-test-token";

function client(map: Record<string, unknown>, token = TOKEN) {
  return new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(JSON.stringify(map)),
    token,
    requestTimeoutMs: 2_000,
    maxAttempts: 1,
  });
}

const shards: FakePodRepoShard[] = [];
afterEach(async () => {
  await Promise.all(shards.splice(0).map((shard) => shard.close()));
});

describe("repository readiness fails closed", () => {
  it("is ready only when every shard answers with our token accepted", async () => {
    const shard = await FakePodRepoShard.start(TOKEN);
    shards.push(shard);
    const result = await client({ 0: { vshards: "00-ff", url: shard.url } }).checkReady();
    expect(result).toEqual({ ready: true, shards: [{ shardId: "0", ready: true }] });
    // The probe is authenticated and carries no DID.
    expect(shard.requests[0]).toMatchObject({ route: "getHead", query: {}, authorization: `Bearer ${TOKEN}` });
  });

  it("is not ready without a token, without a shard address, with a refused token, or with an unreachable shard", async () => {
    const shard = await FakePodRepoShard.start(TOKEN);
    shards.push(shard);

    expect(await client({ 0: { vshards: "00-ff", url: shard.url } }, "").checkReady()).toMatchObject({
      ready: false,
      reason: "ACTIVITYPODS_TOKEN is not set",
    });
    expect(await client({ 0: { vshards: "00-ff" } }).checkReady()).toMatchObject({
      ready: false,
      reason: "shard 0: no url in ATPROTO_REPO_SHARDS",
    });
    expect(await client({ 0: { vshards: "00-ff", url: shard.url } }, "another-token").checkReady()).toMatchObject({
      ready: false,
      reason: "shard 0: token refused",
    });
    expect(await client({ 0: { vshards: "00-ff", url: "http://127.0.0.1:9" } }).checkReady()).toMatchObject({
      ready: false,
      reason: "shard 0: unreachable",
    });
    expect(await client({ 0: { vshards: "00-7f", url: shard.url } }).checkReady()).toMatchObject({
      ready: false,
      reason: "128 vshards have no shard",
    });
  });

  it("caches a ready answer and probes again soon after a failure", async () => {
    let now = 0;
    const checkReady = vi
      .fn()
      .mockResolvedValueOnce({ ready: false, reason: "shard 0: unreachable", shards: [] })
      .mockResolvedValue({ ready: true, shards: [] });
    const readiness = new AtprotoRepositoryReadiness({ checkReady }, { readyTtlMs: 30_000, notReadyTtlMs: 5_000, now: () => now });

    await expect(readiness.assertReady()).rejects.toBeInstanceOf(AtprotoRepositoryNotReadyError);
    now = 1_000;
    await expect(readiness.assertReady()).rejects.toBeInstanceOf(AtprotoRepositoryNotReadyError);
    expect(checkReady).toHaveBeenCalledTimes(1);
    now = 6_000;
    await expect(readiness.assertReady()).resolves.toBeUndefined();
    now = 20_000;
    await expect(readiness.assertReady()).resolves.toBeUndefined();
    expect(checkReady).toHaveBeenCalledTimes(2);
  });

  it("starts no write (no applyWrites, alias change or event) while not ready", async () => {
    const applyWrites = vi.fn();
    const aliasStore = { updateCidAndRev: vi.fn(), markDeleted: vi.fn(), getByCanonicalRefId: vi.fn() };
    const publish = vi.fn();
    const readiness = new AtprotoRepositoryReadiness({
      checkReady: async () => ({ ready: false, reason: "shard 0: unreachable", shards: [] }),
    });
    const service = new AtRepoCommitService({ applyWrites } as never, aliasStore as never, { publish } as never, readiness);
    await expect(
      service.commit(
        [{
          did: TEST_DID, canonicalAccountId: "acct", opId: "op", opType: "create",
          collection: "app.bsky.feed.post", rkey: "3kaaaaaaaaaaa", canonicalRefId: "post-1",
          record: { text: "x" }, emittedAt: "2026-12-10T00:00:00Z",
        }],
        { idempotencyKey: "k" },
      ),
    ).rejects.toBeInstanceOf(AtprotoRepositoryNotReadyError);
    expect(applyWrites).not.toHaveBeenCalled();
    expect(aliasStore.updateCidAndRev).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("repository readiness at the real XRPC HTTP boundary", () => {
  let harness: PodRepoHarness | null = null;
  afterEach(async () => {
    await harness?.app.close();
    harness = null;
  });

  it("answers a stable 503 for reads and writes when the repository service is down", async () => {
    harness = await buildPodRepoHarness();
    await harness.shard.close(); // the shard goes away

    const read = await harness.app.inject({
      method: "GET",
      url: "/xrpc/com.atproto.sync.getRepo?did=" + encodeURIComponent(TEST_DID),
    });
    expect(read.statusCode).toBe(503);
    expect(read.json()).toEqual({
      error: "ServiceUnavailable",
      message: "Signed repository storage is not available",
    });
    expect(read.headers["x-content-type-options"]).toBe("nosniff");

    const write = await harness.app.inject({
      method: "POST",
      url: "/xrpc/com.atproto.repo.createRecord",
      headers: { authorization: `Bearer ${await harness.createAccessJwt()}` },
      payload: {
        repo: TEST_DID, collection: "app.bsky.feed.post",
        record: { $type: "app.bsky.feed.post", text: "test-only", createdAt: "2026-11-14T12:00:00Z" },
      },
    });
    expect(write.statusCode).toBe(503);
    expect(write.json()).toEqual({
      error: "ServiceUnavailable",
      message: "Signed repository storage is not available",
    });
    expect(harness.shard.requestsFor("applyWrites")).toHaveLength(0);
    expect(harness.events.filter((event) => event.topic === "at.commit.v1")).toHaveLength(0);
  });

  it("does not trust arbitrary HTTP-status-looking objects as repository readiness errors", () => {
    const impostor = Object.assign(new Error("sensitive internal detail"), {
      statusCode: 503, code: "ATPROTO_PDS_REPOSITORY_NOT_READY",
      retryable: false,
    });
    expect(mapToXrpcError(impostor)).toEqual({
      status: 500,
      body: {
        error: "InternalServerError",
        message: "An unexpected error occurred",
      },
    });
    expect(mapToXrpcError(new AtprotoRepositoryNotReadyError())).toEqual({
      status: 503,
      body: {
        error: "ServiceUnavailable",
        message: "Signed repository storage is not available",
      },
    });
  });
});
