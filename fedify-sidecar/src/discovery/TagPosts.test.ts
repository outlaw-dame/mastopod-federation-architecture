import * as dagCbor from "@ipld/dag-cbor";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FediverseTrends, type FediversePost } from "./FediverseTrends.js";
import { RelayTagPosts } from "./RelayTagPosts.js";
import { TagPosts, type TagPostsRedis, tagToOpen } from "./TagPosts.js";

const NOW = Date.UTC(2026, 11, 23, 12);
const did = (n: number) => `did:plc:${"a".repeat(22)}${"bcdefghijk"[Math.floor(n / 10)]}${"bcdefghijk"[n % 10]}`;
const at = (n: number) => `at://${did(n)}/app.bsky.feed.post/3k${n}`;
const ap = (n: number, host = "a.example") => ({ uri: `https://${host}/users/u${n}/statuses/1`, actorUri: `https://${host}/users/u${n}` }) as FediversePost;

function memoryRedis() {
  const store = new Map<string, string>();
  const kept = new Map<string, number>();
  const redis: TagPostsRedis = {
    exists: async (key) => Number(store.has(key)),
    get: async (key) => store.get(key) ?? null,
    set: async (key, value, _ex, seconds, nx) => (nx && store.has(key) ? null : (store.set(key, value), kept.set(key, seconds), "OK")),
    incr: async (key) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
  };
  return { redis, store, kept };
}

function setup(options: { at?: string[]; ap?: FediversePost[]; refused?: string[]; bring?: (uri: string) => boolean } = {}) {
  const { redis, store, kept } = memoryRedis();
  const bring = vi.fn(async ({ uri }: { uri: string }) => options.bring?.(uri) ?? true);
  const check = async (id: string) => (options.refused?.includes(id) ? { ok: false, reason: "opt_out_tag" } : { ok: true }) as any;
  const newest = vi.fn(async () => options.at ?? []);
  const tags = new TagPosts({
    redis, bring, relayPosts: { newest }, fediverse: { tagged: async () => options.ap ?? [] }, consent: { checkActor: check, checkDid: check },
    screen: { isDomainBlocked: async (host: string) => host === "blocked.example" } as any, now: () => NOW,
  });
  return { tags, bring, newest, store, kept, brought: () => bring.mock.calls.map(([post]) => post.uri).sort() };
}

describe("posts for a hashtag that is opened", () => {
  it("takes some from each network, one an author, without those who opted out or are blocked", async () => {
    const { tags, brought, newest } = setup({
      at: [at(1), at(2), `${at(2)}b`, at(3)], ap: [ap(1), ap(2), ap(3, "blocked.example")], refused: [did(1), ap(2).actorUri],
    });
    expect(await tags.open("eclipse")).toBe(3);
    expect(brought()).toEqual([at(2), at(3), ap(1).uri].sort());
    // Asked again soon, nothing is looked up.
    expect(await tags.open("eclipse")).toBe(0);
    expect(newest).toHaveBeenCalledTimes(1);
  });

  it("takes what the others found while a slow source has not answered, and doesn't wait for that one", async () => {
    const { redis } = memoryRedis();
    const bring = vi.fn(async (_post: { uri: string }) => true);
    const check = async () => ({ ok: true }) as any;
    const tags = new TagPosts({
      redis, bring, budgetMs: 40, relayPosts: { newest: async () => [at(1)] }, consent: { checkActor: check, checkDid: check },
      videos: { tagged: () => new Promise(() => undefined) },
    });
    expect(await tags.open("eclipse")).toBe(1);
    expect(bring.mock.calls.map(([post]) => post.uri)).toEqual([at(1)]);
  });

  it("stops at ten a network, trying others for those that can't be read, and at the hour's limit", async () => {
    const many = Array.from({ length: 15 }, (_, i) => at(i));
    const first = setup({ at: many, bring: (uri) => uri !== at(0) });
    expect(await first.tags.open("eclipse")).toBe(10);
    const full = setup({ at: many });
    full.store.set(`discovery:tag-posts:hour:v1:${NOW / 3_600_000}`, "798");
    expect(await full.tags.open("eclipse")).toBe(2);
    expect(full.bring).toHaveBeenCalledTimes(2);
  });

  it("looks a listed tag up again only until it has posts, and still when someone opens it", async () => {
    const some = setup({ at: [at(1)] });
    await some.tags.warm(["eclipse", "eclipse", "tides"]);
    expect(some.newest).toHaveBeenCalledTimes(2);
    for (const key of some.store.keys()) if (key.includes(":asked:")) some.store.delete(key);
    await some.tags.warm(["eclipse"]);
    expect(some.newest).toHaveBeenCalledTimes(2);
    await some.tags.open("eclipse");
    expect(some.newest).toHaveBeenCalledTimes(3);
    const none = setup();
    await none.tags.warm(["eclipse"]);
    for (const key of none.store.keys()) none.store.delete(key);
    await none.tags.warm(["eclipse"]);
    expect(none.newest).toHaveBeenCalledTimes(2);
  });

  it("leaves room in the hour for tags someone opens, and looks a tag with few posts up again sooner", async () => {
    const hour = `discovery:tag-posts:hour:v1:${NOW / 3_600_000}`;
    const busy = setup({ at: Array.from({ length: 15 }, (_, i) => at(i)) });
    busy.store.set(hour, "697");
    await busy.tags.warm(["eclipse", "tides"]);
    expect(busy.bring).toHaveBeenCalledTimes(3);
    expect(await busy.tags.open("moons")).toBe(10);
    const enough = setup({ at: Array.from({ length: 15 }, (_, i) => at(i)) });
    await enough.tags.warm(["eclipse"]);
    const few = setup({ at: [at(1)] });
    await few.tags.warm(["eclipse"]);
    const key = "discovery:tag-posts:warm:v1:eclipse";
    expect([enough.kept.get(key), few.kept.get(key)]).toEqual([7200, 1800]);
  });

  it("knows a hashtag from other text", () => {
    expect([tagToOpen("#Eclipse"), tagToOpen("日食"), tagToOpen("two words"), tagToOpen(""), tagToOpen(5)]).toEqual(["eclipse", "日食", null, null, null]);
  });
});

it("asks servers that list the tag first, and one that refuses not again for an hour", async () => {
  let now = NOW;
  const status = (host: string) => ({ uri: `https://${host}/users/ada/statuses/1`, visibility: "public", sensitive: false, created_at: new Date(NOW).toISOString(), url: `https://${host}/@ada/1`, favourites_count: 0, reblogs_count: 0, content: "#eclipse", account: { uri: `https://${host}/users/ada`, url: `https://${host}/@ada`, acct: "ada" } });
  const getJson = vi.fn(async (url: string) => {
    const { host, pathname } = new URL(url);
    if (pathname.includes("/trends/")) return host === "c.example" ? [{ name: "Eclipse", history: [{ day: String(NOW / 1000), accounts: "9" }] }] : [];
    if (host === "c.example") throw new Error("HTTP 401");
    return [status(host)];
  });
  const trends = new FediverseTrends({ servers: ["a.example", "blocked.example", "b.example", "c.example", "d.example"], getJson, isDomainBlocked: async (host) => host === "blocked.example", now: () => now });
  await trends.tags();
  const asked = async () => { getJson.mockClear(); const posts = await trends.tagged("eclipse", 15); return [getJson.mock.calls.map(([url]) => new URL(url).host), posts.length]; };
  expect(await asked()).toEqual([["c.example", "a.example", "b.example"], 2]);
  expect(await asked()).toEqual([["a.example", "b.example", "d.example"], 3]);
  now += 61 * 60_000;
  expect((await asked())[0]).toContain("c.example");
});

const url = process.env["REDIS_URL"];
describe.skipIf(!url)("where the relays' newest posts are, with Valkey", () => {
  let redis: Redis;
  beforeAll(() => { redis = new Redis(url!); });
  afterAll(() => redis.quit());
  beforeEach(async () => { const keys = await redis.keys("discovery:relay-tag-posts:v1:*"); if (keys.length) await redis.del(...keys); });

  it("keeps the newest dozen, one an author, once five people used the tag", async () => {
    let now = NOW;
    const posts = new RelayTagPosts(redis, { now: () => now });
    const use = (tag: string, n: number, rkey = `3k${n}`, extra: Record<string, unknown> = {}, more: unknown[] = []) => {
      now += 1000;
      posts.observe(did(n), dagCbor.encode({ $type: "app.bsky.feed.post", text: "", tags: [tag], ...extra }), [{ action: "create", path: `app.bsky.feed.post/${rkey}` }, ...more]);
    };
    for (let n = 0; n < 4; n++) { use("Eclipse", n); use("quiet", n); }
    use("quiet", 1, "3kagain");
    use("quiet", 5, "3kbridged", { bridgyOriginalUrl: "https://a.example/1" });
    use("quiet", 6, "3ktwo", {}, [{ action: "create", path: "app.bsky.feed.post/3kother" }]);
    await posts.flush();
    expect(await posts.newest("eclipse", 15)).toEqual([]);
    for (let n = 4; n < 20; n++) use("eclipse", n);
    await posts.flush();
    expect(await posts.newest("quiet", 15)).toEqual([]);
    expect(await posts.newest("eclipse", 15)).toEqual(Array.from({ length: 12 }, (_, i) => at(19 - i)));
    expect(await redis.ttl("discovery:relay-tag-posts:v1:eclipse")).toBeGreaterThan(3600);
  });
});
