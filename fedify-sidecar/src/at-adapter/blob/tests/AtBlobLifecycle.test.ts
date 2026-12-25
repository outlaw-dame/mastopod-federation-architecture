import { Readable } from "node:stream";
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

  it("dropping a deleted account releases all its blobs, but keeps bytes another account holds", async () => {
    const { lifecycle, janitor } = setup();
    const own = await lifecycle.putTemporary(DID, bytes("only mine"), "image/jpeg");
    const shared = await lifecycle.putTemporary(DID, bytes("both of us"), "image/jpeg");
    const theirs = await lifecycle.putTemporary(OTHER, bytes("both of us"), "image/jpeg");
    await lifecycle.applyWrites(DID, [
      { action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(own) },
      { action: "create", uri: `at://${DID}/app.bsky.feed.post/2`, collection: "app.bsky.feed.post", record: post(shared) },
    ]);
    await lifecycle.applyWrites(OTHER, [
      { action: "create", uri: `at://${OTHER}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(theirs) },
    ]);

    await lifecycle.dropAccount(DID);
    expect(await lifecycle.access(DID, own.ref.$link)).toBe("not-found");
    expect(await lifecycle.access(DID, shared.ref.$link)).toBe("not-found");
    expect(await lifecycle.access(OTHER, theirs.ref.$link)).toBe("ok");
    expect(janitor.deleteIfUnused).toHaveBeenCalledTimes(1);

    // A second drop (a re-read frame) changes nothing.
    await lifecycle.dropAccount(DID);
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
    const result = await route.handle(Readable.from([Buffer.from("small")]), "image/jpeg", auth);
    expect(result.body).toEqual({ blob: expect.objectContaining({ $type: "blob", mimeType: "image/jpeg", size: 5 }) });
    await expect(route.handle(Readable.from([Buffer.alloc(17)]), "image/jpeg", auth)).rejects.toMatchObject({ error: "PayloadTooLarge" });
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

describe("uploads stay private until a record references them", () => {
  it("stores uploads as temporary and publishes the bytes when a record links them", async () => {
    const store = new DefaultAtBlobStore();
    const put = vi.spyOn(store, "putBlob");
    const janitor = { deleteIfUnused: vi.fn(async () => undefined), publish: vi.fn(async (_sha: string, _mime: string) => undefined) };
    const lifecycle = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex(), { janitor });
    const blob = await lifecycle.putTemporary(DID, bytes("draft"), "image/jpeg");
    expect((put.mock.calls[0] as unknown[] | undefined)?.[3]).toMatchObject({ temporary: true });
    expect(janitor.publish).not.toHaveBeenCalled();

    await lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]);
    expect(janitor.publish).toHaveBeenCalledTimes(1);
    expect(janitor.publish.mock.calls[0]?.[1]).toBe("image/jpeg");
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("ok");
  });

  it("does not link a blob whose bytes could not be published", async () => {
    const store = new DefaultAtBlobStore();
    const janitor = { deleteIfUnused: vi.fn(async () => undefined), publish: vi.fn(async () => { throw new Error("410"); }) };
    const lifecycle = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex(), { janitor });
    const blob = await lifecycle.putTemporary(DID, bytes("draft"), "image/jpeg");
    await expect(
      lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]),
    ).rejects.toThrow();
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("not-found");
  });
});

describe("takedowns reach the bytes", () => {
  it("a takedown quarantines the bytes; they return only when the last takedown on them is lifted", async () => {
    const store = new DefaultAtBlobStore();
    const janitor = {
      deleteIfUnused: vi.fn(async () => undefined),
      quarantine: vi.fn(async () => undefined),
      unquarantine: vi.fn(async () => undefined),
    };
    const lifecycle = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex(), { janitor });
    const blob = await lifecycle.putTemporary(DID, bytes("reported"), "image/jpeg");
    await lifecycle.putTemporary(OTHER, bytes("reported"), "image/jpeg");
    await lifecycle.setTakedown(DID, blob.ref.$link, "MOD-1");
    await lifecycle.setTakedown(OTHER, blob.ref.$link, "MOD-2");
    expect(janitor.quarantine).toHaveBeenCalledTimes(2);

    await lifecycle.setTakedown(DID, blob.ref.$link, null);
    expect(janitor.unquarantine).not.toHaveBeenCalled();
    await lifecycle.setTakedown(OTHER, blob.ref.$link, null);
    expect(janitor.unquarantine).toHaveBeenCalledTimes(1);
  });

  it("taken-down bytes are refused before anything is stored, whichever account uploads them", async () => {
    const { lifecycle, store } = setup();
    const blob = await lifecycle.putTemporary(DID, bytes("reported"), "image/jpeg");
    await lifecycle.setTakedown(DID, blob.ref.$link, "MOD-1");
    const put = vi.spyOn(store, "putBlob");
    await expect(lifecycle.putTemporary(OTHER, bytes("reported"), "image/jpeg")).rejects.toMatchObject({ code: "BlobTakendown" });
    await expect(lifecycle.putTemporary(DID, bytes("reported"), "image/jpeg")).rejects.toMatchObject({ code: "BlobTakendown" });
    expect(put).not.toHaveBeenCalled();
  });

  it("an account takedown stops links to all its blobs and pulls them under a hold of its own, until lifted", async () => {
    const store = new DefaultAtBlobStore();
    const janitor = {
      deleteIfUnused: vi.fn(async () => undefined),
      quarantine: vi.fn(async (_sha: string, _mime: string, _reason?: string) => undefined),
      unquarantine: vi.fn(async (_sha: string, _mime: string, _reason?: string) => undefined),
    };
    const lifecycle = new AtBlobLifecycle(store, new MemoryBlobLifecycleIndex(), { janitor });
    const first = await lifecycle.putTemporary(DID, bytes("one"), "image/jpeg");
    const second = await lifecycle.putTemporary(DID, bytes("two"), "image/png");
    await lifecycle.applyWrites(DID, [
      { action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(first) },
      { action: "create", uri: `at://${DID}/app.bsky.feed.post/2`, collection: "app.bsky.feed.post", record: post(second) },
    ]);

    await lifecycle.setAccountTakedown(DID, true);
    expect(await lifecycle.access(DID, first.ref.$link)).toBe("takendown");
    expect(await lifecycle.access(DID, second.ref.$link)).toBe("takendown");
    expect(janitor.quarantine).toHaveBeenCalledTimes(2);
    expect(janitor.quarantine.mock.calls.every((call) => call[2] === `account:${DID}`)).toBe(true);
    await expect(lifecycle.putTemporary(DID, bytes("three"), "image/jpeg")).rejects.toMatchObject({ code: "BlobTakendown" });

    await lifecycle.setAccountTakedown(DID, false);
    expect(await lifecycle.access(DID, first.ref.$link)).toBe("ok");
    expect(janitor.unquarantine).toHaveBeenCalledTimes(2);
    expect(janitor.unquarantine.mock.calls.every((call) => call[2] === `account:${DID}`)).toBe(true);
  });

  it("com.atproto.admin.updateSubjectStatus takes down a blob and suspends an account, admin only", async () => {
    const Fastify = (await import("fastify")).default;
    const { registerAtAdminSubjectStatusRoutes } = await import("../../xrpc/AtAdminSubjectStatusRoutes.js");
    const { lifecycle } = setup();
    const blob = await lifecycle.putTemporary(DID, bytes("photo"), "image/jpeg");
    await lifecycle.applyWrites(DID, [{ action: "create", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post", record: post(blob) }]);
    const binding = { atprotoDid: DID, status: "active", updatedAt: "2026-12-01T00:00:00Z" };
    const identityRepo = {
      getByAtprotoDid: vi.fn(async (did: string) => (did === DID ? { ...binding } : null)),
      update: vi.fn(async (next: typeof binding) => { Object.assign(binding, next); }),
    };
    const app = Fastify();
    registerAtAdminSubjectStatusRoutes(app, { adminToken: "secret", blobLifecycle: lifecycle, identityRepo: identityRepo as never });

    const blobSubject = { $type: "com.atproto.admin.defs#repoBlobRef", did: DID, cid: blob.ref.$link };
    const denied = await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", payload: { subject: blobSubject, takedown: { applied: true } } });
    expect(denied.statusCode).toBe(401);

    const auth = { authorization: "Bearer secret" };
    const taken = await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", headers: auth, payload: { subject: blobSubject, takedown: { applied: true, ref: "MOD-7" } } });
    expect(taken.statusCode).toBe(200);
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("takendown");
    const status = await app.inject({ method: "GET", url: `/xrpc/com.atproto.admin.getSubjectStatus?did=${DID}&blob=${blob.ref.$link}`, headers: auth });
    expect(status.json()).toMatchObject({ takedown: { applied: true } });

    const repoSubject = { $type: "com.atproto.admin.defs#repoRef", did: DID };
    await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", headers: auth, payload: { subject: repoSubject, takedown: { applied: true }, deactivated: { applied: true } } });
    expect(binding.status).toBe("suspended");
    // The account's other blobs follow its takedown.
    const other = await lifecycle.putTemporary(OTHER, bytes("untouched"), "image/jpeg");
    expect(await lifecycle.access(DID, blob.ref.$link)).toBe("takendown");
    await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", headers: auth, payload: { subject: repoSubject, takedown: { applied: false } } });
    expect(binding.status).toBe("active");
    await expect(lifecycle.putTemporary(DID, bytes("after"), "image/jpeg")).resolves.toBeDefined();
    expect(other).toBeDefined();
    await app.close();
  });

  it("lifting an account takedown restores a deactivation the owner made before it", async () => {
    const Fastify = (await import("fastify")).default;
    const { registerAtAdminSubjectStatusRoutes } = await import("../../xrpc/AtAdminSubjectStatusRoutes.js");
    let binding: Record<string, unknown> = { atprotoDid: DID, status: "deactivated", updatedAt: "2026-12-01T00:00:00Z" };
    const identityRepo = {
      getByAtprotoDid: vi.fn(async (did: string) => (did === DID ? { ...binding } : null)),
      update: vi.fn(async (next: Record<string, unknown>) => { binding = { ...next }; }),
    };
    const app = Fastify();
    registerAtAdminSubjectStatusRoutes(app, { adminToken: "secret", identityRepo: identityRepo as never });
    const auth = { authorization: "Bearer secret" };
    const subject = { $type: "com.atproto.admin.defs#repoRef", did: DID };

    // The moderation bridge suspends with takedown and deactivated together.
    await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", headers: auth, payload: { subject, takedown: { applied: true, ref: "MOD-9" }, deactivated: { applied: true } } });
    expect(binding["status"]).toBe("suspended");
    const status = await app.inject({ method: "GET", url: `/xrpc/com.atproto.admin.getSubjectStatus?did=${DID}`, headers: auth });
    expect(status.json()).toMatchObject({ takedown: { applied: true }, deactivated: { applied: true } });

    await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", headers: auth, payload: { subject, takedown: { applied: false } } });
    expect(binding["status"]).toBe("deactivated");
    expect(binding["statusBeforeTakedown"]).toBeUndefined();

    // Lifting a takedown that is not there does not reactivate the account either.
    await app.inject({ method: "POST", url: "/xrpc/com.atproto.admin.updateSubjectStatus", headers: auth, payload: { subject, takedown: { applied: false } } });
    expect(binding["status"]).toBe("deactivated");
    await app.close();
  });
});

describe("blob release waits for the commit", () => {
  async function profileWorker(lifecycle: AtBlobLifecycle, persist: (ops: unknown) => Promise<void>) {
    const { DefaultAtProjectionWorker } = await import("../../projection/AtProjectionWorker.js");
    let record: Record<string, unknown> = {};
    let alias: unknown = null;
    let rev = 0;
    let exists = false;
    const worker = new DefaultAtProjectionWorker(
      { canProjectProfile: () => ({ allowed: true }) } as never,
      { getByCanonicalAccountId: async () => ({ canonicalAccountId: "acct-1", atprotoDid: DID }) } as never,
      {
        // The repository commit (applyWrites); `persist` decides whether it lands.
        commit: async (ops: Array<Record<string, unknown>>) => {
          await persist(ops);
          rev += 1;
          exists = true;
          return { did: DID, rev: String(rev), commitCid: `commit-${rev}`, ops };
        },
        recordExists: async () => exists,
      } as never,
      { serialize: async () => record } as never,
      {} as never,
      {} as never,
      { profileRkey: () => "self" } as never,
      { getByCanonicalRefId: async () => alias, put: async (next: unknown) => { alias = next; } } as never,
      { publish: async () => undefined } as never,
      { blobLifecycle: lifecycle } as never,
    );
    return {
      upsert: (avatar: unknown) => {
        record = { $type: "app.bsky.actor.profile", avatar };
        return worker.onProfileUpserted({ profile: { id: "acct-1" } as never, identity: {}, emittedAt: "2026-12-03T00:00:00Z" });
      },
    };
  }

  it("keeps the old blob when saving the commit that replaces it fails, and releases it once a commit is saved", async () => {
    const { lifecycle, janitor, store } = setup();
    const persist = vi.fn(async (_ops: unknown) => undefined);
    const { upsert } = await profileWorker(lifecycle, persist);

    const oldAvatar = await lifecycle.putTemporary(DID, bytes("old avatar"), "image/png");
    await upsert(oldAvatar);
    expect(await lifecycle.access(DID, oldAvatar.ref.$link)).toBe("ok");

    const newAvatar = await lifecycle.putTemporary(DID, bytes("new avatar"), "image/png");
    persist.mockRejectedValueOnce(new Error("repo store unavailable"));
    await expect(upsert(newAvatar)).rejects.toThrow("repo store unavailable");
    // The stored profile still references the old avatar: its bytes must stay.
    expect(janitor.deleteIfUnused).not.toHaveBeenCalled();
    expect(await lifecycle.access(DID, oldAvatar.ref.$link)).toBe("ok");
    expect(await store.getBlobMetadata(DID, oldAvatar.ref.$link)).not.toBeNull();

    await upsert(newAvatar);
    expect(await lifecycle.access(DID, newAvatar.ref.$link)).toBe("ok");
    expect(await lifecycle.access(DID, oldAvatar.ref.$link)).toBe("not-found");
    expect(janitor.deleteIfUnused).toHaveBeenCalledTimes(1);
  });

  describe("blobs held by space records", () => {
    const publicWrite = (blob: { ref: { $link: string }; mimeType: string; size: number }, rkey = "1") => ({
      action: "create" as const,
      uri: `at://${DID}/app.bsky.feed.post/${rkey}`,
      collection: "app.bsky.feed.post",
      record: post(blob),
    });

    it("are kept out of the sweep and of public serving, and served only to spaces", async () => {
      const { lifecycle, janitor, now } = setup();
      const blob = await lifecycle.putTemporary(DID, bytes("space image"), "image/png");
      await lifecycle.holdForSpace(DID, [blob.ref.$link]);
      now.t += 2 * 3_600_000;
      expect(await lifecycle.sweepExpiredTemporary()).toBe(0);
      expect(await lifecycle.access(DID, blob.ref.$link)).toBe("not-found");
      expect((await lifecycle.listBlobs(DID)).cids).toEqual([]);
      expect(await lifecycle.spaceAccess(DID, blob.ref.$link)).toBe("ok");
      expect(await lifecycle.spaceAccess(OTHER, blob.ref.$link)).toBe("not-found");

      // Uploading the same bytes again does not demote it to temporary.
      await lifecycle.putTemporary(DID, bytes("space image"), "image/png");
      now.t += 2 * 3_600_000;
      expect(await lifecycle.sweepExpiredTemporary()).toBe(0);

      await lifecycle.releaseFromSpace(DID, [blob.ref.$link]);
      expect(await lifecycle.spaceAccess(DID, blob.ref.$link)).toBe("not-found");
      expect(janitor.deleteIfUnused).toHaveBeenCalledTimes(1);
    });

    it("an imported space record holds a blob uploaded after it", async () => {
      const { lifecycle, now } = setup();
      const cid = (await new DefaultAtBlobStore().putBlob(DID, bytes("later"), "image/png")).cid;
      await lifecycle.holdForSpace(DID, [cid]);
      expect(await lifecycle.spaceAccess(DID, cid)).toBe("not-found");
      await lifecycle.putTemporary(DID, bytes("later"), "image/png");
      now.t += 2 * 3_600_000;
      expect(await lifecycle.sweepExpiredTemporary()).toBe(0);
      expect(await lifecycle.spaceAccess(DID, cid)).toBe("ok");
    });

    it("a blob also in a public record stays public; when that record goes, only its spaces serve it", async () => {
      const { lifecycle, janitor } = setup();
      const blob = await lifecycle.putTemporary(DID, bytes("shared"), "image/png");
      await lifecycle.holdForSpace(DID, [blob.ref.$link]);
      await lifecycle.applyWrites(DID, [publicWrite(blob)]);
      expect(await lifecycle.access(DID, blob.ref.$link)).toBe("ok");
      await lifecycle.releaseFromSpace(DID, [blob.ref.$link]);
      expect(await lifecycle.access(DID, blob.ref.$link)).toBe("ok");

      await lifecycle.holdForSpace(DID, [blob.ref.$link]);
      await lifecycle.applyWrites(DID, [{ action: "delete", uri: `at://${DID}/app.bsky.feed.post/1`, collection: "app.bsky.feed.post" }]);
      expect(await lifecycle.access(DID, blob.ref.$link)).toBe("not-found");
      expect(await lifecycle.spaceAccess(DID, blob.ref.$link)).toBe("ok");
      expect(janitor.deleteIfUnused).not.toHaveBeenCalled();
    });

    it("are dropped with a deleted account, and not served under an account takedown", async () => {
      const { lifecycle, janitor } = setup();
      const blob = await lifecycle.putTemporary(DID, bytes("gone"), "image/png");
      await lifecycle.holdForSpace(DID, [blob.ref.$link]);
      await lifecycle.setAccountTakedown(DID, true);
      expect(await lifecycle.spaceAccess(DID, blob.ref.$link)).toBe("takendown");
      await lifecycle.dropAccount(DID);
      expect(janitor.deleteIfUnused).toHaveBeenCalledTimes(1);
      await lifecycle.setAccountTakedown(DID, false);
      expect(await lifecycle.spaceAccess(DID, blob.ref.$link)).toBe("not-found");
    });
  });
});
