import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import type { DiscoveryCache } from "./AccountConsent.js";
import { FeedDirectory, feedCategory, feedFromView, healthOf } from "./FeedDirectory.js";
import { FeedPosts } from "./FeedPosts.js";
import { OwnFeeds } from "./OwnFeeds.js";
import { feedsInBlocks, RelayFeedCounts } from "./RelayFeedCounts.js";
import { registerDiscoveryRoutes } from "./routes.js";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const HOUR = 3_600_000;
const did = (name: string) => `did:plc:${name.padEnd(24, "a")}`;
const feedUri = (name: string, maker = "maker") => `at://${did(maker)}/app.bsky.feed.generator/${name}`;
const postUri = (name: string, author = "author") => `at://${did(author)}/app.bsky.feed.post/${name}`;
const view = (name: string, extra: Record<string, unknown> = {}, maker = "maker") => ({
  uri: feedUri(name, maker), did: "did:web:feeds.example", displayName: name, description: "", likeCount: 100,
  creator: { did: did(maker), handle: `${maker}.example`, displayName: "Maker" }, ...extra,
});
const entry = (name: string, ageHours = 1, pinned = false) => ({
  post: { uri: postUri(name), indexedAt: new Date(NOW - ageHours * HOUR).toISOString() },
  ...(pinned ? { reason: { $type: "app.bsky.feed.defs#reasonPin" } } : {}),
});

function memory() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => { store.set(key, value); return "OK"; },
    exists: async (key: string) => Number(store.has(key)),
    incr: async (key: string) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
  };
}

/** An AppView with these feeds; `contents` says what each holds, or the status it fails with. */
function appView(feeds: ReturnType<typeof view>[], contents: Record<string, unknown[] | number> = {}) {
  return vi.fn(async (method: string, params: Record<string, string | string[]>): Promise<unknown> => {
    if (method === "app.bsky.unspecced.getPopularFeedGenerators") {
      const query = params["query"] as string | undefined;
      return { feeds: query ? feeds.filter((feed) => feed.displayName.toLowerCase().includes(query)) : feeds.slice(0, 3) };
    }
    if (method === "app.bsky.feed.getFeedGenerators") return { feeds: feeds.filter((feed) => params["feeds"]!.includes(feed.uri)) };
    const held = contents[params["feed"] as string] ?? [entry("one")];
    if (typeof held === "number") throw new Error(`HTTP ${held} from appview.example`);
    return { feed: held, cursor: "next" };
  });
}

describe("what a feed is", () => {
  it("leaves out labelled feeds, marks adult ones, labelled or not, and leaves out views that name another maker", () => {
    expect(feedFromView(view("Birds"))).toMatchObject({ name: "Birds", category: "nature", service: "feeds.example", madeWith: null, likes: 100 });
    expect(feedFromView(view("Hot", { labels: [{ val: "porn" }] }))?.adult).toBe(true);
    expect(feedFromView(view("Hot", { labels: [{ val: "porn" }, { val: "!hide" }] }))).toBeNull();
    expect(feedFromView(view("Hot", { labels: [{ val: "porn", neg: true }] }))?.adult).toBe(false);
    expect(feedFromView(view("BoobSky"))?.adult).toBe(true);
    expect(feedFromView(view("Anime", { description: "NSFW ok" }))?.adult).toBe(true);
    expect(feedFromView(view("GamerTok", { description: "Gamers gaming (No NSFW)" }))?.adult).toBe(false);
    expect(feedFromView(view("GamerTok", { description: "No NSFW? No: porn" }))?.adult).toBe(true);
    expect(feedFromView(view("Birds", { creator: { did: did("other") } }))).toBeNull();
    expect(feedFromView(view("Birds", { uri: "https://x.example" }))).toBeNull();
    expect(feedFromView(view("Middlesex History", { uri: feedUri("history") }))).not.toBeNull();
  });

  it("knows a feed served by this architecture", () => {
    expect(feedFromView(view("Birds"), new Set(["did:web:feeds.example"]))?.madeWith).toBe("paper");
  });

  it("goes by the name, then by two words of the description", () => {
    expect(feedCategory("Game Dev", null)).toBe("gaming");
    expect(feedCategory("Mutuals", "People who like music")).toBeNull();
    expect(feedCategory("For everyone", "Birds and wildlife")).toBe("nature");
  });

  it("tells a living feed from a dead one and from one that asks to sign in", () => {
    expect(healthOf({ feed: [entry("a", 5), entry("b", 2)] }, NOW)).toEqual({ state: "alive", lastPostAt: new Date(NOW - 2 * HOUR).toISOString() });
    expect(healthOf({ feed: [entry("a", 24 * 30)] }, NOW).state).toBe("still");
    expect(healthOf({ feed: [] }, NOW).state).toBe("still");
    expect(healthOf({ feed: [entry("a", 1, true)] }, NOW).state).toBe("personal");
  });
});

describe("the directory", () => {
  const setup = (feeds: ReturnType<typeof view>[], contents: Record<string, unknown[] | number> = {}, extra: Record<string, unknown> = {}) => {
    const reads = appView(feeds, contents);
    const cache = memory();
    return { reads, cache, directory: new FeedDirectory({ cache: cache as unknown as DiscoveryCache, appView: reads, now: () => NOW, ...extra }) };
  };

  it("lists living feeds by likes and by category, without dead, broken or unanswering ones", async () => {
    const feeds = [view("Science", { likeCount: 50 }), view("Gardening", { likeCount: 9000 }), view("Mutuals", { likeCount: 70 }), view("Birds", { likeCount: 20 }), view("Dogs", { likeCount: 3 }), view("Cats")];
    const { directory } = setup(feeds, { [feedUri("Gardening")]: [entry("old", 24 * 90)], [feedUri("Mutuals")]: 401, [feedUri("Cats")]: 502 });
    const lists = await directory.lists(10);
    expect(lists.popular.map((feed) => [feed.name, feed.personal])).toEqual([["Mutuals", true], ["Science", false], ["Birds", false]]);
    expect(lists.categories.map(({ category, feeds: listed }) => [category, listed.map((feed) => feed.name)])).toEqual([["science", ["Science"]], ["nature", ["Birds"]]]);
    expect(lists.popular[1]!.lastPostAt).toBe(new Date(NOW - HOUR).toISOString());
  });

  it("gives feeds for adults only when asked to, in every list, in search and by address", async () => {
    const { directory } = setup(
      [view("Science"), view("nsfw-science", { displayName: "NSFW science" }, "friend"), view("Birds", { labels: [{ val: "porn" }] })], {},
      { relayFeeds: { rising: async () => [{ uri: feedUri("Birds"), people: 9, usual: 1 }] } },
    );
    const names = async (adult?: boolean) => {
      const lists = await directory.lists(10, ["science"], [did("friend")], adult);
      const everywhere = [lists.popular, lists.trending, lists.forTags, lists.byPeople, ...lists.categories.map(({ feeds }) => feeds)].flat();
      return [...new Set(everywhere.map((feed) => feed.name))].sort();
    };
    expect(await names()).toEqual(["Science"]);
    expect(await names(true)).toEqual(["Birds", "NSFW science", "Science"]);
    expect(await names(false)).toEqual(["Science"]);
    expect((await directory.search("birds", 10)).feeds.some((feed) => feed.adult)).toBe(false);
    expect((await directory.search("birds", 10, null, true)).feeds.some((feed) => feed.adult)).toBe(true);
    expect((await directory.search("birds", 10)).adultLeftOut).toBe(true);
    expect((await directory.search("birds", 10, null, true)).adultLeftOut).toBe(false);
    expect(await directory.info([feedUri("Birds")])).toEqual([]);
    expect(await directory.info([feedUri("Birds")], true)).toHaveLength(1);
  });

  it("picks feeds by the reader's hashtags and by the people they follow", async () => {
    const { directory } = setup([view("Science"), view("Birds", {}, "friend"), view("Books", { description: "Science books" })]);
    const lists = await directory.lists(10, ["science"], [did("friend")]);
    expect(lists.forTags.map((feed) => feed.name)).toEqual(["Science"]);
    expect(lists.byPeople.map((feed) => feed.name)).toEqual(["Birds"]);
  });

  it("puts rising feeds under trending with how many people liked them", async () => {
    const rising = vi.fn(async () => [{ uri: feedUri("Cats"), people: 12, usual: 1 }, { uri: feedUri("Dead"), people: 9, usual: 1 }]);
    const { directory } = setup([view("Science"), view("Birds"), view("Books"), view("Cats"), view("Dead")], { [feedUri("Dead")]: [] }, { relayFeeds: { rising } });
    const lists = await directory.lists(10);
    expect(lists.trending.map((feed) => [feed.name, feed.likesToday])).toEqual([["Cats", 12]]);
  });

  it("lists living feeds made with Surf, though few like them on ATProto", async () => {
    const surf = (name: string, extra = {}) => view(name, { did: "did:web:bsky.surf.social", description: "Created with surf.social", likeCount: 5, ...extra });
    const { directory, reads } = setup([view("Science"), view("Birds"), view("Books"), surf("Cinephiles"), surf("Oscars"), surf("Untouched", { likeCount: 0 })], { [feedUri("Oscars")]: [entry("old", 24 * 300)] });
    const answer = reads.getMockImplementation()!;
    reads.mockImplementation(async (method, params) => params["query"] === "surf.social"
      ? (params["cursor"] ? { feeds: [surf("Cinephiles"), view("Impostor", { likeCount: 5 })] } : { feeds: [surf("Oscars"), surf("Untouched", { likeCount: 0 })], cursor: "2" })
      : answer(method, params));
    const lists = await directory.lists(10);
    expect(lists.surf.map((feed) => feed.name)).toEqual(["Cinephiles"]);
    expect(lists.popular.map((feed) => feed.name)).toEqual(["Science", "Birds", "Books", "Cinephiles"]);
  });

  it("isn't built again within minutes because one search failed, but is when the main list did", async () => {
    for (const [fails, builds] of [["jazz", 1], [undefined, 2]] as const) {
      let now = NOW;
      const { directory, reads } = setup([view("Science")], {}, { now: () => now });
      const answer = reads.getMockImplementation()!;
      reads.mockImplementation(async (method, params) => {
        if (method.endsWith("getPopularFeedGenerators") && params["query"] === fails) throw new Error("HTTP 500");
        return answer(method, params);
      });
      const asked = () => reads.mock.calls.filter(([method, params]) => method.endsWith("getPopularFeedGenerators") && params["query"] === "jazz").length;
      await directory.lists(10);
      now += 5 * 60_000;
      await directory.lists(10);
      await directory.warm();
      expect(asked()).toBeGreaterThanOrEqual(builds);
      if (builds === 1) expect(asked()).toBe(1);
    }
  });

  it("answers without waiting for a slow first build, and has it ready next time", async () => {
    const { directory, reads } = setup([view("Science")], {}, { waitMs: 5 });
    const answer = reads.getMockImplementation()!;
    let open = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    reads.mockImplementation(async (...asked) => { await gate; return answer(...asked); });
    expect((await directory.lists(10)).popular).toEqual([]);
    open();
    await directory.warm();
    expect((await directory.lists(10)).popular).toHaveLength(1);
  });

  it("applies this server's blocks as they stand, also to a kept list, search and info", async () => {
    let blocked = false;
    const maker = "did:web:maker.example";
    const feed = view("Science", { uri: `at://${maker}/app.bsky.feed.generator/Science`, creator: { did: maker } });
    const { directory } = setup([feed], {}, { screen: { isDomainBlocked: async (host: string) => blocked && host === "maker.example" } });
    expect((await directory.lists(10)).popular).toHaveLength(1);
    blocked = true;
    expect((await directory.lists(10)).popular).toEqual([]);
    expect((await directory.search("science", 10)).feeds).toEqual([]);
    expect(await directory.info([feed.uri])).toEqual([]);
  });

  it("answers info in the order asked and leaves out what is unknown", async () => {
    const { directory } = setup([view("Science"), view("Birds")]);
    expect((await directory.info([feedUri("Birds"), feedUri("None"), "nonsense", feedUri("Science")])).map((feed) => feed.name)).toEqual(["Birds", "Science"]);
  });
});

describe("the posts of a feed", () => {
  const setup = (held: unknown[] | number, extra: Record<string, unknown> = {}) => {
    const reads = appView([], { [feedUri("f")]: held });
    const bring = vi.fn(async (_post: { protocol: string; uri: string }) => true);
    return { reads, bring, posts: new FeedPosts({ redis: memory(), appView: reads, bring, now: () => NOW, ...extra }) };
  };

  it("keeps the feed's order, takes the posts in, and asks its server once for many readers", async () => {
    const { reads, bring, posts } = setup([entry("b"), entry("a"), entry("b")]);
    const none = { likes: 0, reposts: 0, replies: 0 };
    const answer = { status: "ok", uris: [postUri("b"), postUri("a")], counts: { [postUri("b")]: none, [postUri("a")]: none }, cursor: "next" };
    expect(await Promise.all([posts.open(feedUri("f")), posts.open(feedUri("f"))])).toEqual([answer, answer]);
    expect(await posts.open(feedUri("f"))).toEqual(answer);
    expect(reads).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(bring.mock.calls.map(([post]) => post.uri).sort()).toEqual([postUri("a"), postUri("b")]));
  });

  it("tells how often each post was liked, reposted and answered, and takes nothing that isn't a count", async () => {
    const counted = (name: string, counts: Record<string, unknown>) => ({ post: { ...entry(name).post, ...counts } });
    const { posts } = setup([
      counted("a", { likeCount: 210, repostCount: 12, replyCount: 3 }), counted("b", { likeCount: -4, repostCount: "9", replyCount: 1.5 }),
      { post: { uri: "https://x.example/post", likeCount: 5 } },
    ]);
    expect((await posts.open(feedUri("f"))).counts).toEqual({
      [postUri("a")]: { likes: 210, reposts: 12, replies: 3 }, [postUri("b")]: { likes: 0, reposts: 0, replies: 0 },
    });
  });

  it("counts only posts that were taken in, and stops when the hour is full", async () => {
    const redis = memory();
    const hour = `discovery:feed-posts:hour:v1:${Math.floor(NOW / HOUR)}`;
    const { posts, bring } = setup([entry("a"), entry("b")], { redis });
    bring.mockImplementation(async (post) => post.uri === postUri("a"));
    await posts.open(feedUri("f"));
    await vi.waitFor(() => { expect(bring).toHaveBeenCalledTimes(2); expect(redis.store.get(hour)).toBe("1"); });
    redis.store.set(hour, "6000");
    expect((await posts.open(feedUri("f"), { limit: 5 })).status).toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(bring).toHaveBeenCalledTimes(2);
  });

  it("says when a feed needs its reader, is gone, or doesn't answer", async () => {
    expect((await setup(401).posts.open(feedUri("f"))).status).toBe("sign-in");
    expect((await setup([entry("notice", 1, true)]).posts.open(feedUri("f"))).status).toBe("sign-in");
    expect((await setup(400).posts.open(feedUri("f"))).status).toBe("gone");
    expect((await setup(502).posts.open(feedUri("f"))).status).toBe("unavailable");
    expect((await setup([]).posts.open("at://nonsense")).status).toBe("gone");
  });

  it("names the reader only when told to, and never shares that answer", async () => {
    const readAsViewer = vi.fn(async (webId: string) => ({ feed: [entry(webId.endsWith("ada") ? "ada" : "bo")] }));
    const { reads, posts } = setup(401, { readAsViewer });
    expect((await posts.open(feedUri("f"))).status).toBe("sign-in");
    expect(readAsViewer).not.toHaveBeenCalled();
    expect((await posts.open(feedUri("f"), { viewer: "https://pod.example/ada" })).uris).toEqual([postUri("ada")]);
    expect((await posts.open(feedUri("f"), { viewer: "https://pod.example/bo" })).uris).toEqual([postUri("bo")]);
    expect((await posts.open(feedUri("f"))).status).toBe("sign-in");
    expect(reads).toHaveBeenCalledTimes(2);
    for (const refuses of [async () => null, async () => { throw new Error("HTTP 401 from the AppView"); }]) {
      expect((await setup(401, { readAsViewer: refuses }).posts.open(feedUri("f"), { viewer: "https://pod.example/ada" })).status).toBe("sign-in");
    }
  });
});

describe("feeds people like now", () => {
  const like = (uri: string) => {
    const bytes = Buffer.from(uri);
    return new Uint8Array(Buffer.concat([Buffer.from([0xa1, 0x63]), Buffer.from("uri"), Buffer.from([0x78, bytes.length]), bytes]));
  };

  const valkey = () => {
    const people = new Map<string, Set<string>>();
    const counts = new Map<string, Map<string, number>>();
    return {
      pfadd: async (key: string, ...members: string[]) => { const set = people.get(key) ?? new Set(); members.forEach((m) => set.add(m)); people.set(key, set); return 1; },
      pfcount: async (...keys: string[]) => new Set(keys.flatMap((key) => [...(people.get(key) ?? [])])).size,
      expire: async () => 1,
      zadd: async (key: string, ...args: (string | number)[]) => { const set = counts.get(key) ?? new Map(); for (let i = 0; i < args.length; i += 2) set.set(String(args[i + 1]), Number(args[i])); counts.set(key, set); return 1; },
      zrevrange: async (key: string) => [...(counts.get(key) ?? [])].sort((a, b) => b[1] - a[1]).flatMap(([member, score]) => [member, String(score)]),
    };
  };

  it("finds liked feeds, not liked posts", () => {
    expect(feedsInBlocks(like(feedUri("cats")))).toEqual([feedUri("cats")]);
    expect(feedsInBlocks(like(postUri("x")))).toEqual([]);
  });

  it("ranks by how far a feed is above its usual level, and doesn't count its maker", async () => {
    let now = NOW;
    const redis = valkey();
    const relay = new RelayFeedCounts(redis, { now: () => now });
    const liked = async (name: string, count: number, from: string) => {
      for (let i = 0; i < count; i++) relay.observe(did(`${from}${"bcdefghijklmnopqrstuvwxyz"[i]}`), like(feedUri(name)));
      await relay.flush();
    };
    for (let window = 0; window < 6; window++) { await liked("steady", 10, "s"); now += 12 * HOUR; }
    await liked("steady", 10, "s");
    await liked("new", 6, "n");
    relay.observe(did("maker"), like(feedUri("own")));
    relay.observe(did("maker"), like(feedUri("own")));
    await relay.flush();
    const rising = await relay.rising(10);
    expect(rising[0]).toMatchObject({ uri: feedUri("new"), people: 6 });
    expect(rising.map((feed) => feed.uri)).not.toContain(feedUri("own"));
  });

  it("adds accounts here that follow a feed to those who like it, each person once", async () => {
    const relay = new RelayFeedCounts(valkey(), { now: () => NOW });
    relay.observe(did("b"), like(feedUri("both")));
    relay.observe(did("c"), like(feedUri("both")));
    relay.followed(did("c"), feedUri("both"));
    relay.followed(did("d"), feedUri("both"));
    relay.followed(did("d"), feedUri("both"));
    relay.followed(did("maker"), feedUri("both"));
    relay.followed(did("e"), feedUri("here"));
    relay.followed(did("f"), feedUri("here"));
    relay.followed(did("e"), "at://someone.example/app.bsky.feed.generator/by-handle");
    await relay.flush();
    expect(await relay.rising(10)).toEqual([
      { uri: feedUri("both"), usual: null, people: 3 }, { uri: feedUri("here"), usual: null, people: 2 },
    ]);
  });
});

describe("routes", () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });
  const setup = (suggestions: Record<string, unknown>) => {
    const app = Fastify();
    apps.push(app);
    app.addContentTypeParser(["application/json"], { parseAs: "string" }, (_req, body, done) => done(null, body));
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions } as unknown as Parameters<typeof registerDiscoveryRoutes>[1]);
    return async (path: string, payload: unknown, token = "secret") => (await app.inject({
      method: "POST", url: `/internal/discovery/${path}`, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, payload: JSON.stringify(payload),
    }));
  };

  it("checks what is asked and passes it on", async () => {
    const feeds = { lists: vi.fn(async () => ({ popular: [] })), search: vi.fn(async () => ({ feeds: [], cursor: null })), info: vi.fn(async () => []) };
    const feedPosts = { open: vi.fn(async () => ({ status: "ok", uris: [], cursor: null })) };
    const send = setup({ feeds, feedPosts });
    expect((await send("feeds", {}, "wrong")).statusCode).toBe(401);
    expect((await send("feeds", { tags: ["art"], people: [did("a")], limit: 99 })).statusCode).toBe(200);
    expect(feeds.lists).toHaveBeenCalledWith(30, ["art"], [did("a")], false);
    expect((await send("feeds", { people: ["someone"] })).statusCode).toBe(400);
    expect((await send("search-feeds", { q: " birds " })).statusCode).toBe(200);
    expect(feeds.search).toHaveBeenCalledWith("birds", 25, null, false);
    await send("search-feeds", { q: "birds", adult: true });
    expect(feeds.search).toHaveBeenLastCalledWith("birds", 25, null, true);
    expect((await send("search-feeds", { q: "b" })).statusCode).toBe(400);
    expect((await send("feed-info", { uris: [] })).statusCode).toBe(400);
    expect((await send("feed-info", { uris: [feedUri("f")] })).json()).toEqual({ feeds: [] });
    expect(feeds.info).toHaveBeenCalledWith([feedUri("f")], false);
    expect((await send("feed-posts", { uri: feedUri("f"), viewer: "https://pod.example/ada" })).statusCode).toBe(200);
    expect(feedPosts.open).toHaveBeenCalledWith(feedUri("f"), { cursor: null, viewer: "https://pod.example/ada", limit: 20 });
    expect((await send("feed-posts", { uri: "https://x.example" })).statusCode).toBe(400);
    expect((await send("feed-posts", { uri: feedUri("f"), viewer: "ada" })).statusCode).toBe(400);
  });

  it("answers 503 only when feeds are off, and 502 when the AppView fails", async () => {
    expect((await setup({})("feeds", {})).statusCode).toBe(503);
    expect((await setup({ feeds: { search: async () => { throw new Error("HTTP 502"); } } })("search-feeds", { q: "birds" })).statusCode).toBe(502);
  });
});

describe("feeds by accounts on our Pods", () => {
  const sorted = () => {
    const members = new Map<string, number>();
    const inOrder = () => [...members].sort((a, b) => a[1] - b[1]).map(([member]) => member);
    return {
      zadd: async (_: string, score: number, member: string) => members.set(member, score),
      zrem: async (_: string, member: string) => members.delete(member),
      zrevrange: async (_: string, start: number, stop: number) => inOrder().reverse().slice(start, stop + 1),
      zremrangebyrank: async (_: string, start: number, stop: number) => {
        const all = inOrder();
        for (const member of all.slice(start, stop < 0 ? Math.max(0, all.length + stop + 1) : stop + 1)) members.delete(member);
      },
    };
  };

  it("keeps the newest first, a few per account, and forgets a deleted one", async () => {
    let clock = 0;
    const own = new OwnFeeds(sorted(), () => ++clock);
    for (let i = 0; i < 7; i++) await own.published(feedUri(`f${i}`));
    await own.published(feedUri("other", "second"));
    await own.published("at://nobody/app.bsky.feed.post/1");
    await own.removed(feedUri("f6"));
    // Past five, an account's oldest are forgotten, so it can't push out anyone else's.
    expect(await own.list(10)).toEqual([feedUri("other", "second"), ...[5, 4, 3, 2].map((i) => feedUri(`f${i}`))]);
  });

  it("are on the Feeds page without any likes, marked in every list, and a dead or refused one isn't", async () => {
    const fresh = view("Porch Birds", { likeCount: 0, uri: feedUri("porch", "ours") }, "ours");
    const known = view("Astronomy", {}, "ours");
    const dead = view("Old", { likeCount: 0 }, "ours");
    const refused = "did:web:refused.example";
    const banned = view("Banned", { likeCount: 0, uri: `at://${refused}/app.bsky.feed.generator/banned`, creator: { did: refused, handle: "refused.example" } });
    const others = view("Cats");
    const directory = new FeedDirectory({
      cache: memory() as unknown as DiscoveryCache,
      appView: appView([known, others, fresh, dead, banned], { [dead.uri]: [entry("old", 24 * 30)] }) as never,
      ownFeeds: { list: async () => [fresh.uri, dead.uri, banned.uri, feedUri("gone", "ours")] },
      isOurAccount: async (who) => {
        if (who === did("maker")) throw new Error("no answer");
        return who === did("ours") || who === refused;
      },
      screen: { isDomainBlocked: async (host: string) => host === "refused.example" },
      now: () => NOW,
    });
    const lists = await directory.lists(30, ["birds"]);
    expect(lists.paper.map((feed) => feed.name).sort()).toEqual(["Astronomy", "Porch Birds"]);
    expect(lists.popular.map((feed) => [feed.name, feed.madeWith])).toEqual(expect.arrayContaining([["Astronomy", "paper"], ["Cats", null]]));
    expect(lists.popular.map((feed) => feed.name)).not.toContain("Porch Birds");
    expect(lists.forTags.map((feed) => feed.name)).toEqual(["Porch Birds"]);
    expect((await directory.info([fresh.uri]))[0]).toMatchObject({ madeWith: "paper", likes: 0 });
  });
});

describe("feedback to a feed", () => {
  const viewer = "https://pods.example/alice";
  const uri = feedUri("foryou");
  const post = postUri("one");
  const build = (accepts = true, sendFeedback = vi.fn(async (): Promise<true | null> => true)) => {
    const appViewReads = vi.fn(async (method: string) => method.endsWith("getFeedGenerator")
      ? { view: { did: "did:web:feeds.example", acceptsInteractions: accepts } }
      : { feed: [] });
    const readAsViewer = async () => ({ feed: [{ ...entry("one"), feedContext: "because birds", reqId: "r1" }, entry("two")] });
    return { posts: new FeedPosts({ redis: memory(), appView: appViewReads as never, readAsViewer, sendFeedback, bring: async () => undefined }), sendFeedback };
  };

  it("carries what the feed said about the post, which only a named reader gets", async () => {
    const { posts, sendFeedback } = build();
    const { tokens } = await posts.open(uri, { viewer });
    expect(Object.keys(tokens!)).toEqual([post]);
    expect(await posts.open(uri)).not.toHaveProperty("tokens");
    expect(await posts.feedback({ viewer, uri, post, event: "less", token: tokens![post]! })).toBe("sent");
    expect(sendFeedback).toHaveBeenCalledWith(viewer, "did:web:feeds.example", {
      feed: uri,
      interactions: [{ item: post, event: "app.bsky.feed.defs#requestLess", feedContext: "because birds", reqId: "r1" }],
    });
  });

  it("goes without a token it can't read, and says when a feed takes none or can't be reached", async () => {
    const { posts, sendFeedback } = build();
    expect(await posts.feedback({ viewer, uri, post, event: "more", token: "{" })).toBe("sent");
    expect(sendFeedback).toHaveBeenCalledWith(viewer, expect.anything(), { feed: uri, interactions: [{ item: post, event: "app.bsky.feed.defs#requestMore" }] });
    const deaf = build(false);
    expect(await deaf.posts.feedback({ viewer, uri, post, event: "more" })).toBe("refused");
    expect(deaf.sendFeedback).not.toHaveBeenCalled();
    expect(await build(true, vi.fn(async () => null)).posts.feedback({ viewer, uri, post, event: "more" })).toBe("refused");
    expect(await build(true, vi.fn(async () => { throw new Error("HTTP 502"); })).posts.feedback({ viewer, uri, post, event: "more" })).toBe("unavailable");
  });

  it("answers the route, and refuses what isn't a post, a feed or a reader", async () => {
    const { posts } = build();
    const app = Fastify();
    registerDiscoveryRoutes(app, { suggestions: { feedPosts: posts } as never, sidecarToken: "token" } as never);
    const send = (body: object) => app.inject({ method: "POST", url: "/internal/discovery/feed-feedback", headers: { authorization: "Bearer token" }, payload: { viewer, uri, post, event: "less", ...body } });
    expect((await send({})).json()).toEqual({ status: "sent" });
    for (const wrong of [{ viewer: null }, { event: "seen" }, { post: uri }, { uri: post }, { token: 1 }, { token: "x".repeat(9001) }]) {
      expect((await send(wrong)).statusCode).toBe(400);
    }
    await app.close();
  });
});
