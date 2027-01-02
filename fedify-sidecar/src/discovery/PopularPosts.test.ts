import { describe, expect, it, vi } from "vitest";
import { encode } from "@ipld/dag-cbor";
import type { DiscoveryCache } from "./AccountConsent.js";
import { CATEGORIES, CATEGORY_TAGS, categoryOf, categoryOfText } from "./Categories.js";
import { onePerPerson, rankTogether, topicKey } from "./CrossNetwork.js";
import { FediverseTrends, type FediversePost, parseTrendPosts, parseTrendTags, trendServers } from "./FediverseTrends.js";
import { KeptList } from "./KeptList.js";
import { detectLanguage, languageCodes, mainLanguages, readersFirst } from "./Languages.js";
import { heat, onBothNetworks, PopularPosts, reach } from "./PopularPosts.js";
import { hasEngagementCreateOp, RelayPostCounts, subjectsInBlocks, writtenAt } from "./RelayPostCounts.js";
import { languagesInBlocks, RelayTagCounts } from "./RelayTagCounts.js";
import { DEFAULT_TOPIC_TAGS } from "./TopicSample.js";

const NOW = Date.parse("2026-12-23T18:00:00Z");
const HOUR = 3_600_000;
const did = (letter: string) => `did:plc:${letter.repeat(24)}`;
const ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";
/** A record key as ATProto apps make them: the time in microseconds and ten clock bits. */
const tid = (at: number, clock = 0) => {
  let value = (BigInt(at) * 1000n << 10n) | BigInt(clock);
  let out = "";
  for (let i = 0; i < 13; i++) { out = ALPHABET[Number(value & 31n)]! + out; value >>= 5n; }
  return out;
};
const atUri = (author: string, hoursAgo: number, clock = 0) => `at://${author}/app.bsky.feed.post/${tid(NOW - hoursAgo * HOUR, clock)}`;

function memoryCache(): DiscoveryCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return { store, get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); return "OK"; } };
}

/** Exact sets in place of HyperLogLogs. */
function fakeRedis() {
  const sets = new Map<string, Set<string>>();
  const sorted = new Map<string, Map<string, number>>();
  return {
    sets,
    pfadd: async (key: string, ...members: string[]) => { const set = sets.get(key) ?? new Set(); members.forEach((m) => set.add(m)); sets.set(key, set); return 1; },
    pfcount: async (...keys: string[]) => new Set(keys.flatMap((key) => [...(sets.get(key) ?? [])])).size,
    expire: async () => 1,
    zadd: async (key: string, ...args: (string | number)[]) => {
      const set = sorted.get(key) ?? new Map<string, number>();
      for (let i = 0; i < args.length; i += 2) set.set(String(args[i + 1]), Number(args[i]));
      sorted.set(key, set);
      return 1;
    },
    zrevrange: async (key: string, start: number, stop: number) =>
      [...(sorted.get(key) ?? [])].sort((a, b) => b[1] - a[1]).slice(start, stop + 1).flatMap(([member, score]) => [member, String(score)]),
  };
}

describe("likes and reposts counted from the relays", () => {
  const like = (uri: string, extra: Record<string, unknown> = {}) =>
    encode({ $type: "app.bsky.feed.like", subject: { uri, cid: "bafyfixture" }, createdAt: "2026-12-23T18:00:00Z", ...extra });

  it("finds the post a like is about, not the repost it came through or a liked feed", () => {
    const post = atUri(did("a"), 1);
    expect(subjectsInBlocks(like(post, { via: { uri: `at://${did("b")}/app.bsky.feed.repost/3kabc`, cid: "x" } }))).toEqual([post]);
    expect(subjectsInBlocks(like(`at://${did("a")}/app.bsky.feed.generator/hot`))).toEqual([]);
    expect(hasEngagementCreateOp([{ action: "create", path: "app.bsky.feed.like/3k" }])).toBe(true);
    expect(hasEngagementCreateOp([{ action: "delete", path: "app.bsky.feed.like/3k" }, { action: "create", path: "app.bsky.graph.follow/3k" }, null])).toBe(false);
  });

  it("counts answers and quotes too, each person once however they react", async () => {
    const [post, link] = [atUri(did("a"), 1), { $type: "app.bsky.richtext.facet#link", uri: "https://a.example/" }];
    const reply = encode({ $type: "app.bsky.feed.post", text: "yes", facets: [{ features: [link] }], reply: { root: { uri: post, cid: "x" }, parent: { uri: post, cid: "x" } } });
    const quote = encode({ $type: "app.bsky.feed.post", text: "this", embed: { $type: "app.bsky.embed.recordWithMedia", record: { record: { uri: post, cid: "x" } } } });
    expect(hasEngagementCreateOp([{ action: "create", path: "app.bsky.feed.post/3k" }])).toBe(true);
    expect(subjectsInBlocks(encode({ $type: "app.bsky.feed.post", text: "hi", facets: [{ features: [link] }] }))).toEqual([]);
    const counts = new RelayPostCounts(fakeRedis(), { now: () => NOW });
    for (let i = 0; i < 26; i++) {
      const person = `did:plc:${String(i).padStart(24, "p")}`;
      counts.observe(person, i % 2 ? reply : quote);
      counts.observe(person, like(post));
    }
    await counts.flush();
    expect(await counts.top(10, NOW - 36 * HOUR)).toEqual([{ uri: post, people: 26 }]);
  });

  it("reads when a post was written from its key", () => {
    expect(writtenAt(atUri(did("a"), 5))).toBe(NOW - 5 * HOUR);
    expect(writtenAt(`at://${did("a")}/app.bsky.feed.post/self`)).toBeNull();
  });

  it("counts each person once across relays, liking and reposting, and not the author", async () => {
    const counts = new RelayPostCounts(fakeRedis(), { now: () => NOW });
    const [popular, old, small] = [atUri(did("a"), 1), atUri(did("b"), 40), atUri(did("c"), 1)];
    for (let i = 0; i < 30; i++) {
      const person = `did:plc:${String(i).padStart(24, "p")}`;
      for (let relay = 0; relay < 3; relay++) counts.observe(person, like(popular));
      counts.observe(person, like(old));
      if (i < 20) counts.observe(person, like(small));
    }
    counts.observe(did("a"), like(popular));
    counts.observe(did("a"), "not bytes");
    await counts.flush();
    expect(await counts.top(10, NOW - 36 * HOUR)).toEqual([{ uri: popular, people: 30 }]);
  });

  it("leaves Bridgy's copies of fediverse posts out of ATProto's hashtag counts", async () => {
    const redis = fakeRedis();
    const counts = new RelayTagCounts(redis, { now: () => NOW });
    const post = (extra = {}) => encode({ $type: "app.bsky.feed.post", text: "#tides", tags: ["tides"], ...extra });
    for (let i = 0; i < 6; i++) counts.observe(`did:plc:native${i}`, post());
    for (let i = 0; i < 6; i++) counts.observe(`did:plc:copy${i}`, post({ bridgyOriginalUrl: "https://a.example/1" }));
    await counts.flush();
    expect((await counts.top(5))[0]).toMatchObject({ tag: "tides", people: 6 });
  });

  it("keeps the languages most people use a hashtag in", async () => {
    const counts = new RelayTagCounts(fakeRedis(), { now: () => NOW });
    const post = (langs?: string[]) => encode({ $type: "app.bsky.feed.post", text: "#tides", tags: ["tides"], ...(langs ? { langs } : {}) });
    expect(languagesInBlocks(post(["pt-BR", "en"]))).toEqual(["pt", "en"]);
    expect(languagesInBlocks(post())).toEqual([]);
    for (let i = 0; i < 20; i++) counts.observe(`did:plc:ja${i}`, post(["ja"]));
    for (let i = 0; i < 8; i++) counts.observe(`did:plc:en${i}`, post(["en-GB"]));
    // Too few of the hashtag's people to call it theirs.
    for (let i = 0; i < 5; i++) counts.observe(`did:plc:de${i}`, post(["de"]));
    await counts.flush();
    expect(await counts.top(5)).toEqual([{ tag: "tides", people: 33, usual: null, langs: ["ja", "en"] }]);
  });

  it("gives the hashtags most people use as well as those furthest above their usual level", async () => {
    const redis = fakeRedis();
    let now = NOW - 48 * HOUR;
    const counts = new RelayTagCounts(redis, { now: () => now });
    const use = async (tag: string, people: number) => {
      for (let i = 0; i < people; i++) counts.observe(`did:plc:${tag}${i}`, encode({ $type: "app.bsky.feed.post", text: "", tags: [tag] }));
      await counts.flush();
    };
    for (; now < NOW; now += 6 * HOUR) await use("always", 60);
    now = NOW;
    await use("always", 60);
    await use("jump", 20);
    expect((await counts.top(1)).map((entry) => entry.tag).sort()).toEqual(["always", "jump"]);
  });
});

describe("trends of fediverse servers", () => {
  const day = (ago: number, accounts: number) => ({ day: String(Math.floor(NOW / 86_400_000) * 86_400 - ago * 86_400), accounts: String(accounts), uses: "999" });

  it("counts the last 24 hours against the days before", () => {
    // 18:00 UTC: a quarter of yesterday is in the last 24 hours.
    const [tag] = parseTrendTags([{ name: "Eclipse", history: [day(0, 300), day(1, 100), day(2, 10), day(3, 20)] }, { name: "quiet", history: [day(0, 0)] }, { history: [] }, 7], NOW);
    expect(tag).toEqual({ tag: "eclipse", people: 325, usual: 15 });
    expect(parseTrendTags([{ name: "quiet", history: [day(0, 0)] }], NOW)).toEqual([]);
  });

  const status = (extra: Record<string, unknown> = {}, account: Record<string, unknown> = {}) => ({
    uri: "https://a.example/users/ada/statuses/1", url: "https://a.example/@ada/1", created_at: "2026-12-23T16:00:00Z", visibility: "public",
    sensitive: false, spoiler_text: "", in_reply_to_id: null, reblog: null, favourites_count: 40, reblogs_count: 10, content: "<p>Hi</p>", tags: [{ name: "Art" }],
    account: { uri: "https://a.example/users/ada", discoverable: true, ...account }, ...extra,
  });

  it("takes public first posts without a warning", () => {
    expect(parseTrendPosts([status({ replies_count: 7, quotes_count: 2, language: "en", card: { title: "Tides explained" } })])).toEqual([expect.objectContaining({ uri: "https://a.example/users/ada/statuses/1", actorUri: "https://a.example/users/ada", shares: 50, talk: 9, tags: ["art"], langs: ["en"], text: expect.stringMatching(/Hi\s+Tides explained$/u) })]);
    expect(parseTrendPosts([
      status({ sensitive: true }), status({ spoiler_text: "CW" }), status({ in_reply_to_id: "3" }), status({ visibility: "unlisted" }), status({ uri: "http://a.example/1" }),
      status({}, { discoverable: false }), status({}, { limited: true }), status({}, { uri: undefined }), null,
    ])).toEqual([]);
    expect(parseTrendPosts({ error: "no" })).toEqual([]);
  });

  it("never adds up what several servers count, skips blocked ones, and does without one that fails", async () => {
    const getJson = vi.fn(async (url: string) => {
      if (url.includes("down.example")) throw new Error("HTTP 401");
      const people = url.includes("big.example") ? 500 : 80;
      return [{ name: "eclipse", history: [day(0, people), day(2, people / 10)] }];
    });
    const trends = new FediverseTrends({ servers: ["small.example", "big.example", "down.example", "bad.example"], getJson, isDomainBlocked: async (host) => host === "bad.example", now: () => NOW });
    expect(await trends.tags()).toEqual([{ tag: "eclipse", people: 500, usual: 50 }]);
    expect(getJson.mock.calls.map(([url]) => new URL(url).host)).not.toContain("bad.example");
  });

  it("takes its servers from the environment", () => {
    expect(trendServers({})).toEqual([]);
    expect(trendServers({ DISCOVERY_FEDIVERSE_TRENDS_SERVERS: "off" })).toEqual([]);
    expect(trendServers({ DISCOVERY_FEDIVERSE_TRENDS_SERVERS: " A.example, a.example" })).toEqual(["a.example"]);
    expect(() => trendServers({ DISCOVERY_FEDIVERSE_TRENDS_SERVERS: "https://a.example/x" })).toThrow();
  });
});

describe("both networks in one order", () => {
  it("goes by place in each network, and first what does well on both", () => {
    expect(rankTogether(["a1", "both", "a2"], ["t1", "t2", "both"])).toEqual(["both", "a1", "t1", "t2", "a2"]);
  });

  it("knows one topic by its spellings", () => {
    expect(new Set(["#StormAda", "storm_ada", "Störm Ada"].map(topicKey)).size).toBe(1);
    // Marks that change the letter in other scripts stay.
    expect(topicKey("が")).not.toBe(topicKey("か"));
  });

  it("shows someone bridged to the other network once, as themselves", () => {
    const ada = { actorUri: "https://a.example/users/ada_l", did: null, handle: "@ada_l@a.example" };
    const adaCopy = { actorUri: null, did: did("a"), handle: "ada-l.a.example.ap.brid.gy" };
    const bob = { actorUri: null, did: did("b"), handle: "bob.example" };
    const bobCopy = { actorUri: `https://bsky.brid.gy/ap/${did("b")}`, did: null, handle: "@bob.example@bsky.brid.gy" };
    // Not the bridge's domain: a different person.
    const fake = { actorUri: `https://evil.example/ap/${did("b")}`, did: null, handle: "@bob.example@evil.example" };
    expect(onePerPerson([adaCopy, bob, ada, bobCopy, fake])).toEqual([ada, bob, fake]);
    expect(onePerPerson([{ ...adaCopy, exact: true }, ada])).toEqual([{ ...adaCopy, exact: true }]);
  });

  it("has a category for every onboarding hashtag, and says none when unsure", () => {
    expect(DEFAULT_TOPIC_TAGS.filter((tag) => categoryOf([tag]) === null)).toEqual([]);
    const all = CATEGORIES.flatMap((category) => CATEGORY_TAGS[category].split(/\s+/u));
    expect(all.length).toBe(new Set(all).size);
    expect(categoryOf(["nba", "music"])).toBeNull();
    expect(categoryOf([["nba", 5], ["music", 2]])).toBe("sports");
    expect(categoryOfText("The NBA and NFL both play on Christmas")).toBe("sports");
    expect(categoryOfText("I had an apple")).toBeNull();
  });
});

describe("a kept list", () => {
  it("answers at once with the last one while it builds the next, once", async () => {
    let now = 0;
    let built = 0;
    const build = vi.fn(async () => ({ value: ++built, complete: true }));
    const list = new KeptList({ cache: memoryCache(), key: "k", freshMs: 10, keepSeconds: 60, build, now: () => now });
    expect(await Promise.all([list.get(), list.get()])).toEqual([1, 1]);
    now = 20;
    expect(await list.get()).toBe(1);
    await vi.waitFor(async () => expect(await list.get()).toBe(2));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("keeps an answer with something missing for a minute, unless a whole one from the last hour is there", async () => {
    let now = 0;
    let answer = { value: "part 1", complete: false };
    const build = vi.fn(async () => answer);
    const options = { cache: memoryCache(), key: "k", freshMs: 600_000, keepSeconds: 60, build, now: () => now };
    const list = new KeptList({ ...options, keepPart: (value) => value !== "" });
    expect(await list.get()).toBe("part 1");
    expect(await list.get()).toBe("part 1");
    expect(build).toHaveBeenCalledTimes(1);

    now = 60_000;
    answer = { value: "whole", complete: true };
    expect(await list.get()).toBe("part 1");
    await vi.waitFor(async () => expect(await list.get()).toBe("whole"));

    now += 600_000;
    answer = { value: "part 2", complete: false };
    expect(await list.get()).toBe("whole");
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(3));
    expect(await list.get()).toBe("whole");

    now += 3_600_000;
    await list.get();
    await vi.waitFor(async () => expect(await list.get()).toBe("part 2"));

    // Too little to show is never kept, and without keepPart no part is.
    answer = { value: "", complete: false };
    const empty = new KeptList({ ...options, cache: memoryCache(), keepPart: (value) => value !== "" });
    await empty.get();
    build.mockClear();
    await empty.get();
    expect(build).toHaveBeenCalledTimes(1);
  });
});

describe("popular posts", () => {
  const ap = (name: string, shares: number, hoursAgo = 2, extra: Partial<FediversePost> = {}): FediversePost => ({
    uri: `https://a.example/${name}/1`, url: `https://a.example/@${name}/1`, actorUri: `https://a.example/${name}`, createdAt: NOW - hoursAgo * HOUR, shares, talk: 0, tags: [], langs: [], text: "", ...extra,
  });
  const view = (uri: string, likeCount: number, extra: Record<string, unknown> = {}, record: Record<string, unknown> = {}, author: Record<string, unknown> = {}) => ({
    uri, likeCount, repostCount: 0, labels: [], author: { did: uri.split("/")[2], handle: "x.example", labels: [], ...author },
    record: { text: "", createdAt: new Date(NOW - 2 * HOUR).toISOString(), ...record }, ...extra,
  });
  const setup = (options: { served?: FediversePost[]; views?: any[]; hits?: any[]; refuse?: string[]; blocked?: string[]; topics?: any; own?: Record<string, any>; reactedTo?: string[]; logger?: any; budgetMs?: number; copies?: Record<string, string>; byOurs?: Record<string, number>; shared?: (atUri: string, apUri: string) => Promise<any> }) => {
    const views = options.views ?? [];
    const appView = vi.fn(async (_method: string, params: Record<string, string | string[]>) => ({ posts: views.filter((v) => params["uris"]!.includes(v.uri)) }));
    const check = vi.fn(async (id: string, _options?: { ours?: boolean }) => (options.refuse?.includes(id) ? { ok: false, reason: "opt_out_tag" } : { ok: true, account: {} }) as any);
    // Like the index: by stated likes, or by address.
    const search = vi.fn(async ({ body }: { index: string; body: Record<string, any> }) => {
      const uris = body["query"].bool.filter.find((f: any) => f.terms)?.terms["ap.objectUri"];
      const hits = (options.hits ?? []).filter((doc) => uris ? uris.includes(doc.ap.objectUri) : (doc.engagement?.likeCount ?? 0) >= 5);
      return { body: { hits: { hits: hits.map((_source) => ({ _source })) } } };
    });
    const read = vi.fn(async ({ url }: { url: string }) => options.own?.[url]
      ? { ok: true as const, body: options.own[url], finalUrl: url } : { ok: false as const, status: options.own?.[url] === null ? 502 : 404, reason: "remote-status" });
    const bring = vi.fn(async () => undefined);
    const cache = memoryCache();
    const popular = new PopularPosts({
      content: { search }, cache, consent: { checkActor: check, checkDid: (id: string) => check(id) }, appView, bring, now: () => NOW,
      fediverse: { posts: async () => options.served ?? [] },
      relayPosts: { top: async () => views.filter((v) => !Object.values(options.copies ?? {}).includes(v.uri)).map((v) => ({ uri: v.uri, people: v.likeCount })) },
      screen: { isDomainBlocked: async (host) => options.blocked?.includes(host) ?? false },
      topics: options.topics,
      reacted: { posts: { top: async () => options.reactedTo ?? Object.keys(options.own ?? {}), byOurs: async () => new Map(Object.entries(options.byOurs ?? {})) }, ap: { fetch: read } },
      bridgedCopies: { getCopy: async ({ id }) => options.copies?.[id] ? { protocol: "at", uri: options.copies[id] } : null },
      bridgedReactions: options.shared ? { read: options.shared } : null,
      logger: options.logger,
      budgetMs: options.budgetMs,
    });
    return { popular, appView, bring, search, cache, check, read };
  };

  it("alternates the networks by place, sorts into categories, and has the posts read", async () => {
    const [big, bigger] = [atUri(did("a"), 2, 1), atUri(did("b"), 2, 2)];
    const { popular, bring, cache } = setup({
      served: [ap("ada", 60, 2, { tags: ["caturday"] }), ap("ben", 20)],
      views: [view(big, 20_000), view(bigger, 90_000, {}, { text: "NBA and NFL tonight" })],
      hits: [{ ap: { objectUri: "https://c.example/1" }, author: { apUri: "https://c.example/u" }, createdAt: new Date(NOW - HOUR).toISOString(), engagement: { likeCount: 200, repostCount: 5 }, tags: ["linux"], text: "" }],
    });
    const posts = await popular.list(10);
    expect(posts.map((p) => [p.uri, p.category])).toEqual([
      ["https://c.example/1", "tech"], [bigger, "sports"], ["https://a.example/ada/1", "nature"], [big, null], ["https://a.example/ben/1", null],
    ]);
    expect((await popular.list(10, "sports")).map((p) => p.uri)).toEqual([bigger]);
    await vi.waitFor(() => expect(bring).toHaveBeenCalledTimes(5));
    expect(bring).toHaveBeenCalledWith({ protocol: "at", uri: bigger });
    expect(cache.store.size).toBe(1);
  });

  it("shows what the topic model found out as soon as it has, before a post's words but never before its hashtags", async () => {
    const [tagged, worded, open] = ["ada", "ben", "cat"].map((name) => `https://a.example/${name}/1`) as [string, string, string];
    const found = new Map<string, string>();
    const topics = { known: vi.fn(async (keys: string[]) => keys.map((key) => found.get(key) ?? null)), sort: vi.fn(async () => []) };
    const { popular } = setup({ topics, served: [ap("ada", 60, 2, { tags: ["caturday"] }), ap("ben", 40, 2, { text: "NBA and NFL tonight" }), ap("cat", 20, 2, { text: "We won in the last minute" })] });
    const shown = async () => (await popular.list(10)).map((p) => [p.uri, p.category]);
    expect(await shown()).toEqual([[tagged, "nature"], [worded, "sports"], [open, null]]);
    expect(topics.sort).toHaveBeenCalledExactlyOnceWith([{ key: worded, text: "NBA and NFL tonight", picture: null }, { key: open, text: "We won in the last minute", picture: null }]);
    found.set(tagged, "tech").set(worded, "business").set(open, "sports");
    expect(await shown()).toEqual([[tagged, "nature"], [worded, "business"], [open, "sports"]]);
    expect((await popular.list(10, "sports")).map((p) => Object.keys(p))).toEqual([["protocol", "uri", "author", "createdAt", "category", "networks", "langs"]]);
  });

  it("tells the topic model of a post's first picture, or its video's still", async () => {
    const url = "https://cdn.example/thumb.jpg";
    const embeds = [
      { images: [{ thumb: url, alt: "A heron" }, { thumb: "https://cdn.example/second.jpg" }] },
      { thumbnail: url },
      { media: { images: [{ thumb: url, alt: "" }] }, record: {} },
      { external: { uri: "https://a.example", thumb: "https://cdn.example/link.jpg" } },
    ];
    const uris = embeds.map((_, i) => atUri(did("abcd"[i]!), 2, i + 1));
    const topics = { known: async (keys: string[]) => keys.map(() => null), sort: vi.fn(async (_items: { key: string; picture?: unknown }[]) => []) };
    const { popular } = setup({ topics, views: uris.map((uri, i) => view(uri, 100 - i, { embed: embeds[i] }, { text: "So good" })) });
    await popular.list(10);
    expect(new Map(topics.sort.mock.calls[0]![0].map(({ key, picture }) => [key, picture]))).toEqual(new Map<string, unknown>([
      [uris[0]!, { url, description: "A heron" }], [uris[1]!, { url, description: "" }], [uris[2]!, { url, description: "" }], [uris[3]!, null],
    ]));
    const attached = (media_attachments: unknown[]) => parseTrendPosts([{
      uri: "https://a.example/1", created_at: new Date(NOW).toISOString(), visibility: "public", sensitive: false, account: { uri: "https://a.example/ada" }, media_attachments,
    }])[0]!.picture;
    expect(attached([{ type: "audio", preview_url: url }, { type: "video", preview_url: url, description: "A race" }])).toEqual({ url, description: "A race" });
    expect(attached([{ type: "image", preview_url: "http://cdn.example/a.jpg" }])).toBeNull();
  });

  it("shows a bridged post once, as the original, with what it collected on both", async () => {
    const native = atUri(did("a"), 2);
    const copyOfAda = atUri(did("c"), 2, 3);
    const { popular } = setup({
      served: [ap("ada", 60), ap("copy", 30, 2, { uri: `https://bsky.brid.gy/convert/ap/${native}`, actorUri: `https://bsky.brid.gy/ap/${did("a")}` })],
      views: [view(native, 100), view(copyOfAda, 500, {}, { bridgyOriginalUrl: "https://a.example/@ada/1" }, { handle: "ada.a.example.ap.brid.gy" })],
    });
    expect((await popular.list(10)).map((p) => [p.uri, p.networks])).toEqual([["https://a.example/ada/1", ["ap", "at"]], [native, ["ap", "at"]]]);
  });

  it("adds up what a post and its copy collected, and counts our own accounts, who react on both, once", async () => {
    expect(onBothNetworks({ shares: 60, talk: 2 }, { shares: 40, talk: 3 }, { shares: 5, talk: 1 })).toEqual({ shares: 95, talk: 4 });
    // The index already added the copy's counts: they aren't added again.
    expect(onBothNetworks({ shares: 100, talk: 0, alone: { shares: 60, talk: 0 } }, { shares: 40, talk: 0 }, { shares: 5, talk: 0 })).toEqual({ shares: 95, talk: 0 });
    // Reactions seen here that were taken back since never make it less than one network counts.
    expect(onBothNetworks({ shares: 3, talk: 0 }, { shares: 2, talk: 0 }, { shares: 9, talk: 0 })).toEqual({ shares: 3, talk: 0 });

    // A copy too small to be found by itself, on a post whose web address nobody gave: 60 and 40 come before 97, 60 and 35 after it.
    const copy = atUri(did("c"), 2, 3);
    const options = {
      served: [ap("high", 97), ap("low", 90)], copies: { "https://c.example/1": copy },
      hits: [{ ap: { objectUri: "https://c.example/1" }, author: { apUri: "https://c.example/u" }, createdAt: new Date(NOW - 2 * HOUR).toISOString(),
        engagement: { likeCount: 60 }, text: "" }],
      views: [view(copy, 40, {}, { bridgyOriginalUrl: "https://c.example/@u/1" }, { handle: "u.c.example.ap.brid.gy" })],
    };
    const order = async (more: object) => (await setup({ ...options, ...more }).popular.list(10)).map((p) => p.uri);
    expect(await order({})).toEqual(["https://c.example/1", "https://a.example/high/1", "https://a.example/low/1"]);
    expect(await order({ byOurs: { "https://c.example/1": 5 } })).toEqual(["https://a.example/high/1", "https://c.example/1", "https://a.example/low/1"]);
  });

  it("counts those whose likes Bridgy carried over once, whichever way the post was copied", async () => {
    const [copy, native] = [atUri(did("c"), 2, 3), atUri(did("n"), 2, 4)];
    const copyOfNative = `https://bsky.brid.gy/convert/ap/${native}`;
    const options = {
      served: [ap("high", 97), ap("low", 90), ap("both", 60), ap("copy", 50, 2, { uri: copyOfNative, actorUri: `https://bsky.brid.gy/ap/${did("n")}` })],
      copies: { "https://a.example/both/1": copy },
      views: [view(copy, 40, {}, {}, { handle: "both.a.example.ap.brid.gy" }), view(native, 60), view(atUri(did("m"), 2, 5), 100)],
    };
    const order = async (shared?: (at: string, ap: string) => Promise<any>, more = {}) => (await setup({ ...options, ...more, shared }).popular.list(10)).map((p) => p.uri.split("/")[p.protocol === "ap" ? 3 : 2]);
    expect(await order()).toEqual(["both", did("n"), "high", did("m"), "low"]);
    const read = vi.fn(async (_at: string, _ap: string) => ({ likes: 6, shares: 5, replies: 0 }));
    expect(await order(read)).toEqual(["high", did("m"), "low", did("n"), "both"]);
    expect(read.mock.calls).toEqual(expect.arrayContaining([[copy, "https://a.example/both/1"], [native, copyOfNative]]));
    // One that can't be read, or not in time, leaves the counts added up.
    expect(await order(async () => ({ likes: null, shares: null, replies: null }))).toEqual(["both", did("n"), "high", did("m"), "low"]);
    expect(await order(() => new Promise(() => undefined), { budgetMs: 200 })).toEqual(["both", did("n"), "high", did("m"), "low"]);
  });

  it("holds back a post whose copy has a label, or whose copy's labels can't be read", async () => {
    const copy = atUri(did("c"), 2, 3);
    const options = { served: [ap("ada", 60), ap("ben", 20)], copies: { "https://a.example/ada/1": copy } };
    const labelled = setup({ ...options, views: [view(copy, 5, { labels: [{ val: "porn" }] }, { bridgyOriginalUrl: "https://a.example/@ada/1" }, { handle: "ada.a.example.ap.brid.gy" })] });
    expect((await labelled.popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ben/1"]);
    const down = setup(options);
    down.appView.mockRejectedValue(new Error("503"));
    expect((await down.popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ben/1"]);
  });

  describe("made on a Pod here", () => {
    const POD = "https://pod.example";
    const people = (n: number, host = POD) => Array.from({ length: n }, (_, i) => `${host}/person${i}`);
    /** A post as a Pod serves it: its likes and boosts are collections of their own, made when the first comes in. */
    const pod = (name: string, reactions: { likes?: string[]; shares?: string[]; replies?: string[] }) => {
      const uri = `${POD}/${name}/data/1`;
      const own: Record<string, any> = { [uri]: { id: uri, type: "Note" } };
      for (const [kind, items] of Object.entries(reactions)) {
        own[uri][kind] = `${uri}/${kind}`;
        own[`${uri}/${kind}`] = { id: `${uri}/${kind}`, type: "Collection", items: items.length === 1 ? items[0] : items, totalItems: items.length };
      }
      const hit = (extra: Record<string, unknown> = {}) => ({
        ap: { objectUri: uri }, author: { apUri: `${POD}/${name}` }, sourceKind: "local", createdAt: new Date(NOW - HOUR).toISOString(),
        engagement: { likeCount: 0, repostCount: 0, replyCount: 0 }, text: "", ...extra,
      });
      return { uri, own, hit };
    };

    it("counts with the likes and boosts it has now, on the same terms as any other", async () => {
      const [liked, few] = [pod("ana", { likes: people(40), shares: people(5, "https://m.example"), replies: people(3) }), pod("bo", { likes: people(4) })];
      const info = vi.fn();
      const { popular, check } = setup({
        served: [ap("ada", 60, 1), ap("ben", 20, 1)], own: { ...liked.own, ...few.own }, hits: [liked.hit(), few.hit()], logger: { info, warn: vi.fn() },
      });
      expect((await popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/1", liked.uri, "https://a.example/ben/1"]);
      expect(check).toHaveBeenCalledWith(`${POD}/ana`, { ours: true });
      expect(check).toHaveBeenCalledWith("https://a.example/ada", {});
      expect(info).toHaveBeenCalledWith("discovery: popular posts built", { ap: 3, at: 0, ours: 1, reactedTo: 2, countsRead: 2 });
    });

    it("shows only what the public index has, and asks for nothing when nobody reacted", async () => {
      const hidden = pod("ana", { likes: people(40) });
      const { popular, read } = setup({ served: [ap("ada", 60)], own: hidden.own, hits: [] });
      expect((await popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/1"]);
      expect(read).not.toHaveBeenCalled();
      const quiet = setup({ served: [ap("ada", 60)], hits: [] });
      await quiet.popular.list(10);
      expect(quiet.search).toHaveBeenCalledTimes(1);
    });

    it("is one post when it is on ATProto too, and nobody who reacted on both counts twice", async () => {
      const post = pod("ana", { likes: [...people(3), ...people(2, "https://m.example")] });
      const other = atUri(did("a"), 1);
      const both = setup({ own: post.own, hits: [post.hit({ at: { uri: other } })], views: [view(other, 4, { replyCount: 1 })], served: [ap("six", 7, 1), ap("five", 5, 1)] });
      // 4 on ATProto, where our 3 may be among them, and 2 of other servers: 6 and a reply. Never 9.
      expect((await both.popular.list(10)).map((p) => [p.uri, p.networks])).toEqual([["https://a.example/six/1", ["ap"]], [post.uri, ["ap", "at"]], ["https://a.example/five/1", ["ap"]]]);

      const labelled = setup({ own: post.own, hits: [post.hit({ at: { uri: other } })], views: [view(other, 4, { labels: [{ val: "porn" }] })] });
      expect(await labelled.popular.list(10)).toEqual([]);
      // Someone else's ATProto post that has a fediverse copy is still ranked on ATProto.
      const theirs = setup({ own: post.own, hits: [post.hit({ at: { uri: other }, sourceKind: "remote" })], views: [view(other, 90)] });
      expect((await theirs.popular.list(10)).map((p) => p.uri)).toEqual([other]);
    });

    it("counts a post of an app on another Pod server that people here reacted to", async () => {
      const post = pod("ana", { likes: people(9) });
      const { popular, check } = setup({ own: post.own, hits: [post.hit({ sourceKind: "remote" })] });
      expect((await popular.list(10)).map((p) => p.uri)).toEqual([post.uri]);
      expect(check).toHaveBeenCalledWith(`${POD}/ana`, {});
    });

    it("is held back when the AppView can't say whether it has a label, and kept when the AppView doesn't have it", async () => {
      const post = pod("ana", { likes: people(9) });
      const options = { own: post.own, hits: [post.hit({ at: { uri: atUri(did("a"), 1) } })], served: [ap("ada", 60)] };
      const down = setup(options);
      down.appView.mockRejectedValue(new Error("503"));
      expect((await down.popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/1"]);
      expect(down.cache.store.size).toBe(0);
      expect((await setup(options).popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/1", post.uri]);
    });

    it("doesn't hold up the rest when its Pod is slow", async () => {
      const post = pod("ana", { likes: people(9) });
      const { popular, read } = setup({ served: [ap("ada", 60)], own: post.own, hits: [post.hit()], budgetMs: 40 });
      read.mockReturnValue(new Promise(() => undefined) as never);
      expect((await popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/1"]);
    });

    it("isn't left out for long when its Pod didn't answer", async () => {
      const post = pod("ana", { likes: people(9) });
      const { popular, cache } = setup({ served: [ap("ada", 60)], own: { ...post.own, [`${post.uri}/likes`]: null }, hits: [post.hit()] });
      expect((await popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/1"]);
      expect(cache.store.size).toBe(0);
    });
  });

  it("takes a claim to be bridged only from the bridge", async () => {
    const claims = atUri(did("d"), 2);
    const { popular } = setup({ served: [ap("ada", 60)], views: [view(claims, 500, {}, { bridgyOriginalUrl: "https://a.example/@ada/1" }, { handle: "evil.example" })] });
    expect(await popular.list(10)).toHaveLength(2);
  });

  it("leaves out labelled posts and authors, replies, old posts, people who opted out and blocked servers", async () => {
    const uri = (letter: string, hours = 2) => atUri(did(letter), hours);
    const { popular } = setup({
      served: [ap("ada", 60), ap("optedout", 70), ap("old", 9000, 40), ap("blocked", 900, 1, { uri: "https://bad.example/1", actorUri: "https://bad.example/u" })],
      views: [
        view(uri("a"), 9, { labels: [{ val: "porn" }] }), view(uri("b"), 9, {}, {}, { labels: [{ val: "!no-unauthenticated" }] }), view(uri("c"), 9, {}, { reply: {} }),
        view(uri("d"), 9, {}, { labels: { values: [{ val: "nudity" }] } }), view(uri("e"), 9, {}, { createdAt: new Date(NOW - 50 * HOUR).toISOString() }),
        view(uri("f"), 9, { labels: [{ val: "porn", neg: true }] }),
      ],
      hits: [{ ap: { objectUri: "https://c.example/1" }, author: { apUri: "https://c.example/u" }, createdAt: new Date(NOW - HOUR).toISOString(), engagement: { likeCount: 200 }, sourceSafety: { contentWarning: "x" } }],
      refuse: ["https://a.example/optedout"], blocked: ["bad.example"],
    });
    expect((await popular.list(10)).map((p) => p.uri)).toEqual([uri("f"), "https://a.example/ada/1"]);
  });

  it("does with one network when the other doesn't answer, and doesn't keep that", async () => {
    const { popular, appView, cache } = setup({ served: [ap("ada", 60)], views: [view(atUri(did("a"), 2), 9)] });
    appView.mockRejectedValueOnce(new Error("HTTP 502"));
    expect((await popular.list(10)).map((p) => p.protocol)).toEqual(["ap"]);
    expect(cache.store.size).toBe(0);
    expect(await popular.list(10)).toHaveLength(2);
  });

  it("weighs people against age, and keeps one post per author", async () => {
    expect(heat(100, NOW - 3 * HOUR, NOW)).toBeCloseTo(heat(49.5, NOW, NOW), 5);
    const { popular } = setup({ served: [ap("ada", 60), ap("ada", 90, 1, { uri: "https://a.example/ada/2" })] });
    expect((await popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/2"]);
  });

  it("lets replies and quotes add to a post, never carry it", async () => {
    expect(reach({ shares: 400, talk: 0 })).toBe(400);
    expect(reach({ shares: 400, talk: 100 })).toBe(500);
    // An argument: hundreds of replies, hardly a like.
    expect(reach({ shares: 20, talk: 900 })).toBe(40);
    const [quiet, talked, fight] = [atUri(did("a"), 2), atUri(did("b"), 2), atUri(did("c"), 2)];
    const { popular } = setup({ views: [view(fight, 30, { replyCount: 2000 }), view(quiet, 400), view(talked, 300, { replyCount: 90, quoteCount: 60 })] });
    expect((await popular.list(10)).map((p) => p.uri)).toEqual([talked, quiet, fight]);
  });

  it("puts the reader's languages first, and holds back nothing it isn't sure of", async () => {
    const [ja, en, unsure] = [atUri(did("a"), 2), atUri(did("b"), 2), atUri(did("c"), 2)];
    const { popular } = setup({ views: [
      view(ja, 900, {}, { langs: ["ja"] }), view(unsure, 500, {}, { text: "lol" }),
      view(en, 100, {}, { text: "The museum opens its new exhibition about deep sea exploration tomorrow morning" }),
    ] });
    expect((await popular.list(10)).map((p) => [p.uri, p.langs])).toEqual([[ja, ["ja"]], [unsure, []], [en, ["en"]]]);
    expect((await popular.list(10, null, ["en"])).map((p) => p.uri)).toEqual([unsure, en, ja]);
    expect((await popular.list(1, null, ["en"])).map((p) => p.uri)).toEqual([unsure]);
  });

  it("sorts a post by the title of the page it links to", async () => {
    const uri = atUri(did("a"), 2);
    const { popular } = setup({ views: [view(uri, 90, {}, { text: "Finally!", embed: { $type: "app.bsky.embed.external", external: { uri: "https://a.example", title: "NBA and NFL set Christmas schedule" } } })] });
    expect((await popular.list(10))[0]!.category).toBe("sports");
  });
});

describe("languages", () => {
  it("reads codes safely", () => {
    expect(languageCodes(["pt-BR", "PT", "nb", "zh-Hant-TW", "und", "", 4, "not a language"])).toEqual(["pt", "no", "zh"]);
    expect(languageCodes("en")).toEqual([]);
  });

  it("names a language only when the text is clear about it", async () => {
    expect(await detectLanguage("Das Museum eröffnet morgen früh seine neue Ausstellung über die Tiefsee")).toBe("de");
    for (const unclear of ["", "lol", "https://a.example/wiadomosci/polska #news @someone.example", "🎉🎉🎉"]) expect(await detectLanguage(unclear)).toBeNull();
  });

  it("keeps a topic's main languages, and the order within each group", () => {
    expect(mainLanguages([["en", 50], ["en-GB", 10], ["ja", 30], ["de", 5]])).toEqual(["en", "ja"]);
    const items = [{ id: 1, langs: ["ja"] }, { id: 2, langs: [] }, { id: 3, langs: ["ja", "en"] }, { id: 4, langs: ["en"] }];
    expect(readersFirst(items, ["en"]).map((item) => item.id)).toEqual([2, 3, 4, 1]);
    expect(readersFirst(items, [])).toEqual(items);
  });
});
