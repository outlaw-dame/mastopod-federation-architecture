import { describe, expect, it } from "vitest";
import { RedisBridgePostMediaStore } from "../post/BridgePostMedia.js";
import { RedisBridgeProfileMediaStore } from "../profile/BridgeProfileMedia.js";

class FakeRedis {
  readonly values = new Map<string, string>();
  readonly expiries = new Map<string, number>();

  async set(key: string, value: string, mode?: "EX", ttlSeconds?: number): Promise<"OK"> {
    this.values.set(key, value);
    if (mode === "EX" && typeof ttlSeconds === "number") this.expiries.set(key, ttlSeconds);
    else this.expiries.delete(key);
    return "OK";
  }

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async del(key: string): Promise<number> {
    this.expiries.delete(key);
    return this.values.delete(key) ? 1 : 0;
  }
}

const DID = "did:plc:alice123456789abcdefghij";
const blob = { $type: "blob" as const, ref: { $link: "bafkreiabc" }, mimeType: "image/webp", size: 10 };

describe("bridge media descriptors", () => {
  it("post media descriptors do not expire unless an expiry is configured", async () => {
    const redis = new FakeRedis();
    const store = new RedisBridgePostMediaStore(redis);
    await store.put({ mediaId: "m1", canonicalPostId: "post-1", kind: "image", blob, ownerDid: DID, createdAt: "2026-12-03T00:00:00Z" });
    expect(redis.expiries.size).toBe(0);
    expect(await store.listByCanonicalPostId("post-1")).toHaveLength(1);

    const expiring = new RedisBridgePostMediaStore(new FakeRedis(), { ttlSeconds: 3_600 });
    const expiringRedis = (expiring as unknown as { redis: FakeRedis }).redis;
    await expiring.put({ mediaId: "m1", canonicalPostId: "post-1", kind: "image", blob, ownerDid: DID, createdAt: "2026-12-03T00:00:00Z" });
    expect([...expiringRedis.expiries.values()]).toEqual([3_600, 3_600]);
  });

  it("a new avatar replaces the previous avatar descriptor but leaves the banner", async () => {
    const redis = new FakeRedis();
    const store = new RedisBridgeProfileMediaStore(redis);
    const base = { ownerDid: DID, mimeType: "image/jpeg", createdAt: "2026-12-03T00:00:00Z" };
    await store.put({ ...base, mediaId: "avatar-1", role: "avatar", sourceUrl: "https://pod.example/a1" });
    await store.put({ ...base, mediaId: "banner-1", role: "banner", sourceUrl: "https://pod.example/b1" });
    await store.put({ ...base, mediaId: "avatar-2", role: "avatar", sourceUrl: "https://pod.example/a2" });

    expect(await store.get("avatar-1")).toBeNull();
    expect(await store.get("avatar-2")).toMatchObject({ role: "avatar" });
    expect(await store.get("banner-1")).toMatchObject({ role: "banner" });
    expect(redis.expiries.size).toBe(0);

    await store.delete("avatar-2");
    expect([...redis.values.keys()].filter((key) => key.includes("avatar"))).toEqual([]);
  });
});

describe("ATProto media URLs for ActivityPub", () => {
  it("accounts hosted here use the CDN copy; external accounts and unserved blobs use getBlob", async () => {
    const { createProtocolBridgeContexts } = await import("../runtime/createProtocolBridgeContexts.js");
    const bindings: Record<string, { atprotoSource: string; atprotoPdsEndpoint: string | null }> = {
      [DID]: { atprotoSource: "local", atprotoPdsEndpoint: null },
      "did:plc:remote123456789abcdefghij": { atprotoSource: "external", atprotoPdsEndpoint: "https://pds.example" },
    };
    const identityRepo = { getByAtprotoDid: async (did: string) => bindings[did] ?? null } as never;
    const served = new Set(["bafkreiserved"]);
    const { translationContext } = createProtocolBridgeContexts(identityRepo, {} as never, {
      localPdsOrigin: "https://pod.example",
      localBlobPublicUrl: async (_did, cid) => (served.has(cid) ? `https://media.example/${cid}.jpg` : null),
    });
    expect(await translationContext.resolveBlobUrl!(DID, "bafkreiserved")).toBe("https://media.example/bafkreiserved.jpg");
    expect(await translationContext.resolveBlobUrl!(DID, "bafkreiother")).toBe(
      "https://pod.example/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aalice123456789abcdefghij&cid=bafkreiother",
    );
    expect(await translationContext.resolveBlobUrl!("did:plc:remote123456789abcdefghij", "bafkreiserved")).toMatch(/^https:\/\/pds\.example\/xrpc\/com\.atproto\.sync\.getBlob/);
  });
});
