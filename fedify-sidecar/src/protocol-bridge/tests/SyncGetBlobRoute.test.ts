import { describe, expect, it } from "vitest";
import { DefaultAtBlobStore } from "../../at-adapter/blob/AtBlobStore.js";
import { rawBlobCidFromBytes } from "../../at-adapter/blob/BlobCid.js";
import { isRedirectableBlobType, SyncGetBlobRoute } from "../../at-adapter/xrpc/routes/SyncGetBlobRoute.js";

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

  describe("redirect to the public copy (atproto #5593)", () => {
    const resolver = { resolveRepoInput: async (did: string) => ({ did, handle: "alice.example.com" }) } as any;

    it("answers an image with a 307 to its public copy, uncached, without reading the bytes", async () => {
      const blobStore = new DefaultAtBlobStore();
      const meta = await blobStore.putBlob("did:plc:alice", new Uint8Array([0xff, 0xd8, 0xff, 0x09]), "image/jpeg");
      let reads = 0;
      const read = blobStore.getBlob.bind(blobStore);
      blobStore.getBlob = async (did, cid) => {
        reads += 1;
        return read(did, cid);
      };
      const asked: Array<[string, string]> = [];
      const route = new SyncGetBlobRoute({
        blobStore,
        handleResolutionReader: resolver,
        publicUrl: async (cid, mimeType) => {
          asked.push([cid, mimeType]);
          return `https://media.example.com/${cid}.jpg`;
        },
      });
      const result = await route.handle("did:plc:alice", meta.cid);
      expect(result.status).toBe(307);
      expect(result.headers).toEqual({ Location: `https://media.example.com/${meta.cid}.jpg`, "Cache-Control": "no-store" });
      expect(result.body.byteLength).toBe(0);
      expect(asked).toEqual([[meta.cid, "image/jpeg"]]);
      expect(reads).toBe(0);
    });

    it("streams types a browser could run as a document, with the download headers", async () => {
      const blobStore = new DefaultAtBlobStore();
      const svg = await blobStore.putBlob("did:plc:alice", new TextEncoder().encode("<svg/>"), "image/svg+xml");
      const html = await blobStore.putBlob("did:plc:alice", new TextEncoder().encode("<p>"), "text/html");
      const route = new SyncGetBlobRoute({
        blobStore,
        handleResolutionReader: resolver,
        publicUrl: async () => "https://media.example.com/x",
      });
      for (const meta of [svg, html]) {
        const result = await route.handle("did:plc:alice", meta.cid);
        expect(result.status ?? 200).toBe(200);
        expect(result.headers["Content-Disposition"]).toBe(`attachment; filename="${meta.cid}"`);
      }
    });

    it("streams when there is no public copy, it is not https, the lookup fails, or redirects are off", async () => {
      const blobStore = new DefaultAtBlobStore();
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const meta = await blobStore.putBlob("did:plc:alice", bytes, "image/png");
      const answers: Array<() => Promise<string | null>> = [
        async () => null,
        async () => "http://media.example.com/plain",
        async () => {
          throw new Error("media pipeline down");
        },
      ];
      for (const answer of answers) {
        const route = new SyncGetBlobRoute({ blobStore, handleResolutionReader: resolver, publicUrl: answer });
        const result = await route.handle("did:plc:alice", meta.cid);
        expect(result.status ?? 200).toBe(200);
        expect(result.body).toEqual(bytes);
      }
      const off = new SyncGetBlobRoute({
        blobStore,
        handleResolutionReader: resolver,
        publicUrl: async () => "https://media.example.com/x",
        redirectToPublicCopy: false,
      });
      expect((await off.handle("did:plc:alice", meta.cid)).body).toEqual(bytes);
    });

    it("answers a HEAD from the metadata, without reading or redirecting", async () => {
      const blobStore = new DefaultAtBlobStore();
      const meta = await blobStore.putBlob("did:plc:alice", new Uint8Array([1, 2, 3, 4, 5, 6]), "video/mp4");
      blobStore.getBlob = async () => {
        throw new Error("a HEAD must not read the blob");
      };
      const route = new SyncGetBlobRoute({
        blobStore,
        handleResolutionReader: resolver,
        publicUrl: async () => "https://media.example.com/x",
      });
      const result = await route.handle("did:plc:alice", meta.cid, { head: true });
      expect(result.status ?? 200).toBe(200);
      expect(result.body.byteLength).toBe(0);
      expect(result.headers["Content-Length"]).toBe("6");
      expect(result.headers["Content-Type"]).toBe("video/mp4");
    });

    it("redirects raster images and video only", () => {
      for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif", "video/mp4", "video/webm", "IMAGE/JPEG"]) {
        expect(isRedirectableBlobType(type)).toBe(true);
      }
      for (const type of ["image/svg+xml", "text/html", "application/pdf", "application/octet-stream", "", null, undefined]) {
        expect(isRedirectableBlobType(type)).toBe(false);
      }
    });
  });
});
