import { describe, expect, it, vi } from "vitest";
import type { AtIngressEvent } from "../at-adapter/ingress/AtIngressEvents.js";
import { StoriesToPod, ownStoryEventsOf, storyEventsOf, type StoriesToPodDeps } from "./StoriesToPod.js";
import { storyFromActivityPub, storyFromRecord, storyNoticeOf } from "./StoryFormats.js";

const NOW = Date.parse("2026-12-28T20:00:00Z");
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const CID = "bafkreibm6jg3ux5qumhcn2b3flc3tyu6dmlb4xa7u5bf44yegnrjhc4yeq";
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const blob = (mimeType = "image/jpeg") => ({ $type: "blob", ref: { $link: CID }, mimeType, size: 1000 });
const spark = (over: Record<string, unknown> = {}) => ({
  $type: "so.sprk.story.post",
  media: { $type: "so.sprk.media.image", image: blob(), alt: "Waves", aspectRatio: { width: 1080, height: 1920 } },
  createdAt: at(60),
  ...over,
});
const read = (collection: string, value: unknown) => storyFromRecord(DID, collection, "3mabcdefghi2a", value, NOW);

const ACTOR = "https://pixel.example/users/ada";
const STORY = "https://pixel.example/stories/ada/9";
const KEY = "k".repeat(43);
const add = (over: Record<string, unknown> = {}) => ({
  id: "https://pixel.example/stories/ada/9/activity", type: "Add", actor: ACTOR,
  object: { id: STORY, type: "Story", object: `bear:?t=${KEY}&u=https://pixel.example/api/stories/ada/9` }, ...over,
});
const document = (over: Record<string, unknown> = {}) => ({
  id: STORY, type: "Story", attributedTo: ACTOR, published: at(30), expiresAt: at(-1410), duration: 7,
  attachment: { type: "Image", url: "https://files.example/a.jpg", mediaType: "image/jpeg" },
  overlays: [{ type: "hashtag", content: "Beach" }, { type: "mention", content: "bob@x.example" }, { type: "url", content: "https://tides.example/" }],
  ...over,
});

describe("stories on ATProto", () => {
  it("reads Spark's, picture or video, with its warning and until a day after it was posted", () => {
    expect(read("so.sprk.story.post", spark({ labels: { values: [{ val: "nudity" }, { val: "porn" }] } }))).toEqual({
      uri: `at://${DID}/so.sprk.story.post/3mabcdefghi2a`, author: DID, type: "image", media: { cid: CID }, mediaType: "image/jpeg",
      alt: "Waves", text: "", warning: "sexual", seconds: null, width: 1080, height: 1920, createdAt: at(60), expiresAt: at(60 - 1440),
    });
    const video = spark({ media: { $type: "so.sprk.media.video", video: blob("video/mp4") } });
    expect(read("so.sprk.story.post", video)).toMatchObject({ type: "video", alt: "" });
  });

  it("reads Flashes', which can end sooner, and Grain's, whose clip has a cover", () => {
    const flashes = { image: blob(), text: "#Beach", createdAt: at(60), expiresInMinutes: 90 };
    expect(read("blue.flashes.story.post", flashes)).toMatchObject({ text: "#Beach", expiresAt: at(-30) });
    expect(read("blue.flashes.story.post", { ...flashes, expiresInMinutes: 30 })).toBeNull();
    expect(read("blue.flashes.story.post", { ...flashes, expiresInMinutes: 99_999 })).toMatchObject({ expiresAt: at(60 - 1440) });
    const grain = { media: blob(), alt: "Dunes", aspectRatio: { width: 3, height: 4 }, createdAt: at(1), links: [{ tag: "Sand" }, { did: DID }] };
    expect(read("social.grain.story", grain)).toMatchObject({ type: "image", alt: "Dunes", text: "#Sand" });
    expect(read("social.grain.story", { ...grain, video: { file: blob("video/mp4"), duration: 6200 } })).toMatchObject({ type: "video", seconds: 7 });
  });

  it("leaves out what is over, says no time, or has no picture; a date to come counts as now", () => {
    expect(read("so.sprk.story.post", spark({ createdAt: at(1441) }))).toBeNull();
    expect(read("so.sprk.story.post", spark({ createdAt: "soon" }))).toBeNull();
    expect(read("so.sprk.story.post", spark({ media: {} }))).toBeNull();
    expect(read("so.sprk.story.post", spark({ media: { image: blob("text/html") } }))).toBeNull();
    expect(read("app.bsky.feed.post", spark())).toBeNull();
    expect(read("so.sprk.story.post", spark({ createdAt: at(-600) }))).toMatchObject({ createdAt: at(0), expiresAt: at(-1440) });
  });
});

describe("stories on ActivityPub", () => {
  it("knows a notice, whose address and key must be on the sender's own server", () => {
    expect(storyNoticeOf(add(), ACTOR)).toEqual({ kind: "add", uri: STORY, url: "https://pixel.example/api/stories/ada/9", key: KEY });
    expect(storyNoticeOf({ type: "Delete", object: { id: STORY, type: "Story" } }, ACTOR)).toEqual({ kind: "delete", uri: STORY });
    const other = { id: STORY, type: "Story", object: `bear:?t=${KEY}&u=https://elsewhere.example/9` };
    expect(storyNoticeOf(add({ object: other }), ACTOR)).toEqual({ kind: "none" });
    expect(storyNoticeOf(add({ object: { ...other, object: STORY } }), ACTOR)).toEqual({ kind: "none" });
    expect(storyNoticeOf(add(), "https://elsewhere.example/users/eve")).toEqual({ kind: "none" });
    expect(storyNoticeOf({ type: "Add", object: { type: "Note" } }, ACTOR)).toBeNull();
    expect(storyNoticeOf({ type: "Delete", object: STORY }, ACTOR)).toBeNull();
  });

  it("takes the story its server gives only when it is the one announced, by the same person", () => {
    const notice = { uri: STORY };
    expect(storyFromActivityPub(document(), notice, ACTOR, NOW)).toEqual({
      uri: STORY, author: ACTOR, type: "image", media: { url: "https://files.example/a.jpg" }, mediaType: "image/jpeg", alt: "",
      text: "#Beach https://tides.example/", warning: null, seconds: 7, width: null, height: null, createdAt: at(30), expiresAt: at(-1410),
    });
    expect(storyFromActivityPub(document({ id: `${STORY}0` }), notice, ACTOR, NOW)).toBeNull();
    expect(storyFromActivityPub(document({ attributedTo: "https://pixel.example/users/eve" }), notice, ACTOR, NOW)).toBeNull();
    expect(storyFromActivityPub(document({ expiresAt: at(1) }), notice, ACTOR, NOW)).toBeNull();
    expect(storyFromActivityPub(document({ attachment: { type: "Image", url: "http://files.example/a.jpg" } }), notice, ACTOR, NOW)).toBeNull();
  });
});

function setup(over: Partial<StoriesToPodDeps> = {}) {
  const told: { stories: { uri: string; media: string }[]; gone: unknown[] }[] = [];
  const pod = vi.fn(async (_url: unknown, init?: RequestInit) => {
    told.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  });
  const deps: StoriesToPodDeps = {
    podUrl: "http://pod:3000", podToken: "secret", now: () => NOW, fetchImpl: pod as unknown as typeof fetch,
    resolvePdsEndpoint: vi.fn(async () => "https://pds.example"),
    listOriginRecords: vi.fn(async () => ({ status: "found" as const, records: [] })),
    fetchOrigin: vi.fn(async () => ({ status: 200, text: async () => JSON.stringify(document()) })),
    isDomainBlocked: vi.fn(async () => false), checkDomainRateLimit: vi.fn(async () => true), isRefused: vi.fn(async () => false),
    logger: { warn: vi.fn() }, ...over,
  };
  return { deps, told, pod, stories: new StoriesToPod(deps) };
}
const commit = (operation: string, rkey: string, record: unknown = spark()) =>
  ({ did: DID, eventType: "#commit", commit: { operation, collection: "so.sprk.story.post", rkey, record } }) as unknown as AtIngressEvent;

describe("passing them on to the Pod", () => {
  it("picks the story events out of each topic", () => {
    const message = (value: unknown) => Buffer.from(JSON.stringify(value));
    expect(storyEventsOf(message(commit("create", "a")))).toHaveLength(1);
    expect(storyEventsOf(message({ eventType: "#commit", commit: { collection: "app.bsky.feed.post", record: { text: "a story" } } }))).toEqual([]);
    expect(storyEventsOf(message({ did: DID, eventType: "#account", account: { active: false } }))).toHaveLength(1);
    expect(storyEventsOf(message({ did: DID, eventType: "#account", account: { active: true } }))).toEqual([]);
    expect(storyEventsOf(Buffer.from("a story, not JSON"))).toEqual([]);
    const own = { did: DID, rev: "1", emittedAt: at(0), ops: [{ action: "create", collection: "so.sprk.story.post", rkey: "a", record: spark() }, { action: "create", collection: "app.bsky.feed.post", rkey: "b" }] };
    expect(ownStoryEventsOf(message(own))).toMatchObject([{ did: DID, commit: { operation: "create", rkey: "a" } }]);
  });

  it("sends a batch as it stands at its end, each file with its address", async () => {
    const { stories, told } = setup();
    const [answer] = await stories.forwardBatch([commit("create", "a"), commit("create", "b"), commit("delete", "a"), commit("create", "old", spark({ createdAt: at(2000) }))]);
    expect(answer).toMatchObject({ success: true });
    expect(told).toEqual([{
      stories: [expect.objectContaining({ uri: `at://${DID}/so.sprk.story.post/b`, media: `https://pds.example/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aabcdefghijklmnopqrstuvwx&cid=${CID}` })],
      gone: [{ author: DID, uri: `at://${DID}/so.sprk.story.post/a` }],
    }]);
    // An account that is gone takes everything with it.
    await stories.forwardBatch([commit("create", "c"), { did: DID, eventType: "#account", account: { active: false } } as unknown as AtIngressEvent]);
    expect(told[1]).toEqual({ stories: [], gone: [{ author: DID }] });
  });

  it("asks for the same events again when the Pod is down, and leaves out what isn't allowed here", async () => {
    const down = setup({ fetchImpl: (async () => new Response("", { status: 503 })) as unknown as typeof fetch });
    expect(await down.stories.forwardBatch([commit("create", "a")])).toMatchObject([{ success: false, statusCode: 503 }]);
    const { stories, told } = setup({ isRefused: async () => true });
    expect(await stories.forwardBatch([commit("create", "a")])).toMatchObject([{ success: true }]);
    expect(told).toEqual([]);
  });

  it("asks again while an author's server can't be found, for ten minutes at most", async () => {
    const { stories, told } = setup({ resolvePdsEndpoint: async (did) => { if (did === DID) throw new Error("directory down"); return "https://pds.example"; } });
    const since = (minutes: number, did = DID) => ({ ...commit("create", "a"), did, verifiedAt: at(minutes) }) as AtIngressEvent;
    expect(await stories.forwardBatch([since(1)])).toMatchObject([{ success: false }]);
    expect(await stories.forwardBatch([since(11), since(11, "did:web:else.example")])).toMatchObject([{ success: true }]);
    expect(told[0]!.stories).toHaveLength(1);
  });

  it("fetches an announced story with its key, and passes a Delete on", async () => {
    const { stories, deps, told } = setup();
    expect(await stories.receive({ type: "Like", object: STORY }, ACTOR)).toBeNull();
    expect(await stories.receive(add(), ACTOR)).toEqual({ success: true });
    expect(deps.fetchOrigin).toHaveBeenCalledWith("https://pixel.example/api/stories/ada/9", expect.objectContaining({ authorization: `Bearer ${KEY}` }), expect.anything());
    expect(told[0]).toMatchObject({ stories: [{ uri: STORY, media: "https://files.example/a.jpg" }], gone: [] });
    expect(await stories.receive({ type: "Delete", object: { id: STORY, type: "Story" } }, ACTOR)).toEqual({ success: true });
    expect(told[1]).toEqual({ stories: [], gone: [{ author: ACTOR, uri: STORY }] });
  });

  it("takes one that came to several inboxes once, and again only after a failure", async () => {
    const { stories, deps, told } = setup();
    vi.mocked(deps.fetchOrigin).mockResolvedValueOnce({ status: 503, text: async () => "" });
    expect(await stories.receive(add(), ACTOR)).toMatchObject({ success: false });
    expect(await Promise.all([stories.receive(add(), ACTOR), stories.receive(add(), ACTOR)])).toEqual([{ success: true }, { success: true }]);
    await stories.receive(add(), ACTOR);
    expect(deps.fetchOrigin).toHaveBeenCalledTimes(2);
    expect(told).toHaveLength(1);
    const broken = setup({ isDomainBlocked: vi.fn(async () => false).mockRejectedValueOnce(new Error("store down")) });
    expect(await broken.stories.receive(add(), ACTOR)).toEqual({ success: false, error: "store down" });
    expect(await broken.stories.receive(add(), ACTOR)).toEqual({ success: true });
  });

  it("tries again later when a server doesn't answer, and not when the story is gone or makes no sense", async () => {
    const answers = (status: number, text = "") => setup({ fetchOrigin: async () => ({ status, text: async () => text }) });
    expect(await answers(503).stories.receive(add(), ACTOR)).toMatchObject({ success: false });
    expect(await setup({ checkDomainRateLimit: async () => false }).stories.receive(add(), ACTOR)).toMatchObject({ success: false });
    for (const { stories, told } of [answers(404), answers(200, "<html>"), answers(200, "{}")]) {
      expect(await stories.receive(add(), ACTOR)).toEqual({ success: true });
      expect(told).toEqual([]);
    }
  });

  it("reads what someone has up from their own repo, once in five minutes", async () => {
    let now = NOW;
    const listOriginRecords = vi.fn(async (_did: string, collection: string) => ({
      status: "found" as const,
      records: collection === "so.sprk.story.post" ? [{ uri: `at://${DID}/${collection}/3mabcdefghi2a`, value: spark() }, { uri: `at://${DID}/${collection}/3mabcdefghi22`, value: spark({ createdAt: at(3000) }) }] : [],
    }));
    const { stories } = setup({ listOriginRecords, now: () => now });
    expect(await stories.ofAccount(DID)).toMatchObject([{ uri: `at://${DID}/so.sprk.story.post/3mabcdefghi2a` }]);
    await stories.ofAccount(DID);
    expect(listOriginRecords).toHaveBeenCalledTimes(3);
    now += 5 * 60_000 + 1;
    listOriginRecords.mockResolvedValueOnce({ status: "failed", reason: "down" } as never);
    expect(await stories.ofAccount(DID)).toBeNull();
    now += 31_000;
    expect(await stories.ofAccount(DID)).toHaveLength(1);
    // Something new from them: the next look is a fresh one.
    listOriginRecords.mockClear();
    await stories.forwardBatch([commit("delete", "3mabcdefghi2a")]);
    await stories.ofAccount(DID);
    expect(listOriginRecords).toHaveBeenCalledTimes(3);
  });
});
