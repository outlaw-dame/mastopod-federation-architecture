import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { AccountConsentChecker, type ApReader, type DiscoveryCache } from "./AccountConsent.js";
import { actorFromWebfinger, parsePopularAccounts, PopularAccounts } from "./PopularAccounts.js";
import { normalizeTags, SuggestionService } from "./SuggestionService.js";
import { registerDiscoveryRoutes } from "./routes.js";
import { hasPublicSearchOptOut, hasSearchOptOutTag } from "../utils/searchConsent.js";

function memoryCache(): DiscoveryCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => { store.set(key, value); return "OK"; },
  };
}

function apReader(documents: Record<string, unknown>): ApReader & { fetch: ReturnType<typeof vi.fn> } {
  return {
    fetch: vi.fn(async ({ url }: { url: string }) =>
      url in documents ? { ok: true as const, body: documents[url], finalUrl: url } : { ok: false as const, status: 404, reason: "remote-status" }),
  };
}

const ACTOR = "https://masto.example/users/ada";
const actor = (extra: Record<string, unknown> = {}) => ({
  id: ACTOR,
  type: "Person",
  preferredUsername: "ada",
  name: "Ada",
  summary: "<p>Writing about <a href=\"x\">#AI</a> and maths</p>",
  indexable: true,
  icon: { type: "Image", url: "https://masto.example/a.png" },
  featured: `${ACTOR}/collections/featured`,
  featuredTags: `${ACTOR}/collections/tags`,
  ...extra,
});

describe("no-indexing tags", () => {
  it("covers all of the list, in any case", () => {
    for (const tag of ["NoAI", "NoIndex", "NoCrawl", "NoCrawling", "NoIndexing", "NoScrape", "NoScraping", "Nobot", "NoBots", "Robotstxt", "NoLLM", "NoLLMs"]) {
      expect(hasSearchOptOutTag([tag])).toBe(true);
      expect(hasSearchOptOutTag([`#${tag.toUpperCase()}`])).toBe(true);
    }
    expect(hasSearchOptOutTag(["ai", "nobody"])).toBe(false);
  });

  it("keeps an actor with one in its bio out of search", () => {
    expect(hasPublicSearchOptOut({ summary: "<p>Hi #NoLLMs</p>" })).toBe(true);
  });
});

describe("account consent", () => {
  const appView = vi.fn();

  it("suggests an indexable actor and reads its featured hashtags", async () => {
    const ap = apReader({
      [ACTOR]: actor(),
      [`${ACTOR}/collections/featured`]: { type: "OrderedCollection", orderedItems: [{ type: "Note", content: "Pinned post" }] },
      [`${ACTOR}/collections/tags`]: { type: "Collection", items: [{ type: "Hashtag", name: "#ArtificialIntelligence" }] },
    });
    const checker = new AccountConsentChecker({ ap, appView, cache: memoryCache() });
    const answer = await checker.checkActor(ACTOR);
    expect(answer).toEqual({
      ok: true,
      account: expect.objectContaining({
        protocol: "ap", actorUri: ACTOR, handle: "@ada@masto.example", displayName: "Ada",
        avatarUrl: "https://masto.example/a.png", summary: "Writing about #AI and maths", featuredTags: ["artificialintelligence"],
      }),
    });
  });

  it("refuses actors that are not indexable, not discoverable or opted out", async () => {
    for (const [extra, reason] of [
      [{ indexable: false }, "not_indexable"],
      [{ indexable: undefined }, "not_indexable"],
      [{ discoverable: false }, "not_discoverable"],
      [{ summary: "<p>#NoAI please</p>" }, "opt_out_tag"],
    ] as const) {
      const checker = new AccountConsentChecker({ ap: apReader({ [ACTOR]: actor(extra as Record<string, unknown>) }), appView, cache: memoryCache() });
      expect(await checker.checkActor(ACTOR)).toEqual({ ok: false, reason });
    }
  });

  it("refuses an actor whose pinned post carries a no-indexing tag", async () => {
    const ap = apReader({
      [ACTOR]: actor(),
      [`${ACTOR}/collections/featured`]: { type: "OrderedCollection", orderedItems: [`${ACTOR}/statuses/1`] },
      [`${ACTOR}/statuses/1`]: { type: "Note", content: "<p>Not for training</p>", tag: [{ type: "Hashtag", name: "#NoScraping" }] },
    });
    const checker = new AccountConsentChecker({ ap, appView, cache: memoryCache() });
    expect(await checker.checkActor(ACTOR)).toEqual({ ok: false, reason: "opt_out_tag" });
  });

  it("reads a pinned list's linked first page, and refuses when it can't", async () => {
    const pinned = {
      [ACTOR]: actor(),
      [`${ACTOR}/collections/featured`]: { type: "OrderedCollection", totalItems: 1, first: `${ACTOR}/collections/featured?page=1` },
      [`${ACTOR}/collections/featured?page=1`]: { type: "OrderedCollectionPage", orderedItems: [{ type: "Note", content: "<p>Please don't</p>", tag: [{ type: "Hashtag", name: "#NoAI" }] }] },
    };
    expect(await new AccountConsentChecker({ ap: apReader(pinned), appView, cache: memoryCache() }).checkActor(ACTOR))
      .toEqual({ ok: false, reason: "opt_out_tag" });
    const unreadable: Record<string, unknown> = { ...pinned };
    delete unreadable[`${ACTOR}/collections/featured?page=1`];
    expect(await new AccountConsentChecker({ ap: apReader(unreadable), appView, cache: memoryCache() }).checkActor(ACTOR))
      .toEqual({ ok: false, reason: "pins_unchecked" });
  });

  it("refuses a pinned list on another server", async () => {
    const ap = apReader({ [ACTOR]: actor({ featured: "https://elsewhere.example/featured" }) });
    const checker = new AccountConsentChecker({ ap, appView, cache: memoryCache() });
    expect(await checker.checkActor(ACTOR)).toEqual({ ok: false, reason: "pins_unchecked" });
  });

  it("keeps each answer, but not a failure to read", async () => {
    const cache = memoryCache();
    const ap = apReader({ [ACTOR]: actor({ featured: undefined, featuredTags: undefined }) });
    const checker = new AccountConsentChecker({ ap, appView, cache });
    await checker.checkActor(ACTOR);
    await checker.checkActor(ACTOR);
    expect(ap.fetch).toHaveBeenCalledTimes(1);

    const failing: ApReader = { fetch: vi.fn(async () => ({ ok: false as const, status: 503, reason: "remote-status" })) };
    const other = new AccountConsentChecker({ ap: failing, appView, cache: memoryCache() });
    expect(await other.checkActor(ACTOR)).toEqual({ ok: false, reason: "unreadable" });
    await other.checkActor(ACTOR);
    expect(failing.fetch).toHaveBeenCalledTimes(2);
  });

  it("knows an ATProto account that is gone from one that could not be read", async () => {
    const did = "did:plc:abc123";
    const answering = (message: string) => {
      const get = vi.fn(async () => { throw new Error(message); });
      return { get, checker: new AccountConsentChecker({ ap: apReader({}), appView: get, cache: memoryCache() }) };
    };
    const gone = answering("HTTP 400 from public.api.bsky.app");
    expect(await gone.checker.checkDid(did)).toEqual({ ok: false, reason: "gone" });
    await gone.checker.checkDid(did);
    expect(gone.get).toHaveBeenCalledTimes(1);
    const busy = answering("HTTP 429 from public.api.bsky.app");
    expect(await busy.checker.checkDid(did)).toEqual({ ok: false, reason: "unreadable" });
  });

  it("checks ATProto profiles: logged-out label, bio and pinned post", async () => {
    const did = "did:plc:abc123";
    const profile = (extra: Record<string, unknown> = {}) => ({ did, handle: "z.bsky.social", displayName: "Z", description: "Music", ...extra });
    const run = async (p: unknown, posts: unknown = { posts: [] }) => {
      const get = vi.fn(async (method: string) => method === "app.bsky.actor.getProfile" ? p : posts);
      return new AccountConsentChecker({ ap: apReader({}), appView: get, cache: memoryCache() }).checkDid(did);
    };
    expect(await run(profile())).toMatchObject({ ok: true, account: { protocol: "at", did, handle: "z.bsky.social", actorUri: null } });
    expect(await run(profile({ labels: [{ val: "!no-unauthenticated" }] }))).toEqual({ ok: false, reason: "hidden_from_logged_out" });
    expect(await run(profile({ description: "No bots #NoBots" }))).toEqual({ ok: false, reason: "opt_out_tag" });
    expect(await run(
      profile({ pinnedPost: { uri: `at://${did}/app.bsky.feed.post/1` } }),
      { posts: [{ record: { text: "hi", facets: [{ features: [{ $type: "app.bsky.richtext.facet#tag", tag: "NoAI" }] }] } }] },
    )).toEqual({ ok: false, reason: "opt_out_tag" });
    expect(await new AccountConsentChecker({ ap: apReader({}), appView: vi.fn(), cache: memoryCache() }).checkDid("did:key:z6Mk")).toEqual({ ok: false, reason: "invalid_did" });
  });

  it("lets an account hidden from logged-out viewers into packs only, and still honours no-search tags and blocks", async () => {
    const did = "did:plc:abc123";
    const labels = [{ val: "!no-unauthenticated" }];
    const checker = (extra: Record<string, unknown> = {}) =>
      new AccountConsentChecker({ ap: apReader({}), appView: vi.fn(async () => ({ did, handle: "z.example", labels, ...extra })), cache: memoryCache() });
    const pack = { allowHiddenFromLoggedOut: true };
    const both = checker();
    expect(await both.checkDid(did, pack)).toMatchObject({ ok: true, account: { did } });
    // The kept yes for a pack is not an answer for suggestions, nor the other way round.
    expect(await both.checkDid(did)).toEqual({ ok: false, reason: "hidden_from_logged_out" });
    expect(await both.checkDid(did, pack)).toMatchObject({ ok: true });
    expect(await checker({ description: "#NoSearch" }).checkDid(did, pack)).toEqual({ ok: false, reason: "opt_out_tag" });
    expect(await checker({ viewer: { blockedBy: true } }).checkDid(did, pack)).toEqual({ ok: false, reason: "blocked" });
  });
});

describe("FediDB popular accounts", () => {
  it("reads leads from a list or a data wrapper, best ranked first", () => {
    const entries = [
      { rank: 2, webfinger: "@b@two.example", followers_count: 5 },
      { rank: 1, username: "a", domain: "One.Example", followers_count: 9 },
      { rank: 3, webfinger: "not a handle" },
    ];
    expect(parsePopularAccounts(entries).map((l) => l.acct)).toEqual(["a@one.example", "b@two.example"]);
    expect(parsePopularAccounts({ data: entries })).toHaveLength(2);
    expect(parsePopularAccounts("nope")).toEqual([]);
  });

  it("takes the actor from WebFinger only on the handle's host", () => {
    const links = (href: string) => ({ links: [{ rel: "self", type: "application/activity+json", href }] });
    expect(actorFromWebfinger(links("https://social.one.example/users/a"), "one.example")).toBe("https://social.one.example/users/a");
    expect(actorFromWebfinger(links("https://evil.example/users/a"), "one.example")).toBeNull();
    expect(actorFromWebfinger(links("http://one.example/users/a"), "one.example")).toBeNull();
  });

  it("reads FediDB once a day", async () => {
    const getJson = vi.fn(async () => [{ rank: 1, webfinger: "a@one.example" }]);
    const popular = new PopularAccounts({ cache: memoryCache(), getJson, ap: apReader({}) });
    await popular.leads();
    await popular.leads();
    expect(getJson).toHaveBeenCalledTimes(1);
  });
});

describe("suggestions", () => {
  it("normalizes tags", () => {
    expect(normalizeTags(["#AI", "ai", "Artificial Intelligence", 3, "llm"])).toEqual(["ai", "llm"]);
  });

  it("ranks consented authors of tagged posts, featured tags first, then popular accounts", async () => {
    const search = vi.fn(async (_params: { index: string; body: Record<string, unknown> }) => ({
      body: {
        aggregations: {
          ap: { authors: { buckets: [
            { key: "https://a.example/users/many", doc_count: 9, tags: { buckets: [{ key: "ai" }] } },
            { key: "https://b.example/users/featured", doc_count: 1, tags: { buckets: [{ key: "ai" }] } },
            { key: "https://c.example/users/noai", doc_count: 20, tags: { buckets: [{ key: "ai" }] } },
          ] } },
          at: { authors: { buckets: [{ key: "did:plc:sky", doc_count: 3, tags: { buckets: [{ key: "ai" }] } }] } },
        },
      },
    }));
    const account = (id: string, featuredTags: string[] = []) => ({
      ok: true as const,
      account: { protocol: "ap" as const, actorUri: id, did: null, handle: null, displayName: null, avatarUrl: null, summary: null, featuredTags },
    });
    const consent = {
      checkActor: vi.fn(async (id: string) =>
        id.includes("noai") ? { ok: false as const, reason: "opt_out_tag" }
          : id.includes("featured") ? account(id, ["ai"]) : account(id)),
      checkDid: vi.fn(async (did: string) => ({
        ok: true as const,
        account: { protocol: "at" as const, actorUri: null, did, handle: "sky.bsky.social", displayName: null, avatarUrl: null, summary: null, featuredTags: [] },
      })),
    };
    const popular = {
      leads: vi.fn(async () => [{ rank: 1, acct: "p@pop.example", followersCount: 100 }]),
      actorFor: vi.fn(async () => "https://pop.example/users/p"),
    };
    const cache = memoryCache();
    const service = new SuggestionService({ content: { search }, consent: consent as any, popular: popular as any, cache });
    const result = await service.suggest(["#AI"], 10);
    expect(result.map((s) => [s.actorUri ?? s.did, s.reason])).toEqual([
      ["https://b.example/users/featured", "featured_tag"],
      ["https://a.example/users/many", "posts_tag"],
      ["did:plc:sky", "posts_tag"],
      ["https://pop.example/users/p", "popular"],
    ]);
    expect(result[0]).not.toHaveProperty("featuredTags");

    // The tag query only asks for consented, recent, not deleted posts with the tags.
    const body = search.mock.calls[0]?.[0]?.body as any;
    expect(body.query.bool.filter).toEqual(expect.arrayContaining([{ terms: { tags: ["ai"] } }, { term: { isDeleted: false } }]));

    // A second ask for the same tags is answered from the kept result.
    await service.suggest(["ai"], 10);
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("logs totals per network and why accounts were refused, never who they are", async () => {
    const info = vi.fn();
    const consent = {
      checkActor: vi.fn(async () => ({ ok: false as const, reason: "not_indexable" as const })),
      checkDid: vi.fn(),
    };
    const popular = {
      leads: vi.fn(async () => [{ rank: 1, acct: "p@pop.example", followersCount: 100 }]),
      actorFor: vi.fn(async () => "https://pop.example/users/p"),
    };
    const service = new SuggestionService({
      content: { search: vi.fn() }, consent: consent as any, popular: popular as any, cache: memoryCache(), logger: { info, warn: vi.fn() },
    });
    expect(await service.suggest([], 10, { popularOnly: true })).toEqual([]);
    expect(info).toHaveBeenCalledWith("discovery: suggestions built", {
      ap: { checked: 1, accepted: 0, refused: { not_indexable: 1 } },
      at: { checked: 0, accepted: 0, refused: {} },
      shown: { ap: 0, at: 0 },
      withoutPopular: false,
    });
    expect(JSON.stringify(info.mock.calls)).not.toContain("pop.example");
  });

  it("does not keep a list that popular accounts were too slow for", async () => {
    vi.useFakeTimers();
    try {
      const cache = memoryCache();
      const popular = { leads: vi.fn(() => new Promise<never>(() => undefined)), actorFor: vi.fn() };
      const service = new SuggestionService({ content: { search: vi.fn() }, consent: {} as any, popular: popular as any, cache });
      const answer = service.suggest([], 10, { popularOnly: true });
      await vi.advanceTimersByTimeAsync(4600);
      expect(await answer).toEqual([]);
      expect(cache.store.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns nothing for no usable tags", async () => {
    const search = vi.fn();
    const service = new SuggestionService({ content: { search }, consent: {} as any, cache: memoryCache() });
    expect(await service.suggest(["two words", ""], 10)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });
});

describe("discovery route", () => {
  it("needs the sidecar token and a list of tags", async () => {
    const app = Fastify();
    const suggest = vi.fn(async () => [{ protocol: "ap", actorUri: "https://a.example/u" }]);
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { suggest } as any });
    const post = (headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: "POST", url: "/internal/discovery/suggestions", headers, payload: payload as any });
    expect((await post({}, { tags: ["ai"] })).statusCode).toBe(401);
    expect((await post({ authorization: "Bearer wrong" }, { tags: ["ai"] })).statusCode).toBe(401);
    expect((await post({ authorization: "Bearer secret" }, { tags: "ai" })).statusCode).toBe(400);
    const ok = await post({ authorization: "Bearer secret" }, { tags: ["ai"], limit: 500 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ accounts: [{ protocol: "ap", actorUri: "https://a.example/u" }] });
    expect(suggest).toHaveBeenCalledWith(["ai"], 50);
    await app.close();
  });

  it("suggests packs for tags, needs the token, and answers 503 without a pack index", async () => {
    const app = Fastify();
    const packs = { suggest: vi.fn(async () => [{ uri: "https://a.example/u/p", protocol: "ap" }]) };
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { suggest: vi.fn(), packs } as any });
    const post = (headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: "POST", url: "/internal/discovery/pack-suggestions", headers, payload: payload as any });
    expect((await post({}, { tags: ["ai"] })).statusCode).toBe(401);
    expect((await post({ authorization: "Bearer secret" }, { tags: "ai" })).statusCode).toBe(400);
    const ok = await post({ authorization: "Bearer secret" }, { tags: ["ai"], limit: 500 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ packs: [{ uri: "https://a.example/u/p", protocol: "ap" }] });
    expect(packs.suggest).toHaveBeenCalledWith(["ai"], 30, false);
    await post({ authorization: "Bearer secret" }, { tags: ["ai"], adult: true });
    expect(packs.suggest).toHaveBeenLastCalledWith(["ai"], 10, true);
    await post({ authorization: "Bearer secret" }, { tags: ["ai"], adult: "yes" });
    expect(packs.suggest).toHaveBeenLastCalledWith(["ai"], 10, false);
    await app.close();

    const without = Fastify();
    registerDiscoveryRoutes(without, { sidecarToken: "secret", suggestions: { suggest: vi.fn(), packs: null } as any });
    const res = await without.inject({ method: "POST", url: "/internal/discovery/pack-suggestions", headers: { authorization: "Bearer secret" }, payload: { tags: ["ai"] } });
    expect(res.statusCode).toBe(503);
    await without.close();
  });

  it("checks accounts for starter packs with the suggestions' consent check", async () => {
    const app = Fastify();
    const consent = {
      checkActor: vi.fn(async (uri: string) => (uri.includes("yes") ? { ok: true, account: {} } : { ok: false, reason: "not_indexable" })),
      checkDid: vi.fn(async (did: string) => {
        if (did.endsWith("boom")) throw new Error("appview down");
        return did.endsWith("hidden") ? { ok: false, reason: "hidden_from_logged_out" } : { ok: true, account: {} };
      }),
    };
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { suggest: vi.fn(), consent } as any });
    const post = (headers: Record<string, string>, payload: unknown) =>
      app.inject({ method: "POST", url: "/internal/discovery/consent", headers, payload: payload as any });
    const auth = { authorization: "Bearer secret" };
    expect((await post({}, { accounts: [{ did: "did:plc:abc" }] })).statusCode).toBe(401);
    expect((await post(auth, { accounts: [] })).statusCode).toBe(400);
    expect((await post(auth, { accounts: [{ did: "did:key:abc" }] })).statusCode).toBe(400);
    expect((await post(auth, { accounts: [{ actorUri: "ftp://x" }] })).statusCode).toBe(400);
    expect((await post(auth, { accounts: [{ actorUri: "https://a/yes", did: "did:plc:abc" }] })).statusCode).toBe(400);
    expect((await post(auth, { accounts: Array.from({ length: 51 }, () => ({ did: "did:plc:abc" })) })).statusCode).toBe(400);
    const ok = await post(auth, {
      accounts: [{ actorUri: "https://a.example/yes" }, { actorUri: "https://a.example/no" }, { did: "did:plc:hidden" }, { did: "did:plc:boom" }, { did: "did:plc:fine" }],
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      results: [
        { actorUri: "https://a.example/yes", ok: true },
        { actorUri: "https://a.example/no", ok: false, reason: "not_indexable" },
        { did: "did:plc:hidden", ok: false, reason: "hidden_from_logged_out" },
        { did: "did:plc:boom", ok: false, reason: "unreadable" },
        { did: "did:plc:fine", ok: true },
      ],
    });
    expect(consent.checkDid).toHaveBeenLastCalledWith("did:plc:fine", { allowHiddenFromLoggedOut: false });
    await post(auth, { accounts: [{ did: "did:plc:fine" }], allowHiddenFromLoggedOut: true });
    expect(consent.checkDid).toHaveBeenLastCalledWith("did:plc:fine", { allowHiddenFromLoggedOut: true });
    await app.close();
  });
});
