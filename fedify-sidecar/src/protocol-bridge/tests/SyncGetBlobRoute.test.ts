import { describe, expect, it } from "vitest";
import { DefaultAtBlobStore } from "../../at-adapter/blob/AtBlobStore.js";
import { rawBlobCidFromBytes } from "../../at-adapter/blob/BlobCid.js";
import { SyncGetBlobRoute } from "../../at-adapter/xrpc/routes/SyncGetBlobRoute.js";

const makeRoute = (blobStore: DefaultAtBlobStore) =>
  new SyncGetBlobRoute({
    blobStore,
    handleResolutionReader: {
      resolveRepoInput: async (did: string) => ({ did, handle: "alice.example.com" }),
    } as any,
  });

describe("com.atproto.sync.getBlob route", () => {
  it("serves immutable blob bytes with the reference PDS's protective headers", async () => {
    const blobStore = new DefaultAtBlobStore();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01]);
    const meta = await blobStore.putBlob("did:plc:alice", bytes, "image/jpeg");
    expect(meta.cid).toBe(rawBlobCidFromBytes(bytes));

    const result = await makeRoute(blobStore).handle("did:plc:alice", meta.cid);
    expect(result.body).toEqual(bytes);
    expect(result.headers).toEqual(
      expect.objectContaining({
        "Content-Type": "image/jpeg",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        ETag: `"${meta.cid}"`,
        "Content-Disposition": `attachment; filename="${meta.cid}"`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
      }),
    );
  });

  it("answers BlobNotFound for a blob another account uploaded", async () => {
    const blobStore = new DefaultAtBlobStore();
    const meta = await blobStore.putBlob("did:plc:alice", new Uint8Array([1, 2, 3]), "image/png");
    await expect(makeRoute(blobStore).handle("did:plc:bob", meta.cid)).rejects.toMatchObject({
      status: 404,
      error: "BlobNotFound",
    });
  });

  it("rejects CIDs that are not CIDv1 raw sha2-256", async () => {
    const route = makeRoute(new DefaultAtBlobStore());
    await expect(route.handle("did:plc:alice", "bafkreimockblobcid123")).rejects.toMatchObject({
      error: "InvalidRequest",
    });
  });
});
