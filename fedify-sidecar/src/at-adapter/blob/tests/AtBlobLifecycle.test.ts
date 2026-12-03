import { describe, expect, it, vi } from "vitest";
import { DefaultAtBlobStore } from "../AtBlobStore.js";
import { AtBlobLifecycle, BlobLifecycleError, MemoryBlobLifecycleIndex } from "../AtBlobLifecycle.js";
import { checkBlobConstraints, findBlobRefs } from "../AtBlobConstraints.js";
import { SyncGetBlobRoute } from "../../xrpc/routes/SyncGetBlobRoute.js";
import { RepoUploadBlobRoute } from "../../xrpc/routes/RepoUploadBlobRoute.js";
import { SyncListBlobsRoute } from "../../xrpc/routes/SyncListBlobsRoute.js";

const DID = "did:plc:alice123456789abcdefghij";
const OTHER = "did:plc:bob123456789abcdefghijkl";
const bytes = (text: string) => new TextEncoder().encode(text);

function setup(now = { t: 1_000_000 }) {
  const store = new DefaultAtBlobStore();
  const janitor = { deleteIfUnused: vi.fn(async () => undefined) };
  const lifecycle = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex(), {
    temporaryTtlSeconds: 3_600,
    janitor,
    now: () => now.t,
  });
  return { store, lifecycle, janitor, now };
}

function post(blob: { ref: { $link: string }; mimeType: string; size: number }) {
  return {
    $type: "app.bsky.feed.post",
    text: "hi",
    createdAt: "2026-12-03T00:00:00.000Z",
    embed: { $type: "app.bsky.embed.images", images: [{ alt: "", image: blob }] },
  };
}

const resolver = { resolveRepoInput: async (repo: string) => ({ did: repo }) } as never;

describe("ATProto blob lifecycle (blob spec)", () => {
  it("an upload is temporary: held but not served or listed until a record references it", async () => {
    const { lifecycle } = setup();
    const blob = await lifecycle.putTemporary(DID, bytes("image bytes"), "image/jpeg");
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("not-found");
    expect((await lifecycle.listBlobs(DID)).cids).toEqual([]);

    await lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]);
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("ok");
    expect((await lifecycle.listBlobs(DID)).cids).toEqual([blob.ref.$link]);
  });

  it("refuses a record that references a blob the account does not hold, or with a different type or size", async () => {
    const { lifecycle } = setup();
    const theirs = await lifecycle.putTemporary(OTHER, bytes("not yours"), "image/jpeg");
    await expect(lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(theirs) }]))
      .rejects.toMatchObject({ code: "BlobNotFound" });

    const mine = await lifecycle.putTemporary(DID, bytes("mine"), "image/jpeg");
    await expect(lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/2`, collection: "app.bsky.feed.post", record: post({ ...mine, size: mine.size + 1 }) }]))
      .rejects.toMatchObject({ code: "InvalidSize" });
    await expect(lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/3`, collection: "app.bsky.feed.post", record: post({ ...mine, mimeType: "image/png" }) }]))
      .rejects.toMatchObject({ code: "InvalidMimeType" });
  });

  it("enforces the app.bsky lexicon limits when the record is written", async () => {
    const refs = findBlobRefs("app.bsky.actor.profile", {
      avatar: { $type: "blob", ref: { $link: "bafkreix" }, mimeType: "image/webp", size: 10 },
      banner: { $type: "blob", ref: { $link: "bafkreiy" }, mimeType: "image/jpeg", size: 1_000_001 },
    });
    expect(checkBlobConstraints(refs).map((violation) => `${violation.path}:${violation.reason}`)).toEqual(["avatar:mime", "banner:size"]);

    const quoteWithVideo = findBlobRefs("app.bsky.feed.post", {
      embed: {
        $type: "app.bsky.embed.recordWithMedia",
        media: { $type: "app.bsky.embed.video", video: { $type: "blob", ref: { $link: "bafkreiz" }, mimeType: "video/webm", size: 5 } },
      },
    });
    expect(checkBlobConstraints(quoteWithVideo)).toEqual([expect.objectContaining({ path: "embed.media.video", reason: "mime" })]);
  });

  it("deleting the last record that references a blob releases it, and the bytes when nobody else holds them", async () => {
    const { lifecycle, janitor } = setup();
    const blob = await lifecycle.putTemporary(DID, bytes("shared image"), "image/jpeg");
    const uri1 = `at://${DID}/app.bsky.feed.post/1`;
    const uri2 = `at://${DID}/app.bsky.feed.post/2`;
    await lifecycle.applyWrites(DID, [{ action: "create", uri: uri1, collection: "app.bsky.feed.post", record: post(blob) }]);
    await lifecycle.applyWrites(DID, [{ action: "create", uri: uri2, collection: "app.bsky.feed.post", record: post(blob) }]);

    await lifecycle.applyWrites(DID, [{ action: "delete", uri: uri1, collection: "app.bsky.feed.post" }]);
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("ok");

    await lifecycle.applyWrites(DID, [{ action: "delete", uri: uri2, collection: "app.bsky.feed.post" }]);
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("not-found");
    expect(janitor.deleteIfUnused).toHaveBeenCalledTimes(1);
  });

  it("keeps the bytes while another account still holds the same blob", async () => {
    const { lifecycle, janitor } = setup();
    const a = await lifecycle.putTemporary(DID, bytes("same bytes"), "image/jpeg");
    await lifecycle.putTemporary(OTHER, bytes("same bytes"), "image/jpeg");
    const uri = `at://${DID}/app.bsky.feed.post/1`;
    await lifecycle.applyWrites(DID, [{ action: "create", uri, collection: "app.bsky.feed.post", record: post(a) }]);
    await lifecycle.applyWrites(DID, [{ action: "delete", uri, collection: "app.bsky.feed.post" }]);
    expect(janitor.deleteIfUnused).not.toHaveBeenCalled();
  });

  it("an update that keeps the blob keeps it; one that swaps it releases the old one", async () => {
    const { lifecycle } = setup();
    const first = await lifecycle.putTemporary(DID, bytes("first"), "image/jpeg");
    const second = await lifecycle.putTemporary(DID, bytes("second"), "image/jpeg");
    const uri = `at://${DID}/app.bsky.feed.post/1`;
    await lifecycle.applyWrites(DID, [{ action: "create", uri, collection: "app.bsky.feed.post", record: post(first) }]);
    await lifecycle.applyWrites(DID, [{ action: "update", uri, collection: "app.bsky.feed.post", record: post(first) }]);
    expect(await lifecycle.access(DID, first.ref.$link)).toBe("ok");
    await lifecycle.applyWrites(DID, [{ action: "update", uri, collection: "app.bsky.feed.post", record: post(second) }]);
    expect(await lifecycle.access(DID, first.ref.$link)).toBe("not-found");
    expect(await lifecycle.access(DID, second.ref.$link)).toBe("ok");
  });

  it("drops unreferenced uploads after the grace period, never before one hour", async () => {
    const { lifecycle, now, janitor } = setup();
    const blob = await lifecycle.putTemporary(DID, bytes("abandoned"), "image/jpeg");
    now.t += 59 * 60_000;
    expect(await lifecycle.sweepExpiredTemporary()).toBe(0);
    now.t += 2 * 60_000;
    expect(await lifecycle.sweepExpiredTemporary()).toBe(1);
    expect(janitor.deleteIfUnused).toHaveBeenCalledTimes(1);
    await expect(lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]))
      .rejects.toMatchObject({ code: "BlobNotFound" });
  });

  it("a taken-down blob is not served and cannot be uploaded again", async () => {
    const { lifecycle } = setup();
    const blob = await lifecycle.putTemporary(DID, bytes("reported"), "image/jpeg");
    await lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]);
    await lifecycle.setTakedown(DID, blob.ref.$link, "MOD-1");
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("takendown");
    await expect(lifecycle.putTemporary(DID, bytes("reported"), "image/jpeg")).rejects.toBeInstanceOf(BlobLifecycleError);
  });
});

describe("blob routes", () => {
  it("getBlob serves only referenced blobs and refuses suspended and deactivated accounts", async () => {
    const { store, lifecycle } = setup();
    const status: { value: "active" | "suspended" | "deactivated" } = { value: "active" };
    const route = new SyncGetBlobRoute({
      blobStore: store,
      handleResolutionReader: resolver,
      blobLifecycle: lifecycle,
      accountStatus: async () => status.value,
    });
    const blob = await lifecycle.putTemporary(DID, bytes("photo"), "image/jpeg");
    await expect(route.handle(DID, blob.ref.$link)).rejects.toMatchObject({ error: "BlobNotFound" });

    await lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]);
    const served = await route.handle(DID, blob.ref.$link);
    expect(served.headers["Content-Security-Policy"]).toBe("default-src 'none'; sandbox");

    status.value = "suspended";
    await expect(route.handle(DID, blob.ref.$link)).rejects.toMatchObject({ error: "RepoSuspended" });
    status.value = "deactivated";
    await expect(route.handle(DID, blob.ref.$link)).rejects.toMatchObject({ error: "RepoDeactivated" });
  });

  it("uploadBlob returns a temporary blob ref and enforces the size cap", async () => {
    const { lifecycle } = setup();
    const route = new RepoUploadBlobRoute({ blobLifecycle: lifecycle, maxBytes: 16, rejectLocationMetadata: true });
    const auth = { did: DID, canonicalAccountId: "acct", handle: "alice.test" } as never;
    const result = await route.handle(Buffer.from("small"), "image/jpeg", auth);
    expect(result.body).toEqual({ blob: expect.objectContaining({ $type: "blob", mimeType: "image/jpeg", size: 5 }) });
    await expect(route.handle(Buffer.alloc(17), "image/jpeg", auth)).rejects.toMatchObject({ error: "PayloadTooLarge" });
  });

  it("listBlobs pages through referenced blobs only", async () => {
    const { lifecycle } = setup();
    const route = new SyncListBlobsRoute({ blobLifecycle: lifecycle, handleResolutionReader: resolver });
    const refs = [];
    for (const text of ["one", "two", "three"]) {
      const blob = await lifecycle.putTemporary(DID, bytes(text), "image/jpeg");
      refs.push(blob);
      await lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/${text}`, collection: "app.bsky.feed.post", record: post(blob) }]);
    }
    await lifecycle.putTemporary(DID, bytes("temporary"), "image/jpeg");
    const first = await route.handle(DID, undefined, "2");
    expect(first.body.cids).toHaveLength(2);
    const second = await route.handle(DID, first.body.cursor, "2");
    expect([...first.body.cids, ...second.body.cids].sort()).toEqual(refs.map((ref) => ref.ref.$link).sort());
    expect(second.body.cursor).toBeUndefined();
  });
});
