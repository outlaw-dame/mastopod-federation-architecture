/** What people on our own Pods do, in Paper or any other app, in the counts taken across networks. */
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountConsentChecker } from "./AccountConsent.js";
import { LinkPosts } from "./LinkPosts.js";
import { OwnLinks, pagesInHtml } from "./OwnLinks.js";
import { OwnPosts } from "./OwnPosts.js";
import { TagPosts, type TagPostsRedis } from "./TagPosts.js";
import { Trending } from "./Trending.js";
import { TrendingLinks } from "./TrendingLinks.js";

const NOW = Date.parse("2026-12-27T18:00:00Z");
const PAGE = "https://news.example/tides";
const POST = "https://pod.example/ana/data/1";
const LIKE = "https://pod.example/bo/data/9";
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

function memory() {
  const store = new Map<string, string>();
  const redis: TagPostsRedis = {
    exists: async (key) => Number(store.has(key)),
    get: async (key) => store.get(key) ?? null,
    set: async (key, value, _ex, _seconds, nx) => (nx && store.has(key) ? null : (store.set(key, value), "OK")),
    incr: async (key) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
  };
  return redis;
}
const agree = async () => ({ ok: true }) as any;

describe("the counts of our own posts", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function setup() {
    const documents: Record<string, unknown> = {
      [POST]: { id: POST, type: "Note", likes: `${POST}/likes` },
      [`${POST}/likes`]: { type: "Collection", items: ["https://pod.example/bo", "https://m.example/users/cy"] },
    };
    const fetch = vi.fn(async ({ url }: { url: string; bypassCache?: boolean }) => documents[url]
      ? { ok: true as const, body: documents[url], finalUrl: url } : { ok: false as const, status: 404, reason: "remote-status" });
    const pass = vi.fn(async (_post: Record<string, unknown>, _counts: unknown, _options: { onlyIfKnown: boolean }) => true);
    const own = new OwnPosts({ ap: { fetch } as any, redis: memory(), isOurs: (uri) => uri.startsWith("https://pod.example/"), pass });
    return { own, pass, fetch };
  }

  it("are read once a moment after reactions, whichever server they come from", async () => {
    const { own, pass } = setup();
    await own.observe({ id: LIKE, type: "Like", object: POST });
    await own.observe({ id: "https://m.example/likes/1", type: "Like", object: POST });
    expect(pass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(pass).toHaveBeenCalledOnce();
    expect(pass.mock.calls[0]![0]["id"]).toBe(POST);
    expect(pass.mock.calls[0]![1]).toMatchObject({ likeCount: 2, outsideLikeCount: 1 });
    expect(pass.mock.calls[0]![2]).toEqual({ onlyIfKnown: true });
  });

  it("are read again when a like is undone, also by its address alone, and after a reply", async () => {
    const { own, pass } = setup();
    await own.observe({ id: LIKE, type: "Like", object: POST });
    await vi.advanceTimersByTimeAsync(5000);
    for (const activity of [
      { type: "Undo", object: LIKE },
      { type: "Undo", object: { type: "Announce", object: POST } },
      { type: "Create", object: { type: "Note", inReplyTo: POST } },
    ]) {
      pass.mockClear();
      await own.observe(activity);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(pass, JSON.stringify(activity)).toHaveBeenCalledOnce();
    }
  });

  it("are read afresh, a busy post at most twice a minute, and again when that failed", async () => {
    const { own, pass, fetch } = setup();
    const like = () => own.observe({ type: "Like", object: POST });
    await like();
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetch.mock.calls.every(([request]) => request.bypassCache)).toBe(true);
    await like();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pass).toHaveBeenCalledTimes(1);
    pass.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pass).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(pass).toHaveBeenCalledTimes(3);
  });

  it("are read a few posts at a time, and all in the end", async () => {
    let [reading, most] = [0, 0];
    const fetch = vi.fn(async ({ url }: { url: string }) => {
      most = Math.max(most, reading += 1);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      reading -= 1;
      return { ok: true as const, body: { id: url, type: "Note" }, finalUrl: url };
    });
    const pass = vi.fn(async () => true);
    const own = new OwnPosts({ ap: { fetch } as any, redis: memory(), isOurs: () => true, pass });
    for (let i = 0; i < 30; i += 1) await own.observe({ type: "Like", object: `https://pod.example/ana/data/${i}` });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(most).toBe(4);
    expect(pass).toHaveBeenCalledTimes(30);
  });

  it("are left alone for other servers' posts, and for what isn't a reaction", async () => {
    const { own, pass } = setup();
    for (const activity of [{ type: "Like", object: "https://m.example/1" }, { type: "Undo", object: "https://pod.example/unknown" }, { type: "Create", object: { type: "Note" } }, null]) await own.observe(activity);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pass).not.toHaveBeenCalled();
  });

  it("go with a post the app is to take in", async () => {
    const { own, pass } = setup();
    expect(await own.bring(POST)).toBe(true);
    expect(pass.mock.calls[0]![2]).toEqual({ onlyIfKnown: false });
    expect(await own.bring("https://pod.example/ana/data/gone")).toBe(false);
  });
});

describe("links in a post's HTML", () => {
  it("are its pages, without mentions, hashtags and what isn't an article", () => {
    expect(pagesInHtml(`<p><a class="u-url mention" href="https://pod.example/bo">@bo</a> <a href='https://a.example/tags/x' rel="tag">#x</a>
      <a rel="nofollow" href="https://www.news.example/tides?a=1&amp;utm_source=x">look</a> <a href="https://news.example">home</a></p>`)).toEqual([`${PAGE}?a=1`]);
    expect(pagesInHtml(`Look: ${PAGE}, or ${PAGE}/.`)).toEqual([PAGE]);
    const start = performance.now();
    pagesInHtml("<a ".repeat(20_000));
    expect(performance.now() - start).toBeLessThan(200);
    expect(pagesInHtml("<a href=\"javascript:alert(1)\">x</a>")).toEqual([]);
  });
});

const url = process.env["REDIS_URL"];
describe.skipIf(!url)("links shared here, with Valkey", () => {
  let redis: Redis;
  beforeAll(() => { redis = new Redis(url!); });
  afterAll(() => redis.quit());
  beforeEach(async () => {
    const keys = await redis.keys("discovery:own-link*");
    if (keys.length) await redis.del(...keys);
  });

  it("count different people over a day, and keep the newest public posts", async () => {
    let now = NOW;
    const links = new OwnLinks(redis as any, { now: () => now });
    const share = (person: string, n: number, more: object = {}) => links.observe({
      type: "Create", object: { id: `https://pod.example/${person}/data/${n}`, type: "Note", to: [PUBLIC], content: `<a href="${PAGE}">x</a>`, ...more },
    }, `https://pod.example/${person}`);
    await share("ana", 1);
    now += 4 * 3_600_000;
    await share("ana", 2);
    await share("bo", 3);
    await share("cy", 4, { to: ["https://pod.example/cy/followers"], cc: [PUBLIC] });
    await share("di", 5, { summary: "warning" });
    // Someone else's post.
    await share("ed", 6, { id: "https://pod.example/bo/data/7" });
    expect(await links.top(10)).toEqual([{ page: PAGE, people: 2 }]);
    expect((await links.posts(PAGE, 10)).map(({ uri }) => uri).sort()).toEqual(["https://pod.example/ana/data/2", "https://pod.example/bo/data/3"]);
    for (let i = 0; i < 40; i += 1) await share("ana", 100 + i);
    expect((await links.posts(PAGE, 10)).map(({ uri }) => uri).sort()).toEqual(["https://pod.example/ana/data/139", "https://pod.example/bo/data/3"]);
    now += 30 * 3_600_000;
    expect(await links.top(10)).toEqual([]);
  });

  it("leave out a post that asks to stay out of search, also when an edit says so", async () => {
    const links = new OwnLinks(redis as any, { now: () => NOW });
    const say = (type: string, more: object) => links.observe({
      type, object: { id: "https://pod.example/ana/data/1", type: "Note", to: [PUBLIC], content: `<a href="${PAGE}">x</a>`, ...more },
    }, "https://pod.example/ana");
    const optOuts = [{ noindex: true }, { tag: [{ type: "Hashtag", name: "#NoIndex" }] }, { searchableBy: ["https://pod.example/ana/followers"] }, { "toot:indexable": false }];
    for (const optOut of optOuts) {
      await say("Create", optOut);
      expect([await links.posts(PAGE, 10), await links.top(10)], JSON.stringify(optOut)).toEqual([[], []]);
    }
    for (const optOut of optOuts) {
      await say("Update", { searchableBy: PUBLIC });
      expect(await links.posts(PAGE, 10)).toHaveLength(1);
      await say("Update", optOut);
      expect(await links.posts(PAGE, 10), JSON.stringify(optOut)).toEqual([]);
    }
  });

  it("follow a post that is edited or deleted", async () => {
    const links = new OwnLinks(redis as any, { now: () => NOW });
    const [ana, other] = ["https://pod.example/ana", "https://news.example/other"];
    const say = (type: string, n: number, pages: string[], more: object = {}) => links.observe({
      type, object: { id: `${ana}/data/${n}`, type: "Note", to: [PUBLIC], content: pages.map((page) => `<a href="${page}">x</a>`).join(), ...more },
    }, ana);
    const listed = async (page: string) => (await links.posts(page, 10)).map(({ uri }) => Number(uri.split("/").at(-1))).sort();
    await say("Create", 1, [PAGE, other]);
    await say("Update", 1, [other]);
    expect([await listed(PAGE), await listed(other)]).toEqual([[], [1]]);
    // No longer public; then deleted, by someone else and by its author.
    await say("Update", 1, [PAGE], { to: [`${ana}/followers`] });
    expect([await listed(PAGE), await listed(other)]).toEqual([[], []]);
    await say("Update", 1, [PAGE]);
    await links.observe({ type: "Delete", object: `${ana}/data/1` }, "https://pod.example/bo");
    expect(await listed(PAGE)).toEqual([1]);
    await links.observe({ type: "Delete", object: `${ana}/data/1` }, ana);
    expect(await listed(PAGE)).toEqual([]);
  });
});

describe("our people in the lists", () => {
  it("are added to what a large server counted of a link, and a page only they shared needs a known site", async () => {
    const card = { url: `${PAGE}?utm_source=m`, title: "Tides", description: "", image: null, people: 40, language: "en" };
    const own = [
      { page: PAGE, people: 3 }, { page: "https://news.example/ours", people: 6 },
      { page: "https://news.example/few", people: 4 }, { page: "https://unknown.example/x", people: 90 },
    ];
    const list = await new TrendingLinks({ fediverse: { links: async () => [card] }, ownLinks: { top: async () => own }, cache: memory() as any, now: () => NOW }).list(10);
    expect(list.map(({ url, title, people }) => [url, title, people])).toEqual([[card.url, "Tides", 43], ["https://news.example/ours", null, 6]]);
  });

  it("are among those talking about a page, turn about with others", async () => {
    const bring = vi.fn(async (_: { uri: string }) => true);
    const own = [1, 2].map((n) => ({ uri: `https://pod.example/p${n}/data/1`, author: `https://pod.example/p${n}` }));
    const others = [1, 2].map((n) => ({ uri: `https://m.example/u${n}/1`, actorUri: `https://m.example/u${n}` })) as any;
    const links = new LinkPosts({ redis: memory(), ownLinks: { posts: async () => own }, fediverse: { sharing: async () => others }, consent: { checkActor: agree, checkDid: agree }, bring, now: () => NOW });
    expect((await links.open(PAGE)).map(({ uri }) => uri)).toEqual([own[0]!.uri, others[0].uri, own[1]!.uri, others[1].uri]);
  });

  it("have their posts found for a hashtag", async () => {
    const bring = vi.fn(async (_: { uri: string }) => true);
    const search = vi.fn(async (_: any) => ({ body: { hits: { hits: [{ _source: { ap: { objectUri: POST }, author: { apUri: "https://pod.example/ana" } } }, { _source: {} }] } } }));
    const tags = new TagPosts({ redis: memory(), content: { search }, consent: { checkActor: agree, checkDid: agree }, bring, now: () => NOW });
    expect(await tags.open("eclipse")).toBe(1);
    expect(bring.mock.calls[0]![0].uri).toBe(POST);
    expect(search.mock.calls[0]![0].body.query.bool.filter).toContainEqual({ term: { sourceKind: "local" } });
  });

  it("are added to what a large server counted of a hashtag", async () => {
    const count = (value: number) => ({ people: { value } });
    const search = vi.fn(async ({ body }: any) => ({ body: { aggregations: body.aggs.tags?.aggs?.days
      ? { days: { buckets: [] }, tags: { buckets: [{ key: "eclipse", days: { buckets: Array.from({ length: 7 }, () => ({ ap: count(2), ours: count(2), at: count(0) })) } }] } }
      : { ap: count(50), at: count(0), tags: { buckets: [{ key: "eclipse", doc_count: 9, ap: count(8), ours: count(7), at: count(0) }] } } } }));
    const fediverse = { tags: async () => [{ tag: "Eclipse", people: 100, usual: 10 }] } as any;
    const [eclipse] = await new Trending({ content: { search }, cache: memory() as any, fediverse }).popular(5);
    expect(eclipse).toMatchObject({ people: 107, networks: ["ap"] });
  });

  it("may be suggested unless they said otherwise", async () => {
    const consent = new AccountConsentChecker({
      ap: { fetch: async ({ url }) => ({ ok: true, body: { id: url, type: "Person", preferredUsername: "ana" }, finalUrl: url }) },
      appView: async () => ({}), cache: { get: async () => null, set: async () => "OK" }, isOurs: (uri) => uri.startsWith("https://pod.example/"),
    });
    expect((await consent.checkActor("https://pod.example/ana")).ok).toBe(true);
    expect((await consent.checkActor("https://m.example/ana")).ok).toBe(false);
  });
});
