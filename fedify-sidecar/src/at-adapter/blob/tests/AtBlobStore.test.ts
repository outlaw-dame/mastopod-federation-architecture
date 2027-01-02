/**
 * Real ATProto blob CIDs and the hash-keyed blob store.
 *
 * Blob CIDs are checked against @atproto/lex-data and @atproto/lex-json, the
 * libraries the reference PDS uses to compute and validate blob refs, and
 * against the CID layout in the blob spec (https://atproto.com/specs/blob).
 */
import { Readable } from "node:stream";
import { withSpooledBlob } from "../SpooledBlob.js";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cidForRawBytes, isBlobRef } from "@atproto/lex-data";
import { jsonToLex } from "@atproto/lex-json";
import {
  BlobIntegrityError,
  DefaultAtBlobStore,
  MediaPipelineAtBlobStore,
  RedisAtBlobStore,
  createAtBlobStoreFromEnv,
} from "../AtBlobStore.js";
import { rawBlobCidFromBytes, rawBlobCidFromSha256Hex, sha256Hex, sha256HexFromRawBlobCid } from "../BlobCid.js";
import { DefaultBlobReferenceMapper } from "../BlobReferenceMapper.js";

const IMAGE = new Uint8Array(Buffer.from("not really a jpeg, but bytes are bytes"));

class MapRedis {
  readonly data = new Map<string, string>();
  async set(key: string, value: string) {
    this.data.set(key, value);
    return "OK";
  }
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
}

describe("blob CIDs", () => {
  it("match the reference implementation for the same bytes", async () => {
    for (const bytes of [IMAGE, new Uint8Array(0), new Uint8Array(70_000).fill(7)]) {
      expect(rawBlobCidFromBytes(bytes)).toBe((await cidForRawBytes(bytes)).toString());
    }
  });

  it("are CIDv1, raw, sha2-256 of the bytes, base32 with the b prefix (blob spec layout)", () => {
    const digestHex = sha256Hex(IMAGE);
    const cid = rawBlobCidFromSha256Hex(digestHex);
    expect(cid.startsWith("bafkrei")).toBe(true);
    // Decode base32 by hand: 0x01 (v1) 0x55 (raw) 0x12 (sha2-256) 0x20 (32 bytes) + digest.
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    let bits = "";
    for (const char of cid.slice(1)) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
    const bytes: number[] = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    expect(bytes.slice(0, 4)).toEqual([0x01, 0x55, 0x12, 0x20]);
    expect(Buffer.from(bytes.slice(4, 36)).toString("hex")).toBe(digestHex);
  });

  it("round-trip to the SHA-256 key the media pipeline uses", () => {
    const digestHex = sha256Hex(IMAGE);
    expect(sha256HexFromRawBlobCid(rawBlobCidFromSha256Hex(digestHex))).toBe(digestHex);
    // The example CID printed in the blob spec is a valid blob CID.
    expect(sha256HexFromRawBlobCid("bafkreibjfgx2gprinfvicegelk5kosd6y2frmqpqzwqkg7usac74l3t2v4")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reject anything that is not a canonical CIDv1/raw/sha2-256 string", () => {
    const valid = rawBlobCidFromBytes(IMAGE);
    expect(sha256HexFromRawBlobCid(valid.toUpperCase())).toBeNull();
    expect(sha256HexFromRawBlobCid("bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy")).toBeNull(); // dag-cbor
    expect(sha256HexFromRawBlobCid("QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG")).toBeNull(); // CIDv0
    expect(sha256HexFromRawBlobCid("bafkreimockblobcid1764790000")).toBeNull(); // the old placeholder
    expect(sha256HexFromRawBlobCid(`bafkrei${sha256Hex(IMAGE).slice(0, 48)}`)).toBeNull(); // the old Redis form
    expect(() => rawBlobCidFromSha256Hex("xyz")).toThrow();
  });

  it("produce blob refs the reference lexicon library accepts", async () => {
    const store = new DefaultAtBlobStore();
    const meta = await store.putBlob("did:plc:alice", IMAGE, "image/jpeg");
    const ref = new DefaultBlobReferenceMapper().toAtBlobRef(meta);
    expect(isBlobRef(jsonToLex(ref as never))).toBe(true);
    expect(meta.cid).toBe(rawBlobCidFromBytes(IMAGE));
  });
});

describe("RedisAtBlobStore", () => {
  it("names blobs by their real CID and checks bytes on read", async () => {
    const redis = new MapRedis();
    const store = new RedisAtBlobStore(redis);
    const meta = await store.putBlob("did:plc:alice", IMAGE, "image/png");
    expect(meta.cid).toBe(rawBlobCidFromBytes(IMAGE));
    expect(await store.getBlob("did:plc:alice", meta.cid)).toEqual(IMAGE);

    const key = [...redis.data.keys()][0]!;
    const record = JSON.parse(redis.data.get(key)!);
    record.bytesBase64 = Buffer.from("tampered").toString("base64");
    redis.data.set(key, JSON.stringify(record));
    await expect(store.getBlob("did:plc:alice", meta.cid)).rejects.toBeInstanceOf(BlobIntegrityError);
  });
});

describe("MediaPipelineAtBlobStore", () => {
  const TOKEN = "pipeline-token";
  const objects = new Map<string, { bytes: Buffer; mime: string }>();
  const requests: Array<{ method: string; url: string; auth?: string; state?: string; length?: string }> = [];
  let failNext = 0;
  let tamper = false;
  let server: Server;
  let baseUrl = "";

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      requests.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, state: req.headers["x-blob-state"] as string | undefined, length: req.headers["content-length"] });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.statusCode = 401;
        res.end();
        return;
      }
      if (failNext > 0) {
        failNext -= 1;
        res.statusCode = 503;
        res.end();
        return;
      }
      const url = new URL(req.url!, "http://x");
      // Like a media pipeline from before the publish route: /meta answers,
      // /publish is an unknown path (404).
      const [, , , pathDigest, action] = url.pathname.split("/");
      if (action === "meta") {
        const known = objects.get(pathDigest!);
        res.statusCode = known ? 200 : 404;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(known ? { url: `https://media.example/${pathDigest}.webp` } : { error: "not-found" }));
        return;
      }
      if (action) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not-found" }));
        return;
      }
      const digest = url.pathname.split("/").pop()!;
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const bytes = Buffer.concat(chunks);
        objects.set(digest, { bytes, mime: String(req.headers["content-type"]) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ sha256: sha256Hex(bytes), size: bytes.length }));
        return;
      }
      const stored = objects.get(digest);
      if (!stored) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.end(tamper ? Buffer.from("tampered") : stored.bytes);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    objects.clear();
    requests.length = 0;
    failNext = 0;
    tamper = false;
  });

  const makeStore = (redis = new MapRedis()) =>
    new MediaPipelineAtBlobStore({ baseUrl, bearerToken: TOKEN, index: redis, retries: 2 });

  it("stores bytes once by SHA-256 and serves them under the real CID", async () => {
    const redis = new MapRedis();
    const store = makeStore(redis);
    const meta = await store.putBlob("did:plc:alice", IMAGE, "image/webp");
    expect(meta.cid).toBe(rawBlobCidFromBytes(IMAGE));
    expect(objects.has(sha256Hex(IMAGE))).toBe(true);
    expect(await store.getBlob("did:plc:alice", meta.cid)).toEqual(IMAGE);
    expect(await store.getBlobMetadata("did:plc:alice", meta.cid)).toMatchObject({ mimeType: "image/webp", size: IMAGE.length });

    await store.putBlob("did:plc:bob", IMAGE, "image/webp");
    expect(objects.size).toBe(1);
  });

  it("marks an upload temporary so the pipeline keeps it out of public delivery", async () => {
    const store = makeStore();
    await store.putBlob("did:plc:alice", IMAGE, "image/webp", { temporary: true });
    expect(requests.find((request) => request.method === "PUT")?.state).toBe("temporary");
    requests.length = 0;
    await store.putBlob("did:plc:alice", IMAGE, "image/webp");
    expect(requests.find((request) => request.method === "PUT")?.state).toBeUndefined();
  });

  it("works with a media pipeline that predates publish: public bytes count as published, missing ones still fail", async () => {
    const store = makeStore();
    await store.putBlob("did:plc:alice", IMAGE, "image/webp", { temporary: true });
    await expect(store.publish(sha256Hex(IMAGE), "image/webp")).resolves.toBeUndefined();
    await expect(store.publish("0".repeat(64), "image/webp")).rejects.toThrow(/publish failed/);
  });

  it("only serves a blob to the accounts that referenced it", async () => {
    const store = makeStore();
    const meta = await store.putBlob("did:plc:alice", IMAGE, "image/webp");
    const before = requests.length;
    expect(await store.getBlob("did:plc:mallory", meta.cid)).toBeNull();
    expect(await store.getBlobMetadata("did:plc:mallory", meta.cid)).toBeNull();
    expect(requests.length).toBe(before);
  });

  it("refuses bytes that do not match the CID", async () => {
    const store = makeStore();
    const meta = await store.putBlob("did:plc:alice", IMAGE, "image/webp");
    tamper = true;
    await expect(store.getBlob("did:plc:alice", meta.cid)).rejects.toBeInstanceOf(BlobIntegrityError);
  });

  it("retries transient failures", async () => {
    const store = makeStore();
    failNext = 2;
    const meta = await store.putBlob("did:plc:alice", IMAGE, "image/webp");
    expect(meta.cid).toBe(rawBlobCidFromBytes(IMAGE));
  });

  it("sends an upload on disk as a stream of known length, again from the start when a try fails", async () => {
    const store = makeStore();
    failNext = 1;
    const upload = Buffer.alloc(3 * 1024 * 1024, 7);
    const meta = await withSpooledBlob(Readable.from([upload.subarray(0, 1_000_000), upload.subarray(1_000_000)]), upload.length, (blob) =>
      store.putBlob("did:plc:alice", blob, "video/mp4"));
    expect(meta).toMatchObject({ cid: rawBlobCidFromBytes(upload), size: upload.length });
    expect(objects.get(sha256Hex(upload))?.bytes.equals(upload)).toBe(true);
    const puts = requests.filter((request) => request.method === "PUT");
    expect(puts.map((request) => request.length)).toEqual([String(upload.length), String(upload.length)]);
  });

  it("refuses a video that the pipeline finds over the size or frame rate limit, with its reason", async () => {
    const pipeline = createServer((req, res) => {
      req.resume().on("end", () => {
        res.statusCode = req.method === "PUT" ? 422 : 404;
        res.end(JSON.stringify({ error: "video-over-limits", message: "240 fps is over 120" }));
      });
    });
    await new Promise<void>((resolve) => pipeline.listen(0, "127.0.0.1", resolve));
    const { port } = pipeline.address() as { port: number };
    const store = new MediaPipelineAtBlobStore({ baseUrl: `http://127.0.0.1:${port}`, bearerToken: TOKEN, index: new MapRedis(), retries: 0 });
    try {
      const refusal = { code: "TooLarge", message: "240 fps is over 120" };
      await expect(store.putBlob("did:plc:alice", IMAGE, "video/mp4")).rejects.toMatchObject(refusal);
      await expect(withSpooledBlob(Readable.from([Buffer.from(IMAGE)]), 1000, (blob) => store.putBlob("did:plc:alice", blob, "video/mp4"))).rejects.toMatchObject(refusal);
    } finally {
      await new Promise((resolve) => pipeline.close(resolve));
    }
  });

  it("takes a refusal that comes before the whole file was sent", async () => {
    const pipeline = createServer((req, res) => {
      res.writeHead(req.method === "PUT" ? 410 : 404, { connection: "close" }).end("{}");
      setTimeout(() => req.destroy(), 20);
    });
    await new Promise<void>((resolve) => pipeline.listen(0, "127.0.0.1", resolve));
    const { port } = pipeline.address() as { port: number };
    const store = new MediaPipelineAtBlobStore({ baseUrl: `http://127.0.0.1:${port}`, bearerToken: TOKEN, index: new MapRedis(), retries: 0 });
    const upload = Buffer.alloc(30 * 1024 * 1024, 3);
    try {
      await expect(withSpooledBlob(Readable.from([upload]), upload.length, (blob) => store.putBlob("did:plc:alice", blob, "video/mp4")))
        .rejects.toMatchObject({ code: "TakenDown" });
    } finally {
      pipeline.closeAllConnections();
      await new Promise((resolve) => pipeline.close(resolve));
    }
  });

  it("survives a new store instance (no in-process state)", async () => {
    const redis = new MapRedis();
    const meta = await makeStore(redis).putBlob("did:plc:alice", IMAGE, "image/webp");
    expect(await makeStore(redis).getBlob("did:plc:alice", meta.cid)).toEqual(IMAGE);
  });
});

describe("createAtBlobStoreFromEnv", () => {
  const redis = new MapRedis();
  it("prefers the media pipeline when configured, Redis otherwise, memory only on request", () => {
    expect(createAtBlobStoreFromEnv({ MEDIA_PIPELINE_BLOB_BASE_URL: "http://m:8090", MEDIA_PIPELINE_BLOB_TOKEN: "t" }, redis).kind).toBe("media-pipeline");
    expect(createAtBlobStoreFromEnv({}, redis).kind).toBe("redis");
    const memory = createAtBlobStoreFromEnv({ AT_BLOB_STORE: "memory" }, redis);
    expect(memory.kind).toBe("memory");
    expect(memory.warning).toMatch(/lost on restart/);
  });
});
