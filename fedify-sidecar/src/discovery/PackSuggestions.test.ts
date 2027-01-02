import { describe, expect, it } from "vitest";
import type { AccountConsentChecker, ConsentAnswer } from "./AccountConsent.js";
import { PackIndex, type IndexedPack } from "./PackIndex.js";
import { FakePackRedis } from "./PackIndex.fake.js";
import { PackSuggestions } from "./PackSuggestions.js";

class MemoryCache {
  readonly values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async set(key: string, value: string) { this.values.set(key, value); return "OK"; }
}

const allowed = (handle: string): ConsentAnswer => ({
  ok: true,
  account: { protocol: "ap", actorUri: null, did: null, handle, displayName: null, avatarUrl: null, summary: null, featuredTags: [] },
});

function pack(overrides: Partial<IndexedPack>): IndexedPack {
  return { uri: "", protocol: "ap", curator: "", name: "Pack", description: "", terms: {}, members: 10, updatedAt: 1, ...overrides };
}

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

/** What a pack's own server answers: a public FeaturedCollection unless told otherwise. */
function origin(pack: IndexedPack, overrides: Record<string, unknown> = {}) {
  return { id: pack.uri, type: "FeaturedCollection", attributedTo: pack.curator, name: pack.name, summary: pack.description, totalItems: pack.members, to: [PUBLIC], ...overrides };
}

async function setup(packs: IndexedPack[], options: {
  refusedCurators?: string[];
  appView?: (path: string, params: Record<string, string | string[]>) => Promise<unknown>;
  blockedHosts?: string[];
  originAnswers?: Record<string, { ok: true; body: unknown } | { ok: false; status: number }>;
} = {}) {
  const redis = new FakePackRedis();
  const index = new PackIndex(redis);
  for (const p of packs) await index.upsert(p);
  const consentAsked: string[] = [];
  const consent = {
    checkActor: async (id: string) => { consentAsked.push(id); return options.refusedCurators?.includes(id) ? { ok: false, reason: "opt_out_tag" } : allowed(`ap-${id.length}`); },
    checkDid: async (id: string) => { consentAsked.push(id); return options.refusedCurators?.includes(id) ? { ok: false, reason: "hidden" } : allowed(`at-${id.length}`); },
  } as unknown as AccountConsentChecker;
  const fetched: string[] = [];
  const blocked = new Set(options.blockedHosts ?? []);
  const ap = {
    fetch: async ({ url }: { url: string }) => {
      fetched.push(url);
      const set = options.originAnswers?.[url];
      if (set && !set.ok) return { ok: false as const, status: set.status, reason: "http" };
      const pack = packs.find((p) => p.uri === url)!;
      return { ok: true as const, finalUrl: url, body: set?.ok ? set.body : origin(pack) };
    },
  };
  const service = new PackSuggestions({
    index,
    ap,
    consent,
    cache: new MemoryCache(),
    appView: options.appView ?? (async () => ({ starterPacks: [] })),
    screen: { isDomainBlocked: async (host) => blocked.has(host) },
  });
  return { service, index, consentAsked, fetched, redis, blocked };
}

describe("pack suggestions", () => {
  it("gives packs that say they are for adults only when asked to, in suggestions and in search", async () => {
    const photo = (n: number, name: string, description = "") =>
      pack({ uri: `https://s${n}.example/u/p`, curator: `https://s${n}.example/u`, name, description, terms: { photography: 2 } });
    const { service } = await setup([
      photo(1, "Artistic Nude/Lewd photography"),
      photo(2, "Studio light", "18+ circle for boudoir photography"),
      photo(3, "Great artists", "To spice up your feed 🔞"),
      photo(4, "Vermont photography", "Birds and trails. No NSFW please"),
    ]);
    expect((await service.suggest(["photography"], 10)).map((p) => p.name)).toEqual(["Vermont photography"]);
    expect((await service.search("photography", 10)).packs.map((p) => p.name)).toEqual(["Vermont photography"]);
    // The answer kept for one setting is never given for the other.
    expect(await service.suggest(["photography"], 10, true)).toHaveLength(4);
    const all = await service.search("photography", 10, true);
    expect(all.packs).toHaveLength(4);
    expect(all.adultLeftOut).toBe(false);
    const kept = await service.search("photography", 10);
    expect(kept.packs).toHaveLength(1);
    expect(kept.adultLeftOut).toBe(true);
  });

  it("gives a pack marked sensitive only when asked to, also when its server marked it since", async () => {
    const marked = pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "Marked", terms: { ai: 3 }, sensitive: true });
    const since = pack({ uri: "https://b.example/u/p", curator: "https://b.example/u", name: "Marked since", terms: { ai: 3 } });
    const { service, fetched } = await setup([marked, since], {
      originAnswers: Object.fromEntries([marked, since].map((p) => [p.uri, { ok: true as const, body: origin(p, { name: `#ai ${p.name}`, sensitive: true }) }])),
    });
    expect(await service.suggest(["ai"], 10)).toEqual([]);
    expect(fetched.sort()).toEqual([marked.uri, since.uri]);
    expect((await service.suggest(["ai"], 10, true)).map((p) => p.uri).sort()).toEqual([marked.uri, since.uri]);
    // From the kept checks and the corrected index.
    expect(await service.suggest(["ai"], 9)).toEqual([]);
    expect(fetched).toHaveLength(2);
  });

  it("leaves out a pack whose text says so only at its own server, and remembers it", async () => {
    const renamed = pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "AI art", terms: { ai: 3 } });
    const { service, fetched } = await setup([renamed], {
      originAnswers: { [renamed.uri]: { ok: true, body: origin(renamed, { name: "AI art, NSFW" }) } },
    });
    expect(await service.suggest(["ai"], 10)).toEqual([]);
    expect(await service.suggest(["ai"], 9)).toEqual([]);
    expect((await service.suggest(["ai"], 10, true)).map((p) => p.name)).toEqual(["AI art, NSFW"]);
    expect(fetched).toHaveLength(1);
  });

  it("gives a pack back to everyone once its own server no longer says it is for adults", async () => {
    const cleaned = pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "AI art, NSFW", terms: { ai: 3 }, sensitive: true });
    const { service, fetched } = await setup([cleaned], { originAnswers: { [cleaned.uri]: { ok: true, body: origin(cleaned, { name: "AI art" }) } } });
    expect((await service.suggest(["ai"], 10)).map((p) => p.name)).toEqual(["AI art"]);
    expect((await service.suggest(["ai"], 9)).map((p) => p.name)).toEqual(["AI art"]);
    expect(fetched).toHaveLength(1);
  });

  it("reads a pack again once an update of it came in, whatever it read before", async () => {
    const shown = pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "AI art", terms: { ai: 3 } });
    const answers: Record<string, { ok: true; body: unknown }> = { [shown.uri]: { ok: true, body: origin(shown) } };
    const { service, index } = await setup([shown], { originAnswers: answers });
    expect(await service.suggest(["ai"], 10)).toHaveLength(1);
    answers[shown.uri] = { ok: true, body: origin(shown, { sensitive: true }) };
    await index.upsert({ ...shown, sensitive: true, updatedAt: 2 });
    expect(await service.suggest(["ai"], 9)).toEqual([]);
  });

  it("never puts an older read over an update that came in meanwhile", async () => {
    const first = pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "AI art", terms: { ai: 3 } });
    const { index } = await setup([first]);
    await index.upsert({ ...first, sensitive: true, updatedAt: 2 });
    await index.correct({ ...first, name: "AI paintings" });
    expect(await index.candidates(["ai"], 10, 10)).toMatchObject([{ name: "AI art", sensitive: true, updatedAt: 2 }]);
    await index.correct({ ...first, name: "AI paintings", updatedAt: 2 });
    expect((await index.candidates(["ai"], 10, 10)).map((p) => p.name)).toEqual(["AI paintings"]);
  });

  it("lets adult labels through only when asked to, and other labels never", async () => {
    const at = (id: string, val: string) => ({ uri: `at://did:plc:${id}/app.bsky.graph.starterpack/1`, creator: { did: `did:plc:${id}`, labels: [{ val }] }, listItemCount: 20 });
    const views = [at("adult", "porn"), at("gore", "gore"), at("hidden", "!hide")];
    const { service } = await setup(
      views.map((v) => pack({ uri: v.uri, protocol: "at", curator: v.creator.did, name: v.creator.did, terms: { ai: 3 }, members: null })),
      { appView: async () => ({ starterPacks: views }) },
    );
    expect(await service.suggest(["ai"], 10)).toEqual([]);
    expect((await service.suggest(["ai"], 10, true)).map((p) => p.curator)).toEqual(["did:plc:adult"]);
  });

  it("ranks a topic match over a word match, and leaves out packs that match nothing", async () => {
    const { service } = await setup([
      pack({ uri: "https://a.example/u/p1", curator: "https://a.example/u", name: "AI words", terms: { ai: 1, robots: 1 } }),
      pack({ uri: "https://b.example/u/p2", curator: "https://b.example/u", name: "AI topic", terms: { ai: 3 } }),
      pack({ uri: "https://c.example/u/p3", curator: "https://c.example/u", name: "Birds", terms: { birding: 3 } }),
    ]);
    const result = await service.suggest(["#AI"], 10);
    expect(result.map((p) => p.name)).toEqual(["AI topic", "AI words"]);
    expect(result[0]).toMatchObject({ protocol: "ap", tags: ["ai"], members: 10 });
  });

  it("leaves out curators who did not ask to be found, blocked servers, and packs that are too small", async () => {
    const { service } = await setup([
      pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "Opted out", terms: { ai: 3 } }),
      pack({ uri: "https://blocked.example/u/p", curator: "https://blocked.example/u", name: "Blocked", terms: { ai: 3 } }),
      pack({ uri: "https://c.example/u/p", curator: "https://c.example/u", name: "Tiny", terms: { ai: 3 }, members: 1 }),
      pack({ uri: "https://d.example/u/p", curator: "https://d.example/u", name: "Fine", terms: { ai: 3 } }),
    ], { refusedCurators: ["https://a.example/u"], blockedHosts: ["blocked.example"] });
    expect((await service.suggest(["ai"], 10)).map((p) => p.name)).toEqual(["Fine"]);
  });

  it("checks ATProto packs with the AppView: gone or labelled packs are left out, and joins count", async () => {
    const live = "at://did:plc:live/app.bsky.graph.starterpack/1";
    const popular = "at://did:plc:pop/app.bsky.graph.starterpack/2";
    const labelled = "at://did:plc:lab/app.bsky.graph.starterpack/3";
    const gone = "at://did:plc:gone/app.bsky.graph.starterpack/4";
    const asked: unknown[] = [];
    const { service } = await setup([
      pack({ uri: live, protocol: "at", curator: "did:plc:live", name: "Live", terms: { ai: 3 }, members: null }),
      pack({ uri: popular, protocol: "at", curator: "did:plc:pop", name: "Popular", terms: { ai: 3 }, members: null }),
      pack({ uri: labelled, protocol: "at", curator: "did:plc:lab", name: "Labelled", terms: { ai: 3 }, members: null }),
      pack({ uri: gone, protocol: "at", curator: "did:plc:gone", name: "Gone", terms: { ai: 3 }, members: null }),
    ], {
      appView: async (path, params) => {
        asked.push([path, params]);
        return {
          starterPacks: [
            { uri: live, creator: { did: "did:plc:live", handle: "live.example" }, listItemCount: 20, joinedAllTimeCount: 1 },
            { uri: popular, creator: { did: "did:plc:pop", handle: "pop.example" }, listItemCount: 20, joinedAllTimeCount: 5000 },
            { uri: labelled, creator: { did: "did:plc:lab" }, listItemCount: 20, labels: [{ val: "porn" }] },
          ],
        };
      },
    });
    const result = await service.suggest(["ai"], 10);
    expect(result.map((p) => p.name)).toEqual(["Popular", "Live"]);
    expect(result[0]).toMatchObject({ curatorHandle: "pop.example", members: 20, joined: 5000 });
    expect(asked).toHaveLength(1);
  });

  it("asks about each curator once, however many of their packs match", async () => {
    const { service, consentAsked } = await setup([
      pack({ uri: "https://a.example/u/p1", curator: "https://a.example/u", name: "One", terms: { ai: 3 } }),
      pack({ uri: "https://a.example/u/p2", curator: "https://a.example/u", name: "Two", terms: { ai: 3 } }),
    ]);
    expect(await service.suggest(["ai"], 10)).toHaveLength(2);
    expect(consentAsked).toEqual(["https://a.example/u"]);
  });

  it("re-reads fediverse packs from their own server: gone or private packs leave the index, and the check is kept an hour", async () => {
    const live = pack({ uri: "https://a.example/u/live", curator: "https://a.example/u", name: "Live", terms: { ai: 3 } });
    const gone = pack({ uri: "https://b.example/u/gone", curator: "https://b.example/u", name: "Gone", terms: { ai: 3 } });
    const closed = pack({ uri: "https://c.example/u/closed", curator: "https://c.example/u", name: "Closed", terms: { ai: 3 } });
    const { service, fetched, redis } = await setup([live, gone, closed], {
      originAnswers: {
        [gone.uri]: { ok: false, status: 410 },
        [closed.uri]: { ok: true, body: origin(closed, { to: [] }) },
      },
    });
    expect((await service.suggest(["ai"], 10)).map((p) => p.name)).toEqual(["Live"]);
    expect(redis.strings.size).toBe(1);
    expect(fetched.sort()).toEqual([closed.uri, gone.uri, live.uri].sort());
    // A new question asks the origin again only after the hour.
    fetched.length = 0;
    await service.suggest(["ai", "robots"], 10);
    expect(fetched).toEqual([]);
  });

  it("keeps a pack whose server gives it no audience, as Mastodon, Pixelfed and Loops do", async () => {
    const kit = pack({ uri: "https://pixelfed.example/kits/7", curator: "https://pixelfed.example/users/ana", name: "Film", terms: { film: 3 } });
    const { service, redis } = await setup([kit], { originAnswers: { [kit.uri]: { ok: true, body: origin(kit, { to: undefined, discoverable: true }) } } });
    expect((await service.suggest(["film"], 10)).map((p) => p.name)).toEqual(["Film"]);
    expect(redis.strings.size).toBe(1);
  });

  it("applies moderation as it stands now to a kept answer", async () => {
    const { service, blocked } = await setup([pack({ uri: "https://a.example/u/p", curator: "https://a.example/u", name: "Kept", terms: { ai: 3 } })]);
    expect(await service.suggest(["ai"], 10)).toHaveLength(1);
    blocked.add("a.example");
    expect(await service.suggest(["ai"], 10)).toEqual([]);
  });
});

describe("pack search and packs whose maker's profile is silent", () => {
  const kit = (n: number, name: string, terms: Record<string, number>) => pack({ uri: `https://loops.example/ap/kit/${n}`, curator: `https://loops.example/ap/users/${n}`, name, terms });

  it("finds packs of every network that have all the typed words", async () => {
    const at = pack({ uri: "at://did:plc:a/app.bsky.graph.starterpack/1", protocol: "at", curator: "did:plc:a", name: "Rust game devs", terms: { rust: 1, game: 1, devs: 1 } });
    const { service } = await setup([kit(1, "Rust game makers", { rust: 1, game: 1, makers: 1 }), kit(2, "Rust birds", { rust: 1, birds: 1 }), at], {
      appView: async () => ({ starterPacks: [{ uri: at.uri, creator: { did: "did:plc:a", handle: "a.example" }, listItemCount: 9 }] }),
    });
    expect((await service.search("the Rust, game", 10)).packs.map((p) => p.protocol).sort()).toEqual(["ap", "at"]);
    expect(await service.search("of the", 10)).toEqual({ packs: [], adultLeftOut: false });
  });

  it("lets a silent profile pass only for a pack that says it is discoverable", async () => {
    const packs = [kit(1, "Stated", { art: 3 }), kit(2, "Unstated", { art: 3 })];
    const asked: Record<string, unknown> = {};
    const { service } = await setup(packs, { originAnswers: { [packs[0]!.uri]: { ok: true, body: origin(packs[0]!, { discoverable: true }) } } });
    const consent = (service as unknown as { deps: { consent: { checkActor: (id: string, options?: unknown) => Promise<ConsentAnswer> } } }).deps.consent;
    const check = consent.checkActor;
    consent.checkActor = async (id, options) => { asked[id] = options; return check(id); };
    await service.suggest(["art"], 10);
    expect(asked).toEqual({ [packs[0]!.curator]: { allowUnstated: true }, [packs[1]!.curator]: { allowUnstated: false } });
  });

  it("keeps that to the pack that says so, not its maker's other packs", async () => {
    const stated = kit(1, "Stated", { art: 3 });
    const other = { ...kit(2, "Other", { art: 3 }), curator: stated.curator };
    const { service } = await setup([stated, other], { originAnswers: { [stated.uri]: { ok: true, body: origin(stated, { discoverable: true }) } } });
    const consent = (service as unknown as { deps: { consent: { checkActor: (id: string, options?: { allowUnstated?: boolean }) => Promise<ConsentAnswer> } } }).deps.consent;
    const check = consent.checkActor;
    consent.checkActor = async (id, options) => options?.allowUnstated ? check(id) : { ok: false, reason: "not_discoverable" } as unknown as ConsentAnswer;
    expect((await service.suggest(["art"], 10)).map((p) => p.name)).toEqual(["Stated"]);
  });
});
