import { describe, expect, it, vi } from "vitest";
import { videoServerRelays } from "../federation/relay/ApRelaySubscriptionService.js";
import { ClipVideos, videosIn } from "./ClipVideos.js";
import { TagPosts, type TagPostsRedis } from "./TagPosts.js";

const NOW = Date.UTC(2026, 11, 28, 12);
const video = (n: number, over: Record<string, unknown> = {}) => ({
  url: `https://tube.example/videos/watch/${n}`, account: { url: `https://tube.example/accounts/a${n}` },
  duration: 40, nsfw: false, isLive: false, publishedAt: new Date(NOW - n * 60_000).toISOString(), views: 3, likes: 0, ...over,
});
const uri = (n: number) => `https://tube.example/videos/watch/${n}`;

function redis() {
  const store = new Map<string, string>();
  return {
    store,
    exists: async (key: string) => Number(store.has(key)),
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string, _ex: "EX", _seconds: number, nx?: "NX") => (nx && store.has(key) ? null : (store.set(key, value), "OK")),
    incr: async (key: string) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
  };
}

function setup({ short = [] as unknown[], popular = [] as unknown[], sorts = true, refused = [] as string[], here = [] as string[] } = {}) {
  const kept = redis();
  const asked: URL[] = [];
  const blocked = new Set(["blocked.example"]);
  const getJson = vi.fn(async (address: string) => {
    const url = new URL(address);
    asked.push(url);
    if (url.searchParams.get("sort") === "-views" && !sorts) throw new Error("HTTP 400");
    return { data: url.searchParams.get("durationMax") === "180" ? short : popular };
  });
  const bring = vi.fn(async (_post: { uri: string }) => true);
  const videos = new ClipVideos({
    redis: kept, getJson, bring, has: async ({ uri: at }) => here.includes(at), now: () => NOW,
    consent: { checkActor: async (id: string) => (refused.includes(id) ? { ok: false, reason: "not_indexable" } : { ok: true }) as never },
    screen: { isDomainBlocked: async (host: string) => blocked.has(host) } as never,
  });
  return { videos, blocked, refused, bring, asked, kept, brought: () => bring.mock.calls.map(([post]) => post.uri) };
}

describe("PeerTube videos for Clips", () => {
  it("leaves out what a feed can't show, and an account on another server than its video", () => {
    expect(videosIn({ data: [
      video(1), video(2, { nsfw: true }), video(3, { isLive: true }), video(4, { duration: 3601 }), video(5, { duration: 0 }),
      video(6, { account: { url: "https://other.example/accounts/a" } }), video(7, { nsfw: undefined }), null,
    ] }).map((found) => found.uri)).toEqual([uri(1)]);
    expect(videosIn("no answer")).toEqual([]);
  });

  it("takes in short ones and popular ones of any length, one an account, by those who may be shown", async () => {
    const { videos, brought } = setup({
      short: [video(1), video(2, { account: { url: "https://tube.example/accounts/a1" } }), video(3), video(4, { duration: 200 }),
        video(5, { url: "https://blocked.example/videos/watch/5", account: { url: "https://blocked.example/accounts/a5" } })],
      popular: [video(20, { duration: 1500, views: 900 }), video(21, { duration: 1500, views: 5 }), video(22, { duration: 900, likes: 400 })],
      refused: ["https://tube.example/accounts/a3"],
    });
    await videos.refresh();
    expect(brought()).toEqual([uri(22), uri(20), uri(1)]);
    expect(await videos.list(10)).toEqual([{ uri: uri(22), seconds: 900 }, { uri: uri(20), seconds: 1500 }]);
    // The next one to ask finds the search was read just now.
    await videos.refresh();
    expect(brought()).toHaveLength(3);
  });

  it("does without sorting by views, and lists popular ones already here without reading them again", async () => {
    const { videos, asked, brought } = setup({ sorts: false, popular: [video(20, { duration: 1500, views: 900 })], here: [uri(20)] });
    await videos.refresh();
    expect(asked.map((url) => url.searchParams.get("sort")).sort()).toEqual(["-publishedAt", "-publishedAt", "-views"]);
    expect(brought()).toEqual([]);
    expect(await videos.list(10)).toEqual([{ uri: uri(20), seconds: 1500 }]);
  });

  it("no longer lists a video whose server was blocked since", async () => {
    const { videos, blocked } = setup({ popular: [video(20, { views: 900 })] });
    await videos.refresh();
    expect(await videos.list(10)).toHaveLength(1);
    blocked.add("tube.example");
    expect(await videos.list(10)).toEqual([]);
  });

  it("lets go of a video whose account no longer agrees to be shown, also when nothing new is found", async () => {
    const popular = [video(20, { views: 900 }), video(21, { views: 800 })];
    const { videos, refused, kept } = setup({ popular });
    await videos.refresh();
    refused.push("https://tube.example/accounts/a20");
    popular.length = 0;
    kept.store.delete("discovery:clip-videos:read:v1");
    await videos.refresh();
    expect((await videos.list(10)).map((found) => found.uri)).toEqual([uri(21)]);
  });

  it("finds a hashtag's videos of any length when someone opens it", async () => {
    const { videos, asked, bring } = setup({ popular: [video(30, { duration: 1500 })] });
    const kept = redis();
    const tags = new TagPosts({ redis: kept as TagPostsRedis, videos, bring, consent: { checkActor: async () => ({ ok: true }), checkDid: async () => ({ ok: true }) } as never, now: () => NOW });
    expect(await tags.open("linux")).toBe(1);
    expect(asked[0]!.searchParams.get("tagsOneOf[]")).toBe("linux");
    expect(asked[0]!.searchParams.has("durationMax")).toBe(false);
  });
});

it("follows the short-video servers' feeds, or none", () => {
  expect(videoServerRelays(undefined)).toEqual(["https://relay.fedi.buzz/instance/loops.video", "https://relay.loopsplatform.com/actor"]);
  expect(videoServerRelays(" Loops.video, clips.example, not a host,https://x.example ")).toEqual([
    "https://relay.fedi.buzz/instance/loops.video", "https://relay.loopsplatform.com/actor", "https://relay.fedi.buzz/instance/clips.example",
  ]);
  expect(videoServerRelays("clips.example")).toEqual(["https://relay.fedi.buzz/instance/clips.example"]);
  expect(videoServerRelays("none")).toEqual([]);
});
