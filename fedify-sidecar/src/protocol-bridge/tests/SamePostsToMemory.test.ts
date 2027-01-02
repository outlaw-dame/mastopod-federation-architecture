import { describe, expect, it, vi } from "vitest";
import { RedisAtAliasStore, type AtAliasRecord } from "../../at-adapter/repo/AtAliasStore.js";
import { RedisPostLinkStore } from "../runtime/PostLinkStore.js";
import { SamePostsToMemory, samePostsEndpoint } from "../runtime/SamePostsToMemory.js";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const NOTE = "https://pod.example/alice/data/1";
const POST = `at://${DID}/app.bsky.feed.post/3kpod`;

function fakeRedis() {
  const strings = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const set = (key: string) => sets.get(key) ?? sets.set(key, new Set()).get(key)!;
  return {
    get: async (key: string) => strings.get(key) ?? null,
    set: async (key: string, value: string) => { strings.set(key, value); return "OK"; },
    mget: async (...keys: string[]) => keys.flat().map((key) => strings.get(key) ?? null),
    scan: async () => ["0", [...strings.keys()].filter((key) => key.startsWith("at:alias:canonical:"))],
    sadd: async (key: string, ...members: string[]) => members.forEach((member) => set(key).add(member)),
    srem: async (key: string, ...members: string[]) => members.forEach((member) => set(key).delete(member)),
    srandmember: async (key: string, count: number) => [...set(key)].slice(0, count),
  };
}

const alias = (more: Partial<AtAliasRecord> = {}): AtAliasRecord => ({
  canonicalRefId: NOTE, canonicalType: "post", did: DID, collection: "app.bsky.feed.post", rkey: "3kpod", atUri: POST,
  createdAt: "2026-12-25T10:00:00Z", updatedAt: "2026-12-25T10:00:00Z", ...more,
});

function build(redis = fakeRedis(), statuses: number[] = []) {
  const sent: Array<{ url: string; secret: string; pairs: unknown[] }> = [];
  const warn = vi.fn();
  const samePosts = new SamePostsToMemory({
    redis,
    url: "http://memory.railway.internal/at/webhook/same-posts",
    secret: "s",
    logger: { info: vi.fn(), warn },
    // Only flush() sends in these tests.
    delayMs: 3_600_000,
    retryMs: 3_600_000,
    fetch: (async (url: string, init: RequestInit) => {
      const status = statuses.shift() ?? 200;
      if (status === 200) sent.push({ url, secret: (init.headers as Record<string, string>)["X-Bridge-Secret"]!, pairs: JSON.parse(init.body as string).pairs });
      return new Response("{}", { status });
    }) as unknown as typeof fetch,
  });
  return { redis, samePosts, sent, warn, aliases: new RedisAtAliasStore(redis, samePosts.alias), links: new RedisPostLinkStore(redis, samePosts.link) };
}

describe("which posts are one post on both networks", () => {
  it("tells Memory about a post from either side, with the one written first named first", async () => {
    const { aliases, links, samePosts, sent } = build();
    await aliases.put(alias());
    await aliases.put(alias({ canonicalRefId: `${NOTE}-article::teaser`, rkey: "3kteaser", atUri: `${POST}-teaser` }));
    // Written in an ATProto app: the alias has no ActivityPub id, the link does.
    await aliases.put(alias({ canonicalRefId: "0b5c-uuid", rkey: "3kapp", atUri: `${POST}-app` }));
    await links.save({ atUri: `${POST}-app`, activityPubObjectId: `${NOTE}-app`, canonicalRefId: "0b5c-uuid" });
    // Not posts, or gone.
    await aliases.put(alias({ canonicalRefId: `${NOTE}-like`, collection: "app.bsky.feed.like", rkey: "3klike" }));
    await aliases.put(alias({ canonicalRefId: `${NOTE}-gone`, rkey: "3kgone", deletedAt: "2026-12-25T10:00:00Z" }));
    await samePosts.flush();
    expect(sent).toEqual([{
      url: "http://memory.railway.internal/at/webhook/same-posts",
      secret: "s",
      pairs: [
        { first: NOTE, second: POST },
        { first: `${NOTE}-article`, second: `${POST}-teaser` },
        { first: `${POST}-app`, second: `${NOTE}-app` },
      ],
    }]);
    await samePosts.flush();
    expect(sent).toHaveLength(1);
    await samePosts.stop();
  });

  it("keeps pairs while Memory can't take them, and drops only what it refuses for good", async () => {
    const { aliases, samePosts, sent, warn } = build(undefined, [503, 404, 200, 422]);
    await aliases.put(alias());
    await samePosts.flush();
    await samePosts.flush();
    expect(sent).toEqual([]);
    // Said once, not at every try.
    expect(warn).toHaveBeenCalledTimes(1);
    await samePosts.flush();
    expect(sent).toHaveLength(1);
    await aliases.put(alias({ rkey: "3kbad", atUri: `${POST}-bad` }));
    await samePosts.flush();
    await samePosts.flush();
    expect(sent).toHaveLength(1);
    await samePosts.stop();
  });

  it("a post is kept as usual when a pair can't be noted", async () => {
    const redis = fakeRedis();
    redis.sadd = async () => { throw new Error("down"); };
    const { aliases, samePosts } = build(redis);
    await aliases.put(alias());
    expect(await aliases.getByCanonicalRefId(NOTE)).toMatchObject({ atUri: POST });
    await samePosts.stop();
  });

  it("tells Memory about earlier posts once", async () => {
    const redis = fakeRedis();
    const aliases = new RedisAtAliasStore(redis);
    const links = new RedisPostLinkStore(redis);
    await aliases.put(alias());
    await aliases.put(alias({ canonicalRefId: "0b5c-uuid", rkey: "3kapp", atUri: `${POST}-app` }));
    await links.save({ atUri: `${POST}-app`, activityPubObjectId: `${NOTE}-app`, canonicalRefId: "0b5c-uuid" });
    const listActive = vi.spyOn(aliases, "listActive");
    const { samePosts, sent } = build(redis);
    await samePosts.start(aliases, links);
    await samePosts.flush();
    expect(sent.flatMap((request) => request.pairs)).toEqual(expect.arrayContaining([
      { first: NOTE, second: POST }, { first: `${POST}-app`, second: `${NOTE}-app` },
    ]));
    await samePosts.start(aliases, links);
    expect(listActive).toHaveBeenCalledTimes(1);
    await samePosts.stop();
  });

  it("goes to the server that gets the posts, and can be turned off", () => {
    const on = { enabled: true as const, url: "https://memory.example/at/webhook/ingress", secret: "s" };
    expect(samePostsEndpoint(on, {})).toEqual({ url: "https://memory.example/at/webhook/same-posts", secret: "s" });
    expect(samePostsEndpoint(on, { MEMORY_SAME_POSTS: "false" })).toBeNull();
    expect(samePostsEndpoint({ ...on, url: "https://memory.example/elsewhere" }, {})).toBeNull();
    expect(samePostsEndpoint({ enabled: false, reason: null }, {})).toBeNull();
  });
});
