import { describe, expect, it, vi } from "vitest";
import type { DiscoveryCache } from "./AccountConsent.js";
import { NetworkSuggestions } from "./NetworkSuggestions.js";
import { SuggestionService } from "./SuggestionService.js";
import { clearRise, parseBlueskyTrends, Trending, trendScore } from "./Trending.js";

function memoryCache(): DiscoveryCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return { store, get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); return "OK"; } };
}
const bucket = (key: string, posts: number, ap: number, at: number) => ({ key, doc_count: posts, ap: { people: { value: ap } }, at: { people: { value: at } } });
const people = (ap: number, at: number) => ({ ap: { people: { value: ap } }, at: { people: { value: at } } });
/** A tag in the week before, with as many people every day. */
const usually = (key: string, ap: number, at: number) => ({ key, days: { buckets: Array.from({ length: 7 }, () => people(ap, at)) } });
/** Answers of the index: today, the week before, the hashtags beside others. As many people post now as then. */
const answers = (...pages: unknown[][]) => {
  const search = vi.fn();
  for (const buckets of pages) {
    search.mockResolvedValueOnce({ body: { timed_out: false, aggregations: { ...people(100, 100), days: { buckets: Array.from({ length: 7 }, () => people(100, 100)) }, tags: { buckets } } } });
  }
  return search;
};
const bluesky = (...names: string[]) => vi.fn(async () => ({ trends: names.map((displayName) => ({ displayName, topic: displayName, link: "/x", postCount: 9 })) }));

describe("trending", () => {
  it("shows what clearly rises, and what most people use, as two lists", async () => {
    const search = answers(
      [{ ...bucket("news", 90, 30, 40), langs: { buckets: [{ key: "en", doc_count: 60 }, { key: "de", doc_count: 4 }] } }, bucket("eclipse", 40, 8, 12), bucket("onebusy", 500, 1, 0), bucket("nsfw", 90, 5, 40), bucket("noai", 9, 9, 0)],
      [usually("news", 25, 38)],
    );
    const trending = new Trending({ content: { search }, cache: memoryCache() });
    const eclipse = { name: "#eclipse", tag: "eclipse", people: 20, posts: 40, networks: ["ap", "at"], category: "science", source: "relays", langs: [] };
    const news = { name: "#news", tag: "news", people: 70, posts: 90, networks: ["ap", "at"], category: "news", source: "relays", langs: ["en"] };
    expect(await trending.list(10)).toEqual([{ ...eclipse, pace: "new" }]);
    expect(await trending.popular(10)).toEqual([news, eclipse]);
    expect((await trending.popular(10, "science")).map((t) => t.tag)).toEqual(["eclipse"]);
    expect((await trending.popular(10, null, ["ja"])).map((t) => t.tag)).toEqual(["eclipse", "news"]);
    const today = search.mock.calls[0]![0].body;
    expect(today.query.bool.must_not).toEqual([{ term: { hashtagOnly: true } }]);
    expect(search.mock.calls[1]![0].body.aggs.tags.terms.include).toEqual(["news", "eclipse", "onebusy", "nsfw", "noai"]);
  });

  it("calls a rise hot when it is many times the usual day", async () => {
    const top = async () => [{ tag: "storm", people: 500, usual: 50 }, { tag: "vote", people: 500, usual: 200 }];
    const list = await new Trending({ content: { search: answers([], []) }, cache: memoryCache(), relayTags: { top } }).list(5);
    expect(list.map((t) => [t.tag, t.pace])).toEqual([["storm", "hot"], ["vote", undefined]]);
  });

  it("calls nothing new or hot that may have been used all week", async () => {
    const paces = async (at: { people: number; usual: number | null }, ap?: { people: number; usual: number | null }) => {
      const list = await new Trending({
        content: { search: answers([], []) }, cache: memoryCache(),
        relayTags: { top: async () => [{ tag: "caturday", ...at }] },
        ...(ap ? { fediverse: { tags: async () => [{ tag: "caturday", ...ap }] } as never } : {}),
      }).list(5);
      return list.map((t) => t.pace);
    };
    // Nobody knows how many use it on a usual day on ATProto.
    expect(await paces({ people: 5000, usual: null }, { people: 60, usual: 0 })).toEqual([undefined]);
    // The relays don't count a tag that fewer than five people use in six hours.
    expect(await paces({ people: 12, usual: 0 })).toEqual([undefined]);
    expect(await paces({ people: 90, usual: 0 })).toEqual(["hot"]);
    expect(await paces({ people: 12, usual: 0 }, { people: 60, usual: 0 })).toEqual([undefined]);
  });

  it("doesn't take a new source of posts for a surge, nor what it has nothing to compare with", async () => {
    const search = (before: number) => {
      const days = { buckets: before ? Array.from({ length: 7 }, () => people(before, 0)) : [] };
      return vi.fn()
        .mockResolvedValueOnce({ body: { aggregations: { ...people(1000, 0), tags: { buckets: [bucket("photo", 90, 60, 0), bucket("storm", 90, 60, 0)] } } } })
        .mockResolvedValueOnce({ body: { aggregations: { days, tags: { buckets: [usually("photo", 6, 0)] } } } })
        .mockResolvedValue({ body: { aggregations: { tags: { buckets: [] } } } });
    };
    // The index reads ten times as many people as last week, and #photo has ten times as many.
    const grown = new Trending({ content: { search: search(100) }, cache: memoryCache() });
    expect((await grown.list(10)).map((t) => t.tag)).toEqual(["storm"]);
    expect((await grown.popular(10)).map((t) => t.tag)).toEqual(["photo", "storm"]);
    const empty = new Trending({ content: { search: search(0) }, cache: memoryCache() });
    expect(await empty.list(10)).toEqual([]);
    expect(await empty.popular(10)).toHaveLength(2);
  });

  it("counts ATProto from everything the relays send, against each tag's usual day", async () => {
    const top = vi.fn(async () => [
      { tag: "art", people: 3000, usual: 2950 },
      { tag: "eclipse", people: 400, usual: 5 },
      { tag: "fresh", people: 900, usual: null },
    ]);
    const search = answers([bucket("eclipse", 12, 6, 2), bucket("fedi", 20, 9, 0)], []);
    const trending = new Trending({ content: { search }, cache: memoryCache(), relayTags: { top } });
    expect((await trending.list(10)).map(({ tag, people, posts, networks }) => ({ tag, people, posts, networks }))).toEqual([
      { tag: "eclipse", people: 406, posts: null, networks: ["ap", "at"] },
      { tag: "fedi", people: 9, posts: 20, networks: ["ap"] },
    ]);
    // #fresh has nothing to be compared with yet, so it isn't a rise.
    expect((await trending.popular(10)).map((t) => t.tag)).toEqual(["eclipse", "fedi", "art", "fresh"]);
    const without = new Trending({ content: { search: answers([bucket("fedi", 20, 9, 0)], []) }, cache: memoryCache(), relayTags: { top: async () => { throw new Error("down"); } } });
    expect(await without.list(5)).toHaveLength(1);
  });

  it("adds Bluesky's as an extra, without repeats, and fills what ours leave free", async () => {
    const search = answers([bucket("a1", 9, 9, 0), bucket("a2", 8, 8, 0), bucket("a3", 7, 7, 0), bucket("a4", 6, 6, 0), bucket("a5", 5, 5, 0)], []);
    const trending = new Trending({ content: { search }, cache: memoryCache(), blueskyTrends: bluesky("A1", "Big Game", "Porn", "Storm", "Vote") });
    expect((await trending.list(5)).map((t) => t.name)).toEqual(["#a1", "#a2", "#a3", "#a4", "Big Game"]);
    expect((await trending.list(8)).map((t) => t.name)).toEqual(["#a1", "#a2", "#a3", "#a4", "#a5", "Big Game", "Storm", "Vote"]);
    // The same topic by another spelling is ours, now known to be on both networks.
    expect((await trending.list(1))[0]!.networks).toEqual(["ap", "at"]);
    // Today, the week before, and the hashtags beside those without a category; then kept.
    expect(search).toHaveBeenCalledTimes(3);
  });

  it("sets the networks side by side, however different their size, and a topic on both first", async () => {
    const relayTags = { top: async () => [
      { tag: "biggame", people: 90_000, usual: 200 }, { tag: "Storm_Ada", people: 40_000, usual: 100 }, { tag: "art", people: 30_000, usual: 29_000 }, { tag: "food", people: 9000, usual: 9500 },
    ] };
    const fediverse = { tags: async () => [
      { tag: "eurovision", people: 300, usual: 2 }, { tag: "stormada", people: 120, usual: 1 }, { tag: "caturday", people: 90, usual: 20 },
    ] };
    const beside = { key: "biggame", doc_count: 12, beside: { buckets: [{ key: "nfl", doc_count: 9 }, { key: "music", doc_count: 2 }] } };
    const search = answers([bucket("eurovision", 4, 3, 0)], [], [beside]);
    const trending = new Trending({ content: { search }, cache: memoryCache(), relayTags, fediverse });
    const trends = await trending.list(10);
    expect(trends.map((t) => [t.tag, t.people, t.category])).toEqual([
      ["Storm_Ada", 40_120, null],
      ["eurovision", 300, "entertainment"],
      ["biggame", 90_000, "sports"],
      ["caturday", 90, "nature"],
    ]);
    expect(trends[0]!.networks).toEqual(["ap", "at"]);
    // Busy as always: popular, not trending.
    expect((await trending.popular(10)).map((t) => t.tag)).toEqual(expect.arrayContaining(["art", "food"]));
    expect((await trending.list(10, "sports")).map((t) => t.tag)).toEqual(["biggame"]);
  });

  it("tells a hashtag's category from its newest posts, when most of them agree", async () => {
    const relayTags = { top: async () => ["agreed", "split", "single"].map((tag, i) => ({ tag, people: 9000 - i, usual: 10 })) };
    const posts = (key: string, ...texts: string[]) => ({ key, newest: { hits: { hits: texts.map((text, i) => ({ _id: `${key}${i}`, _source: { text } })) } } });
    const search = vi.fn(async ({ body }: any) => ({ body: { aggregations: { tags: { buckets: body.aggs.tags?.aggs?.newest
      ? [posts("agreed", "sports", "sports", "music"), posts("split", "sports", "music"), posts("single", "sports", "")] : [] } } } }));
    const kept = new Map<string, string | null>();
    const topics = {
      known: async (keys: string[]) => keys.map((key) => (kept.get(key) ?? null) as any),
      sort: async (items: { text: string }[]) => items.map(({ text }) => (text || null) as any),
      keep: async (key: string, category: string | null) => { kept.set(key, category); },
    };
    const trending = new Trending({ content: { search }, cache: memoryCache(), relayTags, topics });
    await vi.waitFor(async () => expect((await trending.list(10)).map((t) => [t.tag, t.category])).toEqual([["agreed", "sports"], ["split", null], ["single", null]]));
    expect((await trending.list(10, "sports")).map((t) => t.tag)).toEqual(["agreed"]);
  });

  it("shows ours when Bluesky doesn't answer, the other way round, and fails when neither does", async () => {
    const down = vi.fn(async () => { throw new Error("HTTP 404"); });
    const cache = memoryCache();
    expect(await new Trending({ content: { search: answers([bucket("a", 5, 5, 0)], []) }, cache, blueskyTrends: down }).list(5)).toHaveLength(1);
    expect(cache.store.size).toBe(0);
    expect(await new Trending({ content: { search: down }, cache, blueskyTrends: bluesky("Storm") }).list(5)).toHaveLength(1);
    await expect(new Trending({ content: { search: down }, cache, blueskyTrends: down }).list(5)).rejects.toThrow("unavailable");
  });

  it("counts once for people who ask together", async () => {
    const search = answers([bucket("a", 5, 5, 0)], []);
    const trending = new Trending({ content: { search }, cache: memoryCache() });
    await Promise.all([trending.list(5), trending.list(5), trending.list(5)]);
    expect(search).toHaveBeenCalledTimes(3);
  });

  it("scores a spike over an always busy tag, and reads odd trends safely", () => {
    expect(trendScore(20, 0)).toBeGreaterThan(trendScore(30, 30));
    expect([clearRise(6, 0), clearRise(400, 5), clearRise(30_000, 29_000), clearRise(4, 2), clearRise(900, null)]).toEqual([true, true, false, false, false]);
    expect(trendScore(50, 1)).toBeGreaterThan(trendScore(3000, 2900));
    expect(parseBlueskyTrends({ trends: [{ topic: "#Cats" }, { displayName: " " }, 4, { displayName: "X", postCount: "many" }] }))
      .toEqual([
        { name: "#Cats", tag: "cats", people: null, posts: null, networks: ["at"], category: null, source: "bluesky", langs: [] },
        { name: "X", tag: null, people: null, posts: null, networks: ["at"], category: null, source: "bluesky", langs: [] },
      ]);
  });
});

describe("suggestions from both networks", () => {
  const consent = { checkActor: vi.fn(), checkDid: vi.fn() };
  const ok = (id: string) => ({
    ok: true,
    account: { protocol: id.startsWith("did:") ? "at" : "ap", actorUri: id.startsWith("did:") ? null : id, did: id.startsWith("did:") ? id : null, handle: null, displayName: null, avatarUrl: null, summary: null, featuredTags: [] },
  });
  consent.checkActor.mockImplementation(async (id: string) => ok(id));
  consent.checkDid.mockImplementation(async (id: string) => ok(id));

  it("still checks fediverse authors when ATProto has far more posts", async () => {
    const authors = (prefix: string, n: number, posts: number) => Array.from({ length: n }, (_, i) => ({ key: `${prefix}${i}`, doc_count: posts, tags: { buckets: [{ key: "ai" }] } }));
    const search = vi.fn(async () => ({ body: { aggregations: { ap: { authors: { buckets: authors("https://a.example/u", 5, 1) } }, at: { authors: { buckets: authors("did:plc:x", 60, 50) } } } } }));
    const service = new SuggestionService({ content: { search }, consent: consent as any, cache: memoryCache() });
    const result = await service.suggest(["ai"], 50);
    expect(result.filter((a) => a.protocol === "ap")).toHaveLength(5);
  });

  it("offers popular accounts from both networks when there are no hashtags", async () => {
    const appView = vi.fn(async () => ({ actors: [{ did: "did:plc:one" }, { did: "did:plc:one" }, { did: "bad" }] }));
    const cache = memoryCache();
    const network = new NetworkSuggestions({ cache, appView });
    const popular = { leads: async () => [{ rank: 1, acct: "a@b.example", followersCount: 1 }], actorFor: async () => "https://b.example/a" };
    const search = vi.fn();
    const service = new SuggestionService({ content: { search }, consent: consent as any, cache, network, popular: popular as any });
    expect((await service.suggest([], 10, { popularOnly: true })).map((a) => a.actorUri ?? a.did)).toEqual(["https://b.example/a", "did:plc:one"]);
    expect(await service.suggest([], 10)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
    await network.leads();
    expect(appView).toHaveBeenCalledTimes(1);
  });
});
