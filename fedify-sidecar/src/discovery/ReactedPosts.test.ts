import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountConsentChecker } from "./AccountConsent.js";
import { readOriginCounts } from "./OriginCounts.js";
import { ReactedPosts, reactedPost } from "./ReactedPosts.js";

const POST = "https://pod.example/ana/data/1";
const BO = "https://pod.example/bo";

describe("the post a reaction is about", () => {
  it("is found in likes, emoji reactions and boosts, by address or inline", () => {
    for (const type of ["Like", "EmojiReact", "Announce", ["Like"]]) {
      expect(reactedPost({ type, object: POST }, BO)).toBe(POST);
      expect(reactedPost({ type, object: { id: POST, type: "Note" } }, BO)).toBe(POST);
    }
  });

  it("is none for other activities, one's own post, a bridged copy or an address that isn't one", () => {
    for (const activity of [{ type: "Create", object: { id: POST } }, { type: "Undo", object: { type: "Like", object: POST } }, { type: "Like" }, { type: "Like", object: "http://a.example/1" }, null, "Like"]) {
      expect(reactedPost(activity, BO)).toBeNull();
    }
    expect(reactedPost({ type: "Like", object: POST }, "https://pod.example/ana")).toBeNull();
    // Only the name's start is the same.
    expect(reactedPost({ type: "Like", object: POST }, "https://pod.example/an")).toBe(POST);
    const copy = `https://bsky.brid.gy/convert/ap/at://did:plc:${"a".repeat(24)}/app.bsky.feed.post/3kabc`;
    expect(reactedPost({ type: "Like", object: copy }, BO)).toBeNull();
  });

  it("never throws into what handles the activity", async () => {
    const warn = vi.fn();
    const posts = new ReactedPosts({ eval: async () => { throw new Error("down"); }, set: async () => "OK", getdel: async () => null, zmscore: async () => [], zrevrange: async () => [] }, { logger: { warn } });
    await posts.observe({ type: "Like", object: POST }, BO);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe("a post's counts from its own server", () => {
  const server = (documents: Record<string, unknown>, failing: string[] = []) => ({
    fetch: vi.fn(async ({ url }: { url: string }) => documents[url]
      ? { ok: true as const, body: documents[url], finalUrl: url } : { ok: false as const, status: failing.includes(url) ? 502 : 404, reason: "remote-status" }),
  });

  it("reads a Pod's collections, and tells who is of another server", async () => {
    const ap = server({
      [POST]: { id: POST, type: "Note", likes: `${POST}/likes`, replies: `${POST}/replies` },
      [`${POST}/likes`]: { type: "Collection", items: [BO, "https://m.example/users/cy"], totalItems: 2 },
      [`${POST}/replies`]: { type: "Collection", items: `${BO}/data/2` },
    });
    expect(await readOriginCounts(ap, POST)).toEqual({ likes: { total: 2, outside: 1 }, shares: { total: 0, outside: 0 }, replies: { total: 1, outside: 0 } });
  });

  it("takes the totals Mastodon states in the post", async () => {
    const uri = "https://m.example/users/ada/statuses/1";
    const ap = server({ [uri]: { id: uri, likes: { id: `${uri}/likes`, type: "Collection", totalItems: 12 }, shares: { id: `${uri}/shares`, type: "Collection", totalItems: 3 } } });
    expect(await readOriginCounts(ap, uri)).toEqual({ likes: { total: 12, outside: 0 }, shares: { total: 3, outside: 0 }, replies: { total: 0, outside: 0 } });
    expect(ap.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not accept a redirected collection served from a different origin or an unrelated id", async () => {
    const likes = POST + "/likes";
    const read = async (body: unknown, finalUrl: string) => readOriginCounts({ fetch: async ({ url }) =>
      url === POST ? { ok: true, body: { id: POST, likes }, finalUrl: POST } : { ok: true, body, finalUrl } }, POST);
    expect(await read({ totalItems: 10 }, "https://elsewhere.example/likes")).toBeNull();
    expect(await read({ id: POST + "/other", totalItems: 10 }, likes)).toBeNull();
    expect((await read({ totalItems: 10 }, likes))?.likes.total).toBe(10);
    expect((await read({ id: likes + "/canonical", totalItems: 10 }, likes + "/canonical"))?.likes.total).toBe(10);
  });

  it("gives nothing rather than too little when a part can't be read, and follows no address elsewhere", async () => {
    const post = { id: POST, likes: `${POST}/likes` };
    expect(await readOriginCounts(server({ [POST]: post }, [`${POST}/likes`]), POST)).toBeNull();
    expect(await readOriginCounts(server({}), POST)).toBeNull();
    expect(await readOriginCounts(server({ [POST]: { id: "https://pod.example/other" } }), POST)).toBeNull();
    const ap = server({ [POST]: { id: POST, likes: "https://evil.example/likes" }, "https://evil.example/likes": { totalItems: 999 } });
    expect((await readOriginCounts(ap, POST))!.likes.total).toBe(0);
    expect(ap.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("an account of a Pod here", () => {
  const ana = { id: "https://pod.example/ana", type: "Person", preferredUsername: "ana" };
  const check = (actor: Record<string, unknown>, ours: boolean) => new AccountConsentChecker({
    ap: { fetch: async ({ url }) => ({ ok: true, body: actor, finalUrl: url }) },
    appView: async () => ({}), cache: { get: async () => null, set: async () => "OK" },
  }).checkActor(ana.id, { ours });

  it("may be shown unless its owner said otherwise; others must say so themselves", async () => {
    expect(await check(ana, false)).toEqual({ ok: false, reason: "not_indexable" });
    expect((await check(ana, true)).ok).toBe(true);
    for (const said of [{ "toot:discoverable": false }, { "toot:indexable": "false" }, { searchableBy: "https://pod.example/ana/followers" }, { summary: "hi #NoBots" }]) {
      expect((await check({ ...ana, ...said }, true)).ok).toBe(false);
    }
  });
});

const url = process.env["REDIS_URL"];
describe.skipIf(!url)("with Valkey", () => {
  let redis: Redis;
  beforeAll(() => { redis = new Redis(url!); });
  afterAll(() => redis.quit());
  beforeEach(async () => {
    const keys = await redis.keys("discovery:reacted-posts:v1:*");
    if (keys.length) await redis.del(...keys);
  });

  it("gives the posts with the most reactions of the last day and a half, and lets old ones go", async () => {
    let now = Date.UTC(2026, 11, 27, 1);
    const posts = new ReactedPosts(redis, { now: () => now });
    const like = (n: number, times: number) => Promise.all(Array.from({ length: times }, (_, i) =>
      posts.observe({ type: "Like", object: `https://pod.example/ana/data/${n}` }, `https://pod.example/p${i}`)));
    await like(1, 3);
    now += 12 * 3_600_000;
    await like(2, 4);
    await like(1, 2);
    await like(3, 1);
    expect(await posts.top(2)).toEqual(["https://pod.example/ana/data/1", "https://pod.example/ana/data/2"]);
    expect(await posts.byOurs(["https://pod.example/ana/data/1"])).toEqual(new Map());
    await posts.observe({ type: "Like", object: "https://m.example/1" }, "https://pod.example/p1", { here: true });
    now += 12 * 3_600_000;
    await posts.observe({ type: "Announce", object: "https://m.example/1" }, "https://pod.example/p1", { here: true });
    await posts.observe({ type: "Like", object: "https://m.example/1" }, "https://m.example/users/cy");
    expect(await posts.byOurs(["https://m.example/2", "https://m.example/1"])).toEqual(new Map([["https://m.example/1", 2]]));
    // One is taken back in a later window, and a post whose only like was has none.
    await posts.observe({ type: "Undo", object: { type: "Like", object: "https://m.example/1" } }, "https://pod.example/p1", { here: true });
    await posts.observe({ type: "Undo", object: { type: "Announce", object: "https://m.example/1" } }, "https://m.example/users/cy");
    // Emoji reactions, in either form, aren't among ATProto's likes.
    for (const emoji of [{ type: "EmojiReact", content: "🎉" }, { type: "Like", content: "🎉" }]) {
      await posts.observe({ id: `https://pod.example/p1/data/${emoji.type}`, ...emoji, object: "https://m.example/3" }, "https://pod.example/p1", { here: true });
    }
    expect(await posts.byOurs(["https://m.example/3"])).toEqual(new Map());
    // A Pod names a reaction it undoes only by its address; either may come by twice.
    const id = "https://pod.example/p1/data/9";
    for (let i = 0; i < 2; i++) await posts.observe({ id, type: "Like", object: "https://m.example/3" }, "https://pod.example/p1", { here: true });
    expect(await posts.byOurs(["https://m.example/3"])).toEqual(new Map([["https://m.example/3", 1]]));
    for (let i = 0; i < 2; i++) await posts.observe({ type: "Undo", object: id }, "https://pod.example/p1", { here: true });
    expect(await posts.byOurs(["https://m.example/3", "https://m.example/1"])).toEqual(new Map([["https://m.example/1", 1]]));
    expect(await redis.ttl((await redis.keys("discovery:reacted-posts:v1:*"))[0]!)).toBeGreaterThan(47 * 3600);
    now += 48 * 3_600_000;
    expect(await posts.top(10)).toEqual([]);
  });
});
