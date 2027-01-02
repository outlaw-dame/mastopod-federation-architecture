import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import type { DiscoveryCache } from "./AccountConsent.js";
import {
  alternate, apActorSources, atActorSources, fuseRankings, HttpAtActorSource, normalizePeopleQuery, parseActors, PeopleSearch, PeopleSearchUnavailableError,
} from "./PeopleSearch.js";
import { registerDiscoveryRoutes } from "./routes.js";

const did = (name: string) => `did:plc:${name}`;
const ap = (name: string) => `https://masto.example/users/${name}`;

function memoryCache(): DiscoveryCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return { store, get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); return "OK"; } };
}
const source = (name: string, answer: string[] | Error, labels: Record<string, string[]> = {}) => ({
  name,
  search: vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer.map((id) => ({ did: did(id), labels: labels[id] ?? [] }));
  }),
});
const account = (id: string) => ({
  ok: true as const,
  account: {
    protocol: id.startsWith("did:") ? "at" as const : "ap" as const,
    actorUri: id.startsWith("did:") ? null : id, did: id.startsWith("did:") ? id : null,
    handle: id, displayName: id, avatarUrl: null, summary: null, featuredTags: [],
  },
});
function build(options: {
  sources?: any[]; apSources?: any[]; authors?: string[] | Error; refuse?: string[]; screen?: (host: string) => boolean;
  profiles?: any; fetch?: any; appView?: any; cache?: ReturnType<typeof memoryCache>; popular?: any; now?: () => number; budgetMs?: number;
} = {}) {
  const check = vi.fn(async (id: string) => (options.refuse?.includes(id) ? { ok: false as const, reason: "not_indexable" } : account(id)));
  const content = {
    search: vi.fn(async () => {
      if (options.authors instanceof Error) throw options.authors;
      return { body: { hits: { hits: (options.authors ?? []).map((name) => ({ _source: { apUri: ap(name) } })) } } };
    }),
  };
  const search = new PeopleSearch({
    sources: options.sources ?? [source("a", [])],
    ...(options.apSources ? { apSources: options.apSources } : {}),
    content,
    consent: { checkActor: check, checkDid: check },
    profiles: { read: options.profiles ?? vi.fn(async () => []) },
    ap: { fetch: options.fetch ?? vi.fn(async () => ({ ok: false, status: 404, reason: "x" })) },
    appView: options.appView ?? vi.fn(async () => { throw new Error("HTTP 400"); }),
    popular: options.popular ?? null,
    ...(options.screen ? { screen: { isDomainBlocked: async (host: string) => options.screen!(host) } } : {}),
    cache: options.cache ?? memoryCache(),
    ...(options.now ? { now: options.now } : {}),
    ...(options.budgetMs ? { budgetMs: options.budgetMs } : {}),
  });
  return { search, check, content };
}
const ids = (result: { accounts: { did: string | null; actorUri: string | null }[] }) => result.accounts.map((a) => a.did ?? a.actorUri);

describe("people search", () => {
  it("joins the ATProto indexes and alternates with the fediverse", async () => {
    const { search } = build({ sources: [source("a", ["one", "two"]), source("b", ["two", "three"])], authors: ["ada", "bob"] });
    const result = await search.search("photo", 10);
    // "two" is in both indexes, so it leads ATProto's half.
    expect(ids(result)).toEqual([did("two"), ap("ada"), did("one"), ap("bob"), did("three")]);
    expect(result.partial).toBe(false);
  });

  it("finds an account by a domain of the person's own, when the account says so too", async () => {
    const fetch = vi.fn(async () => ({
      ok: true,
      finalUrl: "https://ada.com/.well-known/webfinger",
      body: { subject: "acct:ada@ada.com", links: [{ rel: "self", type: "application/activity+json", href: ap("ada") }] },
    }));
    const profile = (handle: string) =>
      vi.fn(async ([id]: string[]) => [{ ok: true, profile: { protocol: "ap", id, handle, displayName: "Ada", avatarUrl: null, summary: null } }]);
    const found = await build({ fetch, profiles: profile("@ada@ada.com") }).search.search("@ada@ada.com", 10);
    expect(found.accounts[0]).toMatchObject({ actorUri: ap("ada"), exact: true });
    // Any domain can point at any account.
    const claimed = await build({ fetch, profiles: profile("@ada@masto.example") }).search.search("@ada@ada.com", 10);
    expect(claimed.accounts).toEqual([]);
  });

  it("goes on when one index is down, says so, and does not keep that answer", async () => {
    const cache = memoryCache();
    const { search } = build({ sources: [source("a", new Error("HTTP 503")), source("b", ["one"])], cache });
    expect(await search.search("photo", 10)).toMatchObject({ accounts: [{ did: did("one") }], partial: true });
    expect(cache.store.size).toBe(0);
  });

  it("fails only when nothing answered", async () => {
    const { search } = build({ sources: [source("a", new Error("down"))], authors: new Error("down") });
    await expect(search.search("photo", 10)).rejects.toBeInstanceOf(PeopleSearchUnavailableError);
  });

  it("leaves out accounts that did not agree to be found, are labelled spam, or are on a blocked server", async () => {
    const { search, check } = build({
      sources: [source("a", ["ok", "spammer", "no"], { spammer: ["spam"] })],
      authors: ["ada"], refuse: [did("no")], screen: (host) => host === "masto.example",
    });
    expect(ids(await search.search("photo", 10))).toEqual([did("ok")]);
    expect(check).not.toHaveBeenCalledWith(did("spammer"));
  });

  it("answers again from the kept result, with moderation applied afresh", async () => {
    let blocked = false;
    const a = source("a", ["one"]);
    const { search } = build({ sources: [a], authors: ["ada"], screen: () => blocked });
    expect(ids(await search.search("photo", 10))).toHaveLength(2);
    blocked = true;
    expect(ids(await search.search("PHOTO", 10))).toEqual([did("one")]);
    expect(a.search).toHaveBeenCalledTimes(1);
  });

  it("puts a typed fediverse address first, without the search consent check", async () => {
    const profiles = vi.fn(async ([id]: string[]) => [{ ok: true, profile: { protocol: "ap", id, handle: "@ada@masto.example", displayName: "Ada", avatarUrl: null, summary: null } }]);
    const fetch = vi.fn(async () => ({ ok: true, finalUrl: "", body: { links: [{ rel: "self", type: "application/activity+json", href: ap("ada") }] } }));
    const { search, check } = build({ profiles, fetch, refuse: [ap("ada")], sources: [source("a", ["one"])] });
    const result = await search.search("@ada@masto.example", 10);
    expect(result.accounts[0]).toMatchObject({ actorUri: ap("ada"), exact: true });
    expect(check).not.toHaveBeenCalledWith(ap("ada"));
  });

  it("puts a typed ATProto handle first and lists it once", async () => {
    const profiles = vi.fn(async ([id]: string[]) => [{ ok: true, profile: { protocol: "at", id, handle: "ada.example.com", displayName: null, avatarUrl: null, summary: null } }]);
    const appView = vi.fn(async () => ({ did: did("ada") }));
    const { search } = build({ profiles, appView, sources: [source("a", ["other", "ada"])] });
    const result = await search.search("@Ada.example.com", 10);
    expect(ids(result)).toEqual([did("ada"), did("other")]);
    expect(appView).toHaveBeenCalledWith("app.bsky.actor.getProfile", { actor: "ada.example.com" });
  });

  it("finds a typed handle without the @, and doesn't keep an answer where the handle look-up failed", async () => {
    const profiles = vi.fn(async ([id]: string[]) => [{ ok: true, profile: { protocol: "at", id, handle: "ada.example.com", displayName: null, avatarUrl: null, summary: null } }]);
    let down = true;
    const appView = vi.fn(async () => {
      if (down) throw new Error("HTTP 502 from appview.example");
      return { did: did("ada") };
    });
    const cache = memoryCache();
    const { search } = build({ profiles, appView, cache, sources: [source("a", ["other"])] });
    const failed = await search.search("ada.example.com", 10);
    expect(failed.partial).toBe(true);
    expect(ids(failed)).toEqual([did("other")]);
    expect(cache.store.size).toBe(0);
    down = false;
    const found = await search.search("ada.example.com", 10);
    expect(ids(found)).toEqual([did("ada"), did("other")]);
    expect(found.partial).toBe(false);
  });

  it("an unknown handle is no failure: the answer is whole and kept", async () => {
    const cache = memoryCache();
    const { search } = build({ cache, sources: [source("a", ["other"])] });
    const result = await search.search("nobody.example.com", 10);
    expect(result.partial).toBe(false);
    expect(cache.store.size).toBe(1);
  });

  it("answers with the accounts it has when others are slow, and keeps the whole answer for the next search", async () => {
    vi.useFakeTimers();
    try {
      const names = ["a", "b", "c", "d", "e", "slow"];
      const cache = memoryCache();
      const { search, check } = build({ sources: [source("a", names)], cache });
      let finish = () => {};
      const waits = new Promise<void>((resolve) => { finish = resolve; });
      check.mockImplementation(async (id: string) => {
        if (id === did("slow")) await waits;
        return account(id);
      });
      const first = search.search("photo", 10);
      await vi.advanceTimersByTimeAsync(1000);
      const soon = await first;
      expect(ids(soon)).toEqual(names.slice(0, 5).map(did));
      expect(soon.partial).toBe(true);
      expect(cache.store.size).toBe(0);
      const again = search.search("photo", 10);
      await vi.advanceTimersByTimeAsync(0);
      finish();
      expect(await again).toMatchObject({ partial: false });
      expect(ids(await again)).toEqual(names.map(did));
      expect(ids(await search.search("photo", 10))).toEqual(names.map(did));
      expect(check).toHaveBeenCalledTimes(names.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not wait for the slowest source to answer with who the others found, and asks about nobody twice", async () => {
    vi.useFakeTimers();
    try {
      const names = ["a", "b", "c", "d", "e", "spam"];
      let finish = (_: string[]) => {};
      const slow = { name: "slow.example", search: vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve; })) };
      const { search, check } = build({ sources: [source("a", names, { spam: ["spam"] })], apSources: [slow] });
      const first = search.search("photo", 10);
      await vi.advanceTimersByTimeAsync(700);
      const soon = await first;
      expect(ids(soon)).toEqual(names.slice(0, 5).map(did));
      expect(soon.partial).toBe(true);
      const whole = search.search("photo", 10);
      finish([ap("ada")]);
      expect(await whole).toMatchObject({ partial: false });
      expect(ids(await whole)).toEqual([did("a"), ap("ada"), ...["b", "c", "d", "e"].map(did)]);
      expect(check.mock.calls.map(([id]) => id).sort()).toEqual([...names.slice(0, 5).map(did), ap("ada")].sort());
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits with an early answer when an address is typed, whose account comes first", async () => {
    vi.useFakeTimers();
    try {
      let finish = () => {};
      const appView = vi.fn(() => new Promise((_, reject) => { finish = () => reject(new Error("HTTP 400")); }));
      const { search, check } = build({ sources: [source("a", ["a", "b", "c", "d", "e"])], appView });
      const answer = search.search("someone.example.com", 10);
      await vi.advanceTimersByTimeAsync(2000);
      expect(check).not.toHaveBeenCalled();
      finish();
      expect(ids(await answer)).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops at its time limit", async () => {
    let time = 0;
    const { search } = build({ sources: [source("a", ["one", "two"])], now: () => (time += 600), budgetMs: 500 });
    expect(await search.search("photo", 10)).toEqual({ accounts: [], partial: true });
  });

  it("includes popular fediverse accounts whose name matches", async () => {
    const popular = { leads: async () => [{ rank: 1, acct: "Photos@masto.example", followersCount: 1 }, { rank: 2, acct: "x@photo.example", followersCount: 1 }], actorFor: vi.fn(async () => ap("photos")) };
    expect(ids(await build({ popular }).search.search("photo", 10))).toEqual([ap("photos")]);
    expect(popular.actorFor).toHaveBeenCalledTimes(1);
  });
});

describe("people search helpers", () => {
  it("cleans the search words", () => {
    expect(normalizePeopleQuery("  ada \n lovelace ")).toBe("ada lovelace");
    expect(normalizePeopleQuery("猫写")).toBe("猫写");
    for (const bad of ["a", " ", 5, "x".repeat(101)]) expect(normalizePeopleQuery(bad)).toBeNull();
  });
  it("reads actors, and labels that were not taken back", () => {
    expect(parseActors({ actors: [{ did: did("a"), labels: [{ val: "spam" }, { val: "porn", neg: true }] }, { did: "nope" }, { did: did("a") }, null] }))
      .toEqual([{ did: did("a"), labels: ["spam"] }]);
    expect(parseActors(null)).toEqual([]);
  });
  it("fuses and alternates lists", () => {
    expect(fuseRankings([["a", "b"], ["b", "c"]])).toEqual(["b", "a", "c"]);
    expect(alternate([1, 2, 3], [9])).toEqual([1, 9, 2, 3]);
    expect(alternate()).toEqual([]);
  });
});

describe("a fediverse server's account search", () => {
  const server = (name: string, answer: string[] | Error) => ({
    name, search: vi.fn(async () => { if (answer instanceof Error) throw answer; return answer.map(ap); }),
  });

  it("alternates its accounts with ATProto's, after the consent check, one both sources know first", async () => {
    const { search } = build({
      sources: [source("a", ["one", "two"])], authors: ["bob"], refuse: [ap("private")],
      apSources: [server("big.example", ["ada", "private", "bob"])],
    });
    expect(ids(await search.search("photo", 10))).toEqual([did("one"), ap("bob"), did("two"), ap("ada")]);
  });

  it("goes on without it when it is down, and does not keep that answer", async () => {
    const cache = memoryCache();
    const { search } = build({ apSources: [server("big.example", new Error("HTTP 503"))], authors: ["ada"], cache });
    expect(await search.search("photo", 10)).toMatchObject({ accounts: [{ actorUri: ap("ada") }], partial: true });
    expect(cache.store.size).toBe(0);
  });

  it("is not asked when this server blocks it", async () => {
    const blocked = server("bad.example", ["ada"]);
    const { search } = build({ apSources: [blocked], screen: (host) => host === "bad.example" });
    expect((await search.search("photo", 10)).accounts).toEqual([]);
    expect(blocked.search).not.toHaveBeenCalled();
  });

  it("is sent only the words, a limit and the kind, and accounts that opted out are dropped", async () => {
    const account = (name: string, extra = {}) => ({ uri: ap(name), ...extra });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ accounts: [
      account("ada"), account("hidden", { discoverable: false }), account("unindexed", { indexable: false }),
      account("gone", { suspended: true }), account("quiet", { limited: true }), account("moved", { moved: {} }), { uri: "http://plain.example/u" }, account("ada"),
    ] })));
    const [mastodon] = apActorSources({}, "ua", fetchImpl as any);
    expect(await mastodon!.search("a&b", 7)).toEqual([ap("ada")]);
    const [asked, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(asked.toString()).toBe("https://mastodon.social/api/v2/search?q=a%26b&limit=7&type=accounts");
    expect(init).toMatchObject({ redirect: "error", headers: { accept: "application/json", "user-agent": "ua" } });
  });

  it("is mastodon.social unless others are named", () => {
    const names = (value: string) => apActorSources({ DISCOVERY_FEDIVERSE_SEARCH_SERVERS: value }, "ua").map((s) => s.name);
    expect(names("")).toEqual(["mastodon.social"]);
    expect(names("A.example, b.example,a.example")).toEqual(["a.example", "b.example"]);
    expect(names("off")).toEqual([]);
    expect(() => names("https://a.example")).toThrow("host names");
  });
});

describe("an outside index", () => {
  const url = "https://index.example/xrpc/app.bsky.actor.searchActors";
  const answer = (status: number, headers: Record<string, string> = {}) => new Response(JSON.stringify({ actors: [{ did: did("a") }] }), { status, headers });

  it("sends only the words and a limit", async () => {
    const fetchImpl = vi.fn(async () => answer(200));
    await new HttpAtActorSource({ name: "x", url, perMinute: 5, userAgent: "ua", fetchImpl: fetchImpl as any }).search("a&b c", 7);
    const [asked, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(asked.toString()).toBe(`${url}?q=a%26b+c&limit=7`);
    expect(init).toMatchObject({ redirect: "error", headers: { accept: "application/json", "user-agent": "ua" } });
  });

  it("waits as long as Retry-After asks", async () => {
    let time = 1_000_000;
    const fetchImpl = vi.fn().mockResolvedValueOnce(answer(429, { "retry-after": "20" })).mockImplementation(async () => answer(200));
    const s = new HttpAtActorSource({ name: "x", url, perMinute: 50, userAgent: "ua", fetchImpl, now: () => time });
    await expect(s.search("ab", 5)).rejects.toThrow("HTTP 429");
    await expect(s.search("ab", 5)).rejects.toThrow("paused");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    time += 20_000;
    expect(await s.search("ab", 5)).toHaveLength(1);
  });

  it("stays under the service's limit", async () => {
    let time = 1_000_000;
    const fetchImpl = vi.fn(async () => answer(200));
    const s = new HttpAtActorSource({ name: "x", url, perMinute: 2, userAgent: "ua", fetchImpl: fetchImpl as any, now: () => time });
    await s.search("ab", 5); await s.search("ab", 5);
    await expect(s.search("ab", 5)).rejects.toThrow("rate limit");
    time += 60_000;
    await s.search("ab", 5);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("refuses an oversized answer and a non-https address", async () => {
    const big = vi.fn(async () => new Response("x".repeat(1024 * 1024 + 1)));
    await expect(new HttpAtActorSource({ name: "x", url, perMinute: 5, userAgent: "ua", fetchImpl: big as any }).search("ab", 5)).rejects.toThrow("too large");
    expect(() => new HttpAtActorSource({ name: "x", url: "http://index.example/x", perMinute: 5, userAgent: "ua" })).toThrow("https");
  });

  it("asks two independent indexes by default, and the listed ones when set", () => {
    expect(atActorSources({}, "ua").map((s) => s.name)).toEqual(["typeahead.waow.tech", "public.api.bsky.app"]);
    expect(atActorSources({ DISCOVERY_ACTOR_SEARCH_URLS: `${url}, ${url}` }, "ua").map((s) => s.name)).toEqual(["index.example"]);
    expect(atActorSources({ DISCOVERY_ACTOR_SEARCH_URLS: "off" }, "ua")).toEqual([]);
  });
});

describe("explore routes", () => {
  const auth = { authorization: "Bearer secret" };
  it("search people and list trends, with the token only", async () => {
    const app = Fastify();
    const popularPosts = { list: vi.fn(async () => [{ uri: "at://x" }]) };
    const people = { search: vi.fn(async () => ({ accounts: [], partial: false })) };
    const trending = { list: vi.fn(async () => [{ name: "#a" }]), popular: vi.fn(async () => [{ name: "#b" }]) };
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { people, trending, popularPosts } as any });
    const post = (path: string, payload: unknown, headers: Record<string, string> = auth) =>
      app.inject({ method: "POST", url: `/internal/discovery/${path}`, headers, payload: payload as any });
    expect((await post("search-people", { q: "ada" }, {})).statusCode).toBe(401);
    expect((await post("trending", {}, {})).statusCode).toBe(401);
    expect((await post("search-people", { q: "a" })).statusCode).toBe(400);
    expect((await post("search-people", { q: "ada", limit: 900 })).json()).toEqual({ accounts: [], partial: false });
    expect(people.search).toHaveBeenCalledWith("ada", 25);
    expect((await post("trending", { limit: 900 })).json()).toEqual({ trends: [{ name: "#a" }] });
    expect(trending.list).toHaveBeenCalledWith(25, null, []);
    expect((await post("popular-tags", {}, {})).statusCode).toBe(401);
    expect((await post("popular-tags", { limit: 5, languages: ["en-GB", "ja", "not a language", 4] })).json()).toEqual({ trends: [{ name: "#b" }] });
    expect(trending.popular).toHaveBeenCalledWith(5, null, ["en", "ja"]);
    expect((await post("popular-posts", {}, {})).statusCode).toBe(401);
    expect((await post("popular-posts", { limit: 900, category: "sports" })).json()).toEqual({ posts: [{ uri: "at://x" }] });
    expect(popularPosts.list).toHaveBeenCalledWith(50, "sports", []);
    for (const path of ["popular-posts", "trending", "popular-tags"]) expect((await post(path, { category: "constructor" })).statusCode).toBe(400);
    people.search.mockRejectedValueOnce(new PeopleSearchUnavailableError());
    expect((await post("search-people", { q: "ada" })).statusCode).toBe(503);
    await app.close();
  });
});
