import { encode } from "@ipld/dag-cbor";
import { describe, expect, it, vi } from "vitest";
import { FediverseTrends } from "./FediverseTrends.js";
import { LinkPosts, POSTS_BY_PAGE, pageKey } from "./LinkPosts.js";
import { RelayLinkCounts } from "./RelayLinkCounts.js";
import { RelayTagPosts } from "./RelayTagPosts.js";
import { mayBeArticle, pageOf, pagesInBlocks } from "./SharedLinks.js";
import { TrendingLinks } from "./TrendingLinks.js";

const NOW = Date.parse("2026-12-26T18:00:00Z");
const PAGE = "https://news.example/tides";
const did = (n: number) => `did:plc:${"abcdefghijklmnopqrstuvwx".slice(0, 22)}${String.fromCharCode(97 + Math.floor(n / 26))}${String.fromCharCode(97 + (n % 26))}`;
const post = (uri: string, more: object = {}) => encode({
  $type: "app.bsky.feed.post", text: "Look", langs: ["en"], createdAt: "2026-12-26T18:00:00Z",
  embed: { $type: "app.bsky.embed.external", external: { uri, title: "T", description: "" } }, ...more,
});
const ops = (rkey: string) => [{ action: "create", path: `app.bsky.feed.post/${rkey}` }];

function valkey() {
  const sets = new Map<string, Set<string>>();
  const sorted = new Map<string, Map<string, number>>();
  const plain = new Map<string, string>();
  const top = (key: string, start: number, stop: number) => [...(sorted.get(key) ?? [])].sort((a, b) => b[1] - a[1]).slice(start, stop + 1);
  return {
    plain,
    pfadd: async (key: string, ...members: string[]) => { const set = sets.get(key) ?? new Set(); members.forEach((m) => set.add(m)); sets.set(key, set); return 1; },
    pfcount: async (...keys: string[]) => new Set(keys.flatMap((key) => [...(sets.get(key) ?? [])])).size,
    expire: async () => 1,
    zadd: async (key: string, ...args: (string | number)[]) => { const set = sorted.get(key) ?? new Map(); for (let i = 0; i < args.length; i += 2) set.set(String(args[i + 1]), Number(args[i])); sorted.set(key, set); return 1; },
    zrevrange: async (key: string, start: number, stop: number, scores?: "WITHSCORES") => top(key, start, stop).flatMap(([member, score]) => scores ? [member, String(score)] : [member]),
    eval: async (_: string, __: number, key: string | number, _n: string | number, _ttl: string | number, ...entries: (string | number)[]) => {
      const set = sorted.get(String(key)) ?? new Map(); for (let i = 0; i < entries.length; i += 2) set.set(String(entries[i + 1]), Number(entries[i])); sorted.set(String(key), set); return 1;
    },
    exists: async (key: string) => Number(plain.has(key)),
    get: async (key: string) => plain.get(key) ?? null,
    set: async (key: string, value: string, _ex: "EX", _s: number, nx?: "NX") => { if (nx && plain.has(key)) return null; plain.set(key, value); return "OK"; },
    incr: async (key: string) => { const next = Number(plain.get(key) ?? 0) + 1; plain.set(key, String(next)); return next; },
  };
}

describe("a page's address", () => {
  it("is one for every way it is shared", () => {
    for (const shared of [`${PAGE}/`, "http://www.news.example/tides?utm_source=bsky&fbclid=1#top", "https://m.news.example/tides?at_medium=x", "https://NEWS.example/tides"]) expect(pageOf(shared)).toBe(PAGE);
    expect(pageOf("https://news.example/?p=12&utm_medium=a")).toBe("https://news.example?p=12");
    expect(pageOf("https://www.uk/a")).toBe("https://www.uk/a");
  });

  it("is none for what isn't a public page", () => {
    for (const other of ["at://did:plc:a/b/c", "javascript:alert(1)", "https://u:p@news.example/a", "https://localhost/a", "https://news.example:8443/a", "nonsense"]) expect(pageOf(other)).toBeNull();
    expect(["https://news.example", "https://media.tenor.com/a.gif", "https://bsky.app/profile/a"].map(mayBeArticle)).toEqual([false, false, false]);
    expect(mayBeArticle("https://notx.com/a")).toBe(true);
  });

  it("is read from a post's card and text, not from the post it quotes", () => {
    const facets = [{ index: { byteStart: 0, byteEnd: 4 }, features: [{ $type: "app.bsky.richtext.facet#link", uri: "https://other.example/a" }] }];
    expect(pagesInBlocks(post(`${PAGE}?utm_source=x`, { facets })).sort()).toEqual([PAGE, "https://other.example/a"]);
    expect(pagesInBlocks(post("x", { embed: { $type: "app.bsky.embed.record", record: { uri: "at://did:plc:a/app.bsky.feed.post/1", cid: "c" } } }))).toEqual([]);
  });
});

describe("links on ATProto", () => {
  it("count different people, whatever address they used, with their language", async () => {
    const counts = new RelayLinkCounts(valkey(), { now: () => NOW });
    for (let i = 0; i < 20; i += 1) counts.observe(did(i % 10), post(i % 2 ? PAGE : `${PAGE}/?utm_source=a`, { langs: [i % 10 < 4 ? "de" : "en"] }));
    for (let i = 0; i < 3; i += 1) counts.observe(did(i), post("https://news.example/quiet"));
    await counts.flush();
    // Below five people in one language says nothing yet.
    expect(await counts.top(10)).toEqual([{ page: PAGE, people: 6, language: "en" }]);
  });

  it("count someone who shared a page in two languages once", async () => {
    const counts = new RelayLinkCounts(valkey(), { now: () => NOW });
    for (const [lang, people] of [["en", 7], ["de", 6]] as const) for (let i = 0; i < people; i += 1) counts.observe(did(i), post(PAGE, { langs: [lang] }));
    await counts.flush();
    expect(await counts.top(10)).toEqual([{ page: PAGE, people: 7, language: "en" }]);
  });

  it("that aren't on a site the fediverse's servers listed stay out, others join the list by place", async () => {
    const cache = valkey();
    const card = { url: `${PAGE}?utm_source=m`, title: "Tides", description: "", image: null, people: 40, language: "en" };
    const relayed = [
      { page: "https://unknown.example/x", people: 900, language: "en" },
      { page: "https://news.example/other", people: 300, language: "en" },
      { page: PAGE, people: 100, language: "en" },
      { page: "https://news.example/few", people: 6, language: "en" },
    ];
    const list = await new TrendingLinks({ fediverse: { links: async () => [card] }, relayLinks: { top: async () => relayed }, cache, now: () => NOW }).list(10);
    expect(list.map(({ url, title, people, networks }) => [url, title, people, networks])).toEqual([
      [card.url, "Tides", 140, ["ap", "at"]],
      ["https://news.example/other", null, 300, ["at"]],
    ]);
  });

  it("don't stop the fediverse's from showing when they can't be read", async () => {
    const card = { url: PAGE, title: "Tides", description: "", image: null, people: 40, language: "en" };
    const links = new TrendingLinks({ fediverse: { links: async () => [card] }, relayLinks: { top: async () => { throw new Error("down"); } }, cache: valkey(), now: () => NOW });
    expect(await links.list(10)).toHaveLength(1);
  });
});

describe("posts about a page", () => {
  const status = (n: number) => ({ uri: `https://a.example/s/${n}`, visibility: "public", sensitive: false, content: "<p>So true</p>", created_at: "2026-12-26T17:00:00Z", account: { uri: `https://a.example/u/${n}`, acct: `u${n}@a.example` }, favourites_count: 1, reblogs_count: 0 });

  async function setup(refused: string[] = []) {
    const redis = valkey();
    const relay = new RelayTagPosts(redis, { by: POSTS_BY_PAGE, now: () => NOW });
    for (let i = 0; i < 4; i += 1) relay.observe(did(i), post(PAGE), ops(`3k${i}`));
    await relay.flush();
    const getJson = vi.fn(async (url: string) => {
      if (url.includes("/trends/links")) return [{ url: `${PAGE}/`, title: "Tides", history: [{ day: String(Math.floor(NOW / 86_400_000) * 86_400), accounts: "9" }] }];
      if (url.startsWith("https://trends.example/api/v1/timelines/link?") && url.endsWith(encodeURIComponent(`${PAGE}/`))) return [status(1), status(2)];
      throw new Error("HTTP 404");
    });
    const fediverse = new FediverseTrends({ servers: ["trends.example"], getJson, now: () => NOW });
    await fediverse.links();
    const bring = vi.fn(async (_: { uri: string }) => true);
    const has = vi.fn(async (_: { uri: string }) => false);
    const ok = async (id: string) => ({ ok: !refused.includes(id) }) as any;
    return { redis, getJson, bring, has, links: new LinkPosts({ redis, relayPosts: relay, fediverse, consent: { checkActor: ok, checkDid: ok }, bring, has, now: () => NOW }) };
  }

  it("come from both networks, by the address each server has for it, and only from people who agree", async () => {
    const { links, bring } = await setup([did(0), "https://a.example/u/2"]);
    const found = await links.open(`${PAGE}?utm_source=x`);
    expect(found.filter(({ protocol }) => protocol === "at")).toHaveLength(3);
    expect(found.filter(({ protocol }) => protocol === "ap")).toEqual([{ protocol: "ap", uri: "https://a.example/s/1" }]);
    expect(bring).toHaveBeenCalledTimes(4);
  });

  it("are looked up once for everyone who asks within a few minutes", async () => {
    const { links, bring } = await setup();
    const [first, second] = await Promise.all([links.open(PAGE), links.open(`${PAGE}/`)]);
    expect(second).toEqual(first);
    expect(await links.open(PAGE)).toEqual(first);
    expect(bring).toHaveBeenCalledTimes(6);
  });

  it("include those the app has already, but not those that couldn't be read", async () => {
    const { links, bring, has } = await setup();
    bring.mockResolvedValue(false);
    has.mockImplementation(async ({ uri }) => uri === "https://a.example/s/2");
    expect(await links.open(PAGE)).toEqual([{ protocol: "ap", uri: "https://a.example/s/2" }]);
  });

  it("leave when their author no longer agrees", async () => {
    const refused: string[] = [];
    const { links, redis } = await setup(refused);
    expect(await links.open(PAGE)).toHaveLength(6);
    refused.push(did(1), "https://a.example/u/1");
    for (const key of redis.plain.keys()) if (key.endsWith(":asked")) redis.plain.delete(key);
    expect(await links.open(PAGE)).toHaveLength(4);
    expect(JSON.stringify([...redis.plain])).not.toContain("https://a.example/s/1");
  });

  it("are none for an address that is no page", async () => {
    const { links, getJson } = await setup();
    getJson.mockClear();
    expect(await links.open("at://did:plc:a/b/c")).toEqual([]);
    expect(getJson).not.toHaveBeenCalled();
  });
});

it("a page is kept under a short name", () => expect(pageKey(PAGE)).toMatch(/^[\w-]{27}$/u));
