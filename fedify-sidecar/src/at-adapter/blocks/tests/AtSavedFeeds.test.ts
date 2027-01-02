/**
 * Saved and pinned feeds kept as Bluesky keeps them (savedFeedsPrefV2 in the
 * account's private preferences), changed one feed at a time for ActivityPods.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { AtActorPreferencesService, InMemoryAtActorPreferencesStore } from "../AtActorPreferencesService.js";
import { registerAtBlockInternalRoutes } from "../AtBlockInternalRoutes.js";
import {
  applySavedFeedChange,
  savedFeedsOf,
  savedFeedTypeOf,
  SAVED_FEEDS_PREF_V1,
  SAVED_FEEDS_PREF_V2,
  validateSavedFeedChange,
} from "../AtSavedFeeds.js";

const ALICE = "did:plc:alice";
const TOKEN = "internal-secret";
const FEED = "at://did:plc:creator/app.bsky.feed.generator/cats";
const FEED2 = "at://did:plc:creator/app.bsky.feed.generator/dogs";
const LIST = "at://did:plc:creator/app.bsky.graph.list/3kfriends";
const binding: any = { canonicalAccountId: "https://pod.example/alice", atprotoDid: ALICE, atprotoSource: "local", atprotoManaged: true, status: "active" };
const identityRepo = {
  getByAtprotoDid: vi.fn(async (did: string) => (did === ALICE ? binding : null)),
  getByCanonicalAccountId: vi.fn(async (id: string) => (id === binding.canonicalAccountId ? binding : null)),
};

function service() {
  const store = new InMemoryAtActorPreferencesStore();
  const notifier = { notify: vi.fn(async () => undefined) };
  return { store, notifier, prefs: new AtActorPreferencesService({ store, identityRepo, notifier }) };
}

describe("saved feed values", () => {
  it("accepts only feeds, lists and the Following timeline", () => {
    expect(savedFeedTypeOf(FEED)).toBe("feed");
    expect(savedFeedTypeOf(LIST)).toBe("list");
    expect(savedFeedTypeOf("following")).toBe("timeline");
    expect(savedFeedTypeOf("at://did:plc:creator/app.bsky.feed.post/1")).toBeNull();
    expect(savedFeedTypeOf("https://example.com/feed")).toBeNull();
    expect(savedFeedTypeOf("at://not-a-did/app.bsky.feed.generator/x")).toBeNull();
    expect(() => validateSavedFeedChange({ type: "list", value: FEED, pinned: true })).toThrow();
    expect(() => validateSavedFeedChange({ type: "feed", value: FEED })).toThrow();
    expect(validateSavedFeedChange({ type: "feed", value: FEED, remove: true })).toEqual({ type: "feed", value: FEED, remove: true });
  });

  it("starts from Bluesky's default, or converts the old list", () => {
    expect(savedFeedsOf([]).items.map(({ type, value, pinned }) => ({ type, value, pinned }))).toEqual([
      { type: "timeline", value: "following", pinned: true },
    ]);
    const v1 = savedFeedsOf([{ $type: SAVED_FEEDS_PREF_V1, pinned: [FEED], saved: [FEED, LIST, "junk"] }]);
    expect(v1.stored).toBe(false);
    expect(v1.items.map(({ type, value, pinned }) => ({ type, value, pinned }))).toEqual([
      { type: "timeline", value: "following", pinned: true },
      { type: "feed", value: FEED, pinned: true },
      { type: "list", value: LIST, pinned: false },
    ]);
  });

  it("keeps every other preference and changes one feed", () => {
    const other = { $type: "app.bsky.actor.defs#adultContentPref", enabled: false };
    const first = applySavedFeedChange([other], { type: "feed", value: FEED, pinned: true })!;
    expect(first.preferences[0]).toEqual(other);
    expect(first.preferences[1]!["$type"]).toBe(SAVED_FEEDS_PREF_V2);
    expect(first.items.map((item) => [item.value, item.pinned])).toEqual([["following", true], [FEED, true]]);
    const id = first.items[1]!.id;
    const unpinned = applySavedFeedChange(first.preferences, { type: "feed", value: FEED, pinned: false })!;
    expect(unpinned.items[1]).toEqual({ id, type: "feed", value: FEED, pinned: false });
    expect(applySavedFeedChange(unpinned.preferences, { type: "feed", value: FEED, pinned: false })).toBeNull();
    const removed = applySavedFeedChange(unpinned.preferences, { type: "feed", value: FEED, remove: true })!;
    expect(removed.items.map((item) => item.value)).toEqual(["following"]);
    expect(applySavedFeedChange(removed.preferences, { type: "feed", value: FEED, remove: true })).toBeNull();
  });

  it("keeps entries a Bluesky app saved that ActivityPods wouldn't accept itself", () => {
    const byHandle = { id: "h", type: "feed", value: "at://alice.bsky.social/app.bsky.feed.generator/cats", pinned: true, extra: 1 };
    const later = { id: "l", type: "search", value: "cats", pinned: false };
    const prefs = [{ $type: SAVED_FEEDS_PREF_V2, items: [byHandle, later, "junk"] }];
    const result = applySavedFeedChange(prefs, { type: "feed", value: FEED, pinned: true })!;
    expect(result.items.slice(0, 2)).toEqual([byHandle, later]);
    expect(result.items[2]).toMatchObject({ type: "feed", value: FEED, pinned: true });
  });

  it("the last list counts, as in Bluesky's SDK, and a change leaves one list", () => {
    const old = { $type: SAVED_FEEDS_PREF_V2, items: [{ id: "a", type: "feed", value: FEED2, pinned: true }] };
    const current = { $type: SAVED_FEEDS_PREF_V2, items: [{ id: "b", type: "list", value: LIST, pinned: true }] };
    expect(savedFeedsOf([old, current]).items.map((item) => item.value)).toEqual([LIST]);
    const result = applySavedFeedChange([old, current], { type: "feed", value: FEED, pinned: false })!;
    expect(result.preferences.filter((pref) => pref["$type"] === SAVED_FEEDS_PREF_V2)).toHaveLength(1);
    expect(result.items.map((item) => item.value)).toEqual([LIST, FEED]);
    const v1 = savedFeedsOf([
      { $type: SAVED_FEEDS_PREF_V1, pinned: [FEED2], saved: [FEED2] },
      { $type: SAVED_FEEDS_PREF_V1, pinned: [FEED], saved: [FEED] },
    ]);
    expect(v1.items.map((item) => item.value)).toEqual(["following", FEED]);
  });

  it("writes V2 the first time even when the default already says the same", () => {
    const result = applySavedFeedChange([], { type: "timeline", value: "following", pinned: true });
    expect(result?.preferences).toHaveLength(1);
  });
});

describe("saved feeds through the service", () => {
  it("two pins at once both stay, and nothing is announced", async () => {
    const { prefs, store, notifier } = service();
    await Promise.all([
      prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED, pinned: true }),
      prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED2, pinned: true }),
      prefs.setLabelers(binding.canonicalAccountId, ["did:plc:labeler"]),
    ]);
    const { items } = await prefs.getSavedFeeds(binding.canonicalAccountId);
    expect(items.map((item) => item.value)).toEqual(["following", FEED, FEED2]);
    const stored = (await store.get(ALICE))!;
    expect(stored.some((pref) => pref["$type"] === "app.bsky.actor.defs#labelersPref")).toBe(true);
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("a pin that read the preferences first never puts them back over a Bluesky app's write", async () => {
    const store = new InMemoryAtActorPreferencesStore();
    // Every read waits a little, so without one queue the pin would read, the app would write, and the pin
    // would then write its older list over the app's.
    const slowStore = {
      get: async (did: string) => {
        const value = await store.get(did);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return value;
      },
      put: (did: string, prefs: any) => store.put(did, prefs),
    };
    const prefs = new AtActorPreferencesService({ store: slowStore, identityRepo });
    const adult = { $type: "app.bsky.actor.defs#adultContentPref", enabled: true };
    await Promise.all([
      prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED, pinned: true }),
      prefs.putPreferences({ canonicalAccountId: binding.canonicalAccountId, did: ALICE, scope: "app_password_restricted" }, [adult]),
    ]);
    // The app's put replaces every preference it can see, so it wins whichever ran first.
    const stored = (await store.get(ALICE))!;
    expect(stored.some((pref) => pref["$type"] === "app.bsky.actor.defs#adultContentPref")).toBe(true);
  });

  it("a Bluesky app sees the pins", async () => {
    const { prefs } = service();
    await prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED, pinned: true });
    const { preferences } = await prefs.getPreferences({ canonicalAccountId: binding.canonicalAccountId, did: ALICE, scope: "full" });
    const v2 = preferences.find((pref) => pref["$type"] === SAVED_FEEDS_PREF_V2) as any;
    expect(v2.items.some((item: any) => item.value === FEED && item.pinned === true)).toBe(true);
  });

  it("tells of each feed newly followed, from Paper or a Bluesky app, but not of an app's first list", async () => {
    const store = new InMemoryAtActorPreferencesStore();
    const onFeedFollowed = vi.fn();
    const prefs = new AtActorPreferencesService({ store, identityRepo, onFeedFollowed });
    const caller = { canonicalAccountId: binding.canonicalAccountId, did: ALICE, scope: "full" as const };
    const list = (...values: string[]) => [{ $type: SAVED_FEEDS_PREF_V2, items: values.map((value, id) => ({ id: String(id), type: savedFeedTypeOf(value), value, pinned: true })) }];
    await prefs.putPreferences(caller, list("following", FEED));
    expect(onFeedFollowed).not.toHaveBeenCalled();
    await prefs.putPreferences(caller, list("following", FEED, FEED2, LIST));
    expect(onFeedFollowed.mock.calls).toEqual([[ALICE, FEED2]]);
    await prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED2, pinned: false });
    await prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED, remove: true });
    expect(onFeedFollowed).toHaveBeenCalledTimes(1);
    onFeedFollowed.mockImplementation(() => { throw new Error("no counts"); });
    const { changed } = await prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: FEED, pinned: true });
    expect(changed).toBe(true);
    expect(onFeedFollowed).toHaveBeenLastCalledWith(ALICE, FEED);
  });

  it("refuses bad changes and unknown accounts", async () => {
    const { prefs } = service();
    await expect(prefs.updateSavedFeed(binding.canonicalAccountId, { type: "feed", value: "nope", pinned: true })).rejects.toMatchObject({ status: 400 });
    await expect(prefs.updateSavedFeed("https://pod.example/nobody", { type: "feed", value: FEED, pinned: true })).rejects.toMatchObject({ status: 404 });
  });

  it("internal routes need the internal token", async () => {
    const { prefs } = service();
    const server = Fastify();
    registerAtBlockInternalRoutes(server, {
      bearerToken: TOKEN,
      writeService: {} as any,
      relations: {} as any,
      identityRepo: identityRepo as any,
      preferences: prefs,
    });
    const url = `/api/internal/atproto/preferences/saved-feeds?canonicalAccountId=${encodeURIComponent(binding.canonicalAccountId)}`;
    expect((await server.inject({ method: "GET", url })).statusCode).toBe(401);
    const set = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/preferences/saved-feeds",
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { canonicalAccountId: binding.canonicalAccountId, type: "feed", value: FEED, pinned: true },
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ did: ALICE, changed: true });
    const bad = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/preferences/saved-feeds",
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { canonicalAccountId: binding.canonicalAccountId, type: "feed", value: LIST, pinned: true },
    });
    expect(bad.statusCode).toBe(400);
    const read = await server.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(read.json().items.map((item: any) => item.value)).toEqual(["following", FEED]);
  });
});
