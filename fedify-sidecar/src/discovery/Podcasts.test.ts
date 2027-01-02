import { describe, expect, it, vi } from "vitest";
import { outsideJson } from "./createDiscovery.js";
import { mostOf, PodcastEpisodes, popularity } from "./PodcastEpisodes.js";
import {
  castopodEpisodes, castopodShows, funkwhaleEpisodes, peertubeEpisodes, podcastSources, seconds, trueFansEpisodes, voxportEpisodes,
  type PodcastEpisode, type PodcastPlatform, type PodcastSource,
} from "./PodcastSources.js";

const { safeGet } = vi.hoisted(() => ({ safeGet: vi.fn() }));
vi.mock("../utils/safeHttp.js", async (original) => ({ ...await original<object>(), safeGet }));

const NOW = Date.parse("2026-12-26T12:00:00Z");
const daysAgo = (days: number) => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();

const memoryCache = () => {
  const store = new Map<string, string>();
  return { get: async (key: string) => store.get(key) ?? null, set: async (key: string, value: string) => { store.set(key, value); return "OK"; } };
};

const episode = (show: string, over: Partial<PodcastEpisode> = {}): PodcastEpisode => ({
  platform: "castopod", protocol: "ap", url: `https://pods.example/@${show}/episodes/1`, title: `${show} speaks`, description: null,
  image: "https://pods.example/cover.jpg", audio: "https://pods.example/1.mp3", durationSeconds: 60, publishedAt: daysAgo(1), show,
  account: { id: `https://pods.example/@${show}`, handle: `@${show}@pods.example` }, langs: ["en"], audience: 100, plays: 0, likes: 0, ...over,
});
const source = (platform: PodcastPlatform, episodes: PodcastEpisode[], host = `${platform}.example`): PodcastSource =>
  ({ platform, host, read: async () => episodes.map((one) => ({ ...one, platform })) });
const service = (sources: PodcastSource[], over: Partial<ConstructorParameters<typeof PodcastEpisodes>[0]> = {}) =>
  new PodcastEpisodes({ sources, cache: memoryCache(), now: () => NOW, ...over });
const shows = (episodes: PodcastEpisode[]) => episodes.map(({ show }) => show);

describe("podcast platforms", () => {
  it("reads lengths written as clock time or seconds", () => {
    expect([seconds("01:04:39"), seconds("23:49"), seconds(90.4), seconds("125"), seconds("soon"), seconds(0)]).toEqual([3879, 1429, 90, 125, null, null]);
  });

  it("takes Castopod's active shows, and only a show's own episodes", () => {
    const listed = (link: string, over = {}) => ({ link, title: "A show", language: "en-us", explicit: 0, dead: 0, newestItemPubdate: NOW / 1000 - 60, ...over });
    expect(castopodShows([
      listed("https://a.example/@tides"), listed("https://b.example/@loud", { explicit: 1 }), listed("https://c.example/@over", { dead: 1 }),
      listed("https://d.example/@old", { newestItemPubdate: NOW / 1000 - 90 * 86400 }), listed("http://e.example/@plain"), null,
    ], NOW)).toEqual([{ actor: "https://a.example/@tides", title: "A show", langs: ["en"] }]);

    const item = (id: string, published = daysAgo(2)) => ({
      type: "PodcastEpisode", id, published, image: { url: "https://a.example/1.jpg" }, description: { content: "<p>About tides</p>" },
      audio: { name: "High water", duration: 1939, url: { href: "https://a.example/1.mp3", mediaType: "audio/mpeg" } },
    });
    const show = { actor: "https://a.example/@tides", title: "Tides", langs: ["en"], followers: 40 };
    const found = castopodEpisodes({ orderedItems: [
      item("https://a.example/@tides/episodes/high-water"), item("https://a.example/@other/episodes/x"), item("https://a.example/@tides/episodes/old", daysAgo(90)),
    ] }, show, NOW);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      title: "High water", description: "About tides", audio: "https://a.example/1.mp3", audience: 40, durationSeconds: 1939,
      account: { id: "https://a.example/@tides", handle: "@tides@a.example" },
    });
  });

  it("takes PeerTube videos that call themselves a podcast and that people watched or liked", () => {
    const video = (over = {}) => ({
      name: "Tides podcast 4", url: "https://tube.example/videos/watch/1", duration: 1800, nsfw: false, publishedAt: daysAgo(3), views: 30, likes: 1,
      language: { id: "fr" }, previewPath: "/lazy-static/previews/1.jpg",
      channel: { name: "tides", displayName: "Tides", url: "https://tube.example/video-channels/tides" }, ...over,
    });
    const found = peertubeEpisodes({ data: [
      video(), video({ name: "Tides 5" }), video({ nsfw: true }), video({ views: 3 }), video({ duration: 40 }), video({ isLive: true }),
    ] }, NOW);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ show: "Tides", audio: null, plays: 30, likes: 1, langs: ["fr"], image: "https://tube.example/lazy-static/previews/1.jpg" });
  });

  it("reads Funkwhale tracks, naming an account only when the feed is the server's own", () => {
    const channel = (fid: string) => ({ artist: { name: "Tides" }, actor: { fid, full_username: "tides@fw.example" }, subscriptions_count: 2, downloads_count: 1, metadata: { language: "en" } });
    const body = { results: [
      { id: 7, title: "Ebb", creation_date: daysAgo(1), is_playable: true, listen_url: "/api/v2/listen/7/", uploads: [{ duration: 61 }], downloads_count: 4 },
      { id: 8, title: "Closed", creation_date: daysAgo(1), is_playable: false },
    ] };
    const own = funkwhaleEpisodes(body, "fw.example", channel("https://fw.example/federation/actors/tides"), NOW);
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ url: "https://fw.example/library/tracks/7", audio: "https://fw.example/api/v2/listen/7/", audience: 3, plays: 4, account: { handle: "@tides@fw.example" } });
    expect(funkwhaleEpisodes(body, "fw.example", channel("https://fw.example/federation/actors/rssfeed-1"), NOW)[0]!.account).toBeNull();
  });

  it("reads TrueFans episodes, without explicit ones", () => {
    const one = (over = {}) => ({
      _id: "6b24ee61ee3f6ac7c10bc761", title: "Springs", pubDate: daysAgo(1), playCount: 12, boostCount: 4,
      enclosure: { url: "https://cdn.example/1.mp3", type: "audio/mpeg" }, itunes: { duration: "01:00:01", explicit: "no", image: "image/1.jpg" }, ...over,
    });
    const show = { slug: "tides", title: "Tides", language: "en-gb", playCount: 100, subscriptionCount: 5 };
    const found = trueFansEpisodes({ data: { episodes: [one(), one({ itunes: { explicit: "yes" } }), one({ _id: "../x" })] } }, show, NOW);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ url: "https://truefans.fm/tides/6b24ee61ee3f6ac7c10bc761", image: "https://cdn.truefans.fm/image/1.jpg", audience: 105, plays: 12, likes: 4, durationSeconds: 3601 });
  });

  it("reads VoxPort's published episodes with their show's page and likes", () => {
    const owner = { did: "did:plc:abc", pds: "https://pds.example", handle: "ada.example", avatar: "https://cdn.example/ada.jpg", followers: 900 };
    const series = [{ uri: "at://did:plc:abc/live.voxport.podcast.series/1", value: { title: "Tides", handle: "tides", language: "en" } }];
    const value = { title: "Neap", series: { uri: series[0]!.uri }, publishedAt: daysAgo(1), audioUrl: "https://cdn.example/1.mp3" };
    const found = voxportEpisodes([
      { uri: "at://e/1", value }, { uri: "at://e/2", value: { ...value, publishedAt: null } }, { uri: "at://e/3", value: { ...value, explicit: true } },
      { uri: "at://e/4", value: { ...value, series: { uri: "at://elsewhere" } } },
    ], series, owner, new Map([["at://e/1", 3]]), NOW);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ protocol: "at", url: "https://voxport.live/p/tides", likes: 3, audience: 900, image: "https://cdn.example/ada.jpg", account: { id: "did:plc:abc", handle: "ada.example" } });
  });

  it("asks only VoxPort publishers people follow whose profile carries no label that hides it", async () => {
    const asked: string[] = [];
    const answer = async (url: string) => {
      asked.push(url);
      if (url.includes("collection=live.voxport.podcast.episode&limit=200")) return { repos: ["did:plc:good", "did:plc:adult", "did:plc:new"].map((did) => ({ did })) };
      if (url.includes("listReposByCollection")) return { repos: [] };
      if (url.startsWith("https://plc.directory/")) return { service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example" }] };
      return { records: [] };
    };
    const voxport = podcastSources({
      getJson: answer, getOutsideJson: answer, cache: memoryCache(),
      ap: { fetch: vi.fn() },
      appView: async () => ({ profiles: [
        { did: "did:plc:good", followersCount: 500, labels: [] }, { did: "did:plc:adult", followersCount: 500, labels: [{ val: "porn" }] }, { did: "did:plc:new", followersCount: 2, labels: [] },
      ] }),
    } as unknown as Parameters<typeof podcastSources>[0], []).find(({ platform }) => platform === "voxport")!;
    await voxport.read(NOW);
    expect(asked.filter((url) => url.startsWith("https://plc.directory/"))).toEqual(["https://plc.directory/did:plc:good"]);
  });
});

describe("Castopod's servers", () => {
  const shown = Array.from({ length: 4 }, (_, index) => ({
    link: `https://s${index}.example/@tides`, title: `Show ${index}`, language: "en", explicit: 0, dead: 0, newestItemPubdate: Date.now() / 1000 - 60,
  }));
  const castopod = (answer: (url: string) => unknown) => podcastSources({
    getJson: async () => shown, getOutsideJson: vi.fn(), appView: vi.fn(), cache: memoryCache(),
    ap: { fetch: async ({ url }: { url: string }) => {
      const body = answer(url);
      return body ? { ok: true, body } : { ok: false, status: 502, reason: "network" };
    } },
  } as unknown as Parameters<typeof podcastSources>[0], []).find(({ platform }) => platform === "castopod")!;
  const episodes = (url: string) => ({ orderedItems: [{
    type: "PodcastEpisode", id: `${url.replace(/\?.*$/u, "")}/one`, published: new Date().toISOString(), image: { url: "https://a.example/1.jpg" }, audio: { name: "One", duration: 60, url: "https://a.example/1.mp3" },
  }] });

  it("leaves out a server that doesn't answer", async () => {
    const found = await castopod((url) => url.startsWith("https://s0.") ? null : url.endsWith("/followers") ? { totalItems: 50 } : episodes(url)).read(Date.now());
    expect(found.map(({ show }) => show).sort()).toEqual(["Show 1", "Show 2", "Show 3"]);
  });

  it("fails when none answers, so that what was kept stays", async () => {
    await expect(castopod(() => null).read(Date.now())).rejects.toThrow("network");
    await expect(castopod((url) => url.endsWith("/followers") ? { totalItems: 50 } : null).read(Date.now())).rejects.toThrow("network");
  });
});

describe("PodcastEpisodes", () => {
  it("measures an episode against the most of its platform, and by how many people stand behind it", () => {
    const of = (over: Partial<PodcastEpisode>, others: Partial<PodcastEpisode>[] = []) => {
      const one = episode("x", { publishedAt: daysAgo(5), ...over });
      return popularity(one, mostOf([one, ...others.map((other) => episode("y", { platform: one.platform, ...other }))]), NOW);
    };
    // More of either counts, a like for more than a play, and age takes away.
    const most = [{ audience: 5000, plays: 2000, likes: 100 }];
    const usual = of({ audience: 500, plays: 50 }, most);
    expect(of({ audience: 2000, plays: 50 }, most)).toBeGreaterThan(usual);
    expect(of({ audience: 500, plays: 40, likes: 10 }, most)).toBeGreaterThan(usual);
    expect(of({ audience: 500, plays: 50, publishedAt: daysAgo(15) }, most)).toBeCloseTo(usual / 2);
    // A platform that counts no plays isn't held against its shows, and the first of a tiny server stays low.
    expect(of({ audience: 5000 })).toBeCloseTo(0.5 ** 0.5);
    expect(of({ platform: "funkwhale", audience: 1, plays: 1 })).toBeLessThan(0.1);
    // A handful of plays on the whole platform hardly moves a show many follow.
    expect(of({ audience: 5000 }, [{ audience: 100, plays: 5 }])).toBeGreaterThan(of({ audience: 5000 }) * 0.8);
  });

  it("takes a new episode for as popular as its show until people had time to play it", () => {
    const most = { audience: 5000, response: 2000 };
    const at = (days: number, plays = 0) => popularity(episode("x", { audience: 5000, plays, publishedAt: daysAgo(days) }), most, NOW);
    expect(at(0)).toBeCloseTo(1);
    expect(at(4)).toBeLessThan(at(2) / 2);
    expect(at(4, 2000)).toBeCloseTo(0.5 ** 0.4);
  });

  it("puts platforms in one order, one episode of each show", async () => {
    const podcasts = service([
      source("funkwhale", [episode("tiny", { audience: 1 })]),
      source("castopod", [episode("a", { audience: 400 }), episode("b", { audience: 30 }), episode("a", { audience: 400, url: "https://pods.example/@a/episodes/0", publishedAt: daysAgo(9) })]),
      source("truefans", [episode("c", { audience: 9000 }), episode("d", { audience: 200 }), episode("A", { audience: 100 })]),
    ]);
    const list = await podcasts.list(10);
    expect(shows(list)).toEqual(["c", "a", "d", "b", "tiny"]);
    expect(list[1]!.publishedAt).toBe(daysAgo(1));
  });

  it("has both networks among the first three", async () => {
    const podcasts = service([
      source("castopod", [episode("a", { audience: 900 }), episode("b", { audience: 800 }), episode("c", { audience: 700 })]),
      source("voxport", [episode("at", { protocol: "at", audience: 300, publishedAt: daysAgo(40) })]),
    ]);
    expect(shows(await podcasts.list(10))).toEqual(["a", "b", "at", "c"]);
  });

  it("puts the reader's languages first", async () => {
    const podcasts = service([source("castopod", [episode("fr", { langs: ["fr"], audience: 900 }), episode("en")])]);
    expect(shows(await podcasts.list(10, null, ["en"]))).toEqual(["en", "fr"]);
  });

  it("leaves a platform out that fails or is slow, and shows it once it was read", async () => {
    let finish!: (episodes: PodcastEpisode[]) => void;
    const slow: PodcastSource = { platform: "peertube", host: "slow.example", read: () => new Promise((resolve) => { finish = resolve; }) };
    const broken: PodcastSource = { platform: "voxport", host: "broken.example", read: async () => { throw new Error("gone"); } };
    const warn = vi.fn();
    const podcasts = service([source("castopod", [episode("a")]), slow, broken], { waitMs: 30, logger: { warn } });
    expect(shows(await podcasts.list(10))).toEqual(["a"]);
    expect(warn).toHaveBeenCalled();
    finish([episode("late", { platform: "peertube" })]);
    await vi.waitFor(async () => expect(shows(await podcasts.list(10))).toContain("late"));
  });

  it("applies this server's blocks to platforms, accounts and the hosts of sound and pictures, each time", async () => {
    const blocked = new Set<string>();
    const podcasts = service([
      source("castopod", [
        episode("a", { url: "https://one.example/@a/1", account: { id: "https://one.example/@a", handle: null } }),
        episode("b", { audio: "https://sound.example/1.mp3" }),
      ]),
      source("truefans", [episode("c")]),
      source("voxport", [episode("d", { account: { id: "did:plc:d", handle: null }, server: "https://pds.example" })]),
    ], { screen: { isDomainBlocked: async (host) => blocked.has(host) } });
    expect(shows(await podcasts.list(10)).sort()).toEqual(["a", "b", "c", "d"]);
    expect((await podcasts.list(10)).some((one) => "server" in one)).toBe(false);
    blocked.add("one.example").add("sound.example").add("truefans.example").add("pds.example");
    expect(await podcasts.list(10)).toEqual([]);
  });

  it("reads nothing from a server this one blocks, nor through a redirect to it", async () => {
    safeGet.mockImplementation(async (url: string, options: { allowHop(url: URL): Promise<boolean> }) => {
      for (const hop of [url, "https://moved.example/x"]) if (!(await options.allowHop(new URL(hop)))) return null;
      return { statusCode: 200, contentType: "application/json", link: "", url: new URL(url), body: Buffer.from("{}"), truncated: false };
    });
    const blocked = new Set<string>();
    const read = outsideJson("test", { isDomainBlocked: async (host) => blocked.has(host) });
    expect(await read("https://pds.example/xrpc/x")).toEqual({});
    for (const host of ["pds.example", "moved.example"]) {
      blocked.clear();
      blocked.add(host);
      await expect(read("https://pds.example/xrpc/x")).rejects.toThrow("no answer from pds.example");
    }
  });
});
