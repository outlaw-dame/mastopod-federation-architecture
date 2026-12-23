import { describe, expect, it, vi } from "vitest";
import { encode } from "@ipld/dag-cbor";
import type { DiscoveryCache } from "./AccountConsent.js";
import { CATEGORIES, CATEGORY_TAGS, categoryOf, categoryOfText } from "./Categories.js";
import { onePerPerson, rankTogether, topicKey } from "./CrossNetwork.js";
import { FediverseTrends, type FediversePost, parseTrendPosts, parseTrendTags, trendServers } from "./FediverseTrends.js";
import { KeptList } from "./KeptList.js";
import { heat, PopularPosts } from "./PopularPosts.js";
import { hasEngagementCreateOp, RelayPostCounts, subjectsInBlocks, writtenAt } from "./RelayPostCounts.js";
import { RelayTagCounts } from "./RelayTagCounts.js";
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
    expect(hasEngagementCreateOp([{ action: "delete", path: "app.bsky.feed.like/3k" }, { action: "create", path: "app.bsky.feed.post/3k" }, null])).toBe(false);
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
    expect(parseTrendPosts([status()])).toEqual([expect.objectContaining({ uri: "https://a.example/users/ada/statuses/1", actorUri: "https://a.example/users/ada", engagement: 50, tags: ["art"] })]);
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
    expect(trendServers({}).length).toBeGreaterThan(1);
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
});

describe("popular posts", () => {
  const ap = (name: string, engagement: number, hoursAgo = 2, extra: Partial<FediversePost> = {}): FediversePost => ({
    uri: `https://a.example/${name}/1`, url: `https://a.example/@${name}/1`, actorUri: `https://a.example/${name}`, createdAt: NOW - hoursAgo * HOUR, engagement, tags: [], text: "", ...extra,
  });
  const view = (uri: string, likeCount: number, extra: Record<string, unknown> = {}, record: Record<string, unknown> = {}, author: Record<string, unknown> = {}) => ({
    uri, likeCount, repostCount: 0, labels: [], author: { did: uri.split("/")[2], handle: "x.example", labels: [], ...author },
    record: { text: "", createdAt: new Date(NOW - 2 * HOUR).toISOString(), ...record }, ...extra,
  });
  const setup = (options: { served?: FediversePost[]; views?: any[]; hits?: any[]; refuse?: string[]; blocked?: string[] }) => {
    const views = options.views ?? [];
    const appView = vi.fn(async (_method: string, params: Record<string, string | string[]>) => ({ posts: views.filter((v) => params["uris"]!.includes(v.uri)) }));
    const check = async (id: string) => (options.refuse?.includes(id) ? { ok: false, reason: "opt_out_tag" } : { ok: true, account: {} }) as any;
    const search = vi.fn(async (_params: { index: string; body: Record<string, any> }) => ({ body: { hits: { hits: (options.hits ?? []).map((_source) => ({ _source })) } } }));
    const bring = vi.fn(async () => undefined);
    const cache = memoryCache();
    const popular = new PopularPosts({
      content: { search }, cache, consent: { checkActor: check, checkDid: check }, appView, bring, now: () => NOW,
      fediverse: { posts: async () => options.served ?? [] },
      relayPosts: { top: async () => views.map((v) => ({ uri: v.uri, people: v.likeCount })) },
      screen: { isDomainBlocked: async (host) => options.blocked?.includes(host) ?? false },
    });
    return { popular, appView, bring, search, cache };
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

  it("shows a bridged post once, as the original, with what it collected on both", async () => {
    const native = atUri(did("a"), 2);
    const copyOfAda = atUri(did("c"), 2, 3);
    const { popular } = setup({
      served: [ap("ada", 60), ap("copy", 30, 2, { uri: `https://bsky.brid.gy/convert/ap/${native}`, actorUri: `https://bsky.brid.gy/ap/${did("a")}` })],
      views: [view(native, 100), view(copyOfAda, 500, {}, { bridgyOriginalUrl: "https://a.example/@ada/1" }, { handle: "ada.a.example.ap.brid.gy" })],
    });
    expect((await popular.list(10)).map((p) => [p.uri, p.networks])).toEqual([["https://a.example/ada/1", ["ap", "at"]], [native, ["ap", "at"]]]);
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
    expect(heat(100, NOW - 6 * HOUR, NOW)).toBeCloseTo(heat(49.5, NOW, NOW), 5);
    const { popular } = setup({ served: [ap("ada", 60), ap("ada", 90, 1, { uri: "https://a.example/ada/2" })] });
    expect((await popular.list(10)).map((p) => p.uri)).toEqual(["https://a.example/ada/2"]);
  });
});
