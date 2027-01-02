import { describe, expect, it } from "vitest";
import { RedisAtSubjectIndex, subjectOwnerDid } from "../runtime/AtSubjectIndex.js";

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    async set(key: string, value: string) { store.set(key, value); return "OK" as const; },
    async get(key: string) { return store.get(key) ?? null; },
    async del(key: string) { return store.delete(key) ? 1 : 0; },
  };
}

describe("RedisAtSubjectIndex local filter", () => {
  const local = "did:plc:local";
  const isLocalDid = async (did: string) => did === local;

  it("names the owner of a follow and of a liked record", () => {
    expect(subjectOwnerDid({ subjectDid: local })).toBe(local);
    expect(subjectOwnerDid({ subjectUri: `at://${local}/app.bsky.feed.post/3abc` })).toBe(local);
    expect(subjectOwnerDid({})).toBeNull();
  });

  it("keeps only likes, reposts and follows of our accounts", async () => {
    const redis = fakeRedis();
    const index = new RedisAtSubjectIndex(redis as any, { isLocalDid });
    await index.remember("at://did:plc:a/app.bsky.graph.follow/1", "app.bsky.graph.follow", { subjectDid: local });
    await index.remember("at://did:plc:a/app.bsky.graph.follow/2", "app.bsky.graph.follow", { subjectDid: "did:plc:other" });
    await index.remember("at://did:plc:a/app.bsky.feed.like/3", "app.bsky.feed.like", {
      subjectUri: `at://${local}/app.bsky.feed.post/3abc`,
    });
    await index.remember("at://did:plc:a/app.bsky.feed.like/4", "app.bsky.feed.like", {
      subjectUri: "at://did:plc:other/app.bsky.feed.post/3abc",
    });
    expect([...redis.store.keys()].sort()).toEqual([
      "protocol-bridge:at-subject:at://did:plc:a/app.bsky.feed.like/3",
      "protocol-bridge:at-subject:at://did:plc:a/app.bsky.graph.follow/1",
    ]);
    expect(await index.recall("at://did:plc:a/app.bsky.graph.follow/1")).toEqual({ subjectDid: local });
    expect(await index.recall("at://did:plc:a/app.bsky.graph.follow/2")).toBeNull();
  });

  it("keeps everything when no filter is given", async () => {
    const redis = fakeRedis();
    const index = new RedisAtSubjectIndex(redis as any);
    await index.remember("at://did:plc:a/app.bsky.graph.follow/2", "app.bsky.graph.follow", { subjectDid: "did:plc:other" });
    expect(redis.store.size).toBe(1);
  });
});
