import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { AuthorPosts } from "./AuthorPosts.js";
import type { TagPostsRedis } from "./TagPosts.js";
import { registerDiscoveryRoutes } from "./routes.js";

const NOW = Date.UTC(2026, 11, 24, 12);
const DID = `did:plc:${"a".repeat(24)}`;
const ACTOR = "https://a.example/users/ada";
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();
const atPost = (hours: number) => `at://${DID}/app.bsky.feed.post/${hours}`;
const entry = (hours: number, extra: object = {}) => ({ post: { uri: atPost(hours), record: { createdAt: ago(hours) } }, ...extra });

function setup(options: { json?: Record<string, unknown>; feeds?: Record<string, unknown>; docs?: Record<string, unknown> } = {}) {
  const store = new Map<string, string>();
  const redis: TagPostsRedis = {
    exists: async (key) => Number(store.has(key)),
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => (store.set(key, value), "OK"),
    incr: async (key) => { const next = Number(store.get(key) ?? 0) + 1; store.set(key, String(next)); return next; },
    expire: async () => 1,
  };
  const clock = { now: NOW };
  const bring = vi.fn(async (_: { uri: string }) => true);
  const appView = vi.fn(async (_: string, params: Record<string, string | string[]>) => {
    const page = options.feeds?.[String(params["cursor"] ?? "")];
    if (!page) throw new Error("HTTP 502");
    return page;
  });
  const fetch = vi.fn(async ({ url }: { url: string }) => url in (options.docs ?? {})
    ? { ok: true as const, body: options.docs![url], finalUrl: url }
    : { ok: false as const, status: 404, reason: "remote-status" });
  const getJson = vi.fn(async (url: string) => {
    if (!(url in (options.json ?? {}))) throw new Error("HTTP 404");
    return options.json![url];
  });
  const posts = new AuthorPosts({
    redis, bring, getJson, appView, ap: { fetch }, now: () => clock.now,
    screen: { isDomainBlocked: async (host: string) => host === "blocked.example" } as any,
  });
  return { posts, getJson, bring, appView, fetch, store, clock, brought: () => bring.mock.calls.map(([post]) => post.uri) };
}

it("lists a Bluesky account's own posts, then older ones as the reader gets there", async () => {
  const { posts, appView, brought, clock } = setup({
    feeds: {
      "": { feed: [entry(1), { ...entry(9), post: { uri: "at://did:plc:other/app.bsky.feed.post/1", record: { createdAt: ago(900) } }, reason: { indexedAt: ago(2) } }], cursor: "two" },
      two: { feed: [entry(3), entry(4)], cursor: "three" },
      three: { feed: [entry(8)] },
    },
  });
  expect(await posts.open(DID)).toEqual({ uris: [atPost(1)], through: ago(2), more: true, read: true });
  await vi.waitFor(() => expect(brought()).toEqual([atPost(1)]));
  // Still within what is listed: nothing is asked for.
  expect(await posts.open(DID, ago(1))).toEqual({ uris: [], through: ago(2), more: true, read: true });
  expect(appView).toHaveBeenCalledTimes(1);
  expect(await posts.open(DID, ago(2))).toEqual({ uris: [atPost(3), atPost(4)], through: ago(4), more: true, read: true });
  expect(await posts.open(DID, ago(4))).toEqual({ uris: [atPost(8)], through: ago(8), more: false, read: true });
  // Opened again soon, the listing is reused; later the newest are listed again.
  clock.now += 60_000;
  expect(await posts.open(DID)).toEqual({ uris: [], through: ago(8), more: false, read: true });
  expect(appView).toHaveBeenCalledTimes(3);
  clock.now += 5 * 60_000;
  expect(await posts.open(DID)).toMatchObject({ uris: [atPost(1)], through: ago(2) });
});

it("goes past a first page with only reposts", async () => {
  const { posts } = setup({ feeds: { "": { feed: [entry(1, { reason: { indexedAt: ago(1) } })], cursor: "two" }, two: { feed: [entry(3)] } } });
  expect(await posts.open(DID)).toEqual({ uris: [atPost(3)], through: ago(3), more: false, read: true });
});

it("reads a fediverse account's outbox: its posts and own threads, not reposts, replies to others, what is left of deleted ones or chat keys", async () => {
  const note = (n: number, extra: object = {}) => ({
    type: "Create", published: ago(n), object: { type: "Note", id: `${ACTOR}/statuses/${n}`, url: `https://a.example/@ada/${n}`, attributedTo: ACTOR, ...extra },
  });
  const { posts, brought } = setup({
    docs: {
      [ACTOR]: { id: ACTOR, outbox: `${ACTOR}/outbox` },
      [`${ACTOR}/outbox`]: { type: "OrderedCollection", first: `${ACTOR}/outbox?page=true` },
      [`${ACTOR}/outbox?page=true`]: {
        orderedItems: [note(1), note(2, { inReplyTo: `${ACTOR}/statuses/1` }), note(3, { inReplyTo: "https://b.example/1" }), note(3, { type: "Tombstone" }), note(3, { type: ["Object", "KeyPackage"] }), { type: "Announce", published: ago(4), object: "https://b.example/2" }],
        next: `${ACTOR}/outbox?page=2`,
      },
    },
  });
  const uris = [`${ACTOR}/statuses/1`, `${ACTOR}/statuses/2`];
  expect(await posts.open(ACTOR)).toEqual({ uris, through: ago(4), more: true, read: true });
  await vi.waitFor(() => expect(brought()).toEqual(uris));
});

it("says when nothing could be read, and never asks a blocked server", async () => {
  const none = { uris: [], through: null, more: false, read: false };
  const { posts, fetch } = setup({ docs: { [ACTOR]: { id: ACTOR, outbox: "https://other.example/outbox" } } });
  expect(await posts.open(DID)).toEqual(none);
  expect(await posts.open(ACTOR)).toEqual(none);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await posts.open("https://blocked.example/users/ada")).toEqual(none);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("lists what a community passed on: posts by anyone, not comments, each with its time", async () => {
  const group = "https://c.example/c/games";
  const announce = (object: unknown, extra: object = {}) => ({ type: "Announce", actor: group, object, ...extra });
  const page = (n: number, extra: object = {}) => ({ type: "Page", id: `https://b.example/post/${n}`, published: ago(n), ...extra });
  const { posts, brought, fetch } = setup({
    docs: {
      [group]: { id: group, type: "Group", outbox: `${group}/outbox` },
      [`${group}/outbox`]: {
        orderedItems: [
          announce({ type: "Create", object: page(1) }),
          announce("https://d.example/notes/2", { published: ago(2) }),
          announce(page(3, { inReplyTo: "https://b.example/post/1" })),
          announce({ type: "Like", object: "https://b.example/post/1" }, { published: ago(3) }),
          announce(page(4), { actor: "https://e.example/c/other" }),
          announce(page(-5)),
        ],
      },
      [ACTOR]: { id: ACTOR, type: "Person", outbox: `${ACTOR}/outbox` },
    },
  });
  const listed = [
    { uri: "https://b.example/post/1", at: ago(1) },
    { uri: "https://d.example/notes/2", at: ago(2) },
    { uri: "https://b.example/post/-5", at: ago(0) },
  ];
  expect(await posts.community(group)).toEqual({ posts: listed, read: true });
  await vi.waitFor(() => expect(brought()).toEqual(listed.map(({ uri }) => uri)));
  // Asked again soon, its server is left alone.
  expect(await posts.community(group)).toEqual({ posts: listed, read: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await posts.community(ACTOR)).toEqual({ posts: [], read: false });
  expect(await posts.community("https://blocked.example/c/games")).toEqual({ posts: [], read: false });
});

it("says that a community is empty only when its outbox has nothing at all", async () => {
  const group = "https://c.example/c/games";
  const read = (outbox: object) => setup({ docs: { [group]: { id: group, type: "Group", outbox: `${group}/outbox` }, [`${group}/outbox`]: outbox } }).posts.community(group);
  const none = { posts: [], read: true };
  expect(await read({ orderedItems: [] })).toEqual({ ...none, empty: true });
  expect(await read({ totalItems: 0, first: { type: "OrderedCollectionPage", orderedItems: [] } })).toEqual({ ...none, empty: true });
  const comment = { type: "Announce", actor: group, published: ago(1), object: { type: "Note", id: "https://b.example/2", inReplyTo: "https://b.example/1" } };
  for (const outbox of [{ orderedItems: [comment] }, { orderedItems: [], next: `${group}/outbox?page=2` }, { totalItems: 4 }, { totalItems: 4, first: { orderedItems: [] } }]) expect(await read(outbox)).toEqual(none);
});

it("takes in no more than the hour allows", async () => {
  const { posts, bring, store } = setup({ feeds: { "": { feed: [entry(1), entry(2)] } } });
  store.set(`discovery:author-posts:hour:v1:${NOW / 3_600_000}`, "2000");
  expect((await posts.open(DID)).uris).toHaveLength(2);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(bring).not.toHaveBeenCalled();
});

const TAGS = { type: "Collection", items: [{ type: "Hashtag", name: "#ExpiredFilm", href: "https://a.example/@ada/tagged/ExpiredFilm" }, { type: "Hashtag", name: "#expiredfilm" }, { type: "Hashtag", name: "#Leeds" }, { type: "Link", name: "no" }] };

it("reads a fediverse account's pinned posts and featured hashtags, with its server's counts", async () => {
  const pin = (n: number, extra: object = {}) => ({ type: "Note", id: `${ACTOR}/statuses/${n}`, attributedTo: ACTOR, ...extra });
  const { posts, brought, fetch } = setup({
    docs: {
      [ACTOR]: { id: ACTOR, preferredUsername: "ada", featured: `${ACTOR}/collections/featured`, featuredTags: `${ACTOR}/collections/tags` },
      [`${ACTOR}/collections/featured`]: { type: "OrderedCollection", orderedItems: [
        pin(1), `${ACTOR}/statuses/2`, pin(1), pin(3, { type: "Tombstone" }), pin(4, { attributedTo: "https://a.example/users/bob" }), "https://b.example/statuses/5",
      ] },
      [`${ACTOR}/collections/tags`]: TAGS,
    },
    json: {
      "https://a.example/api/v1/accounts/lookup?acct=ada": { id: "7", uri: ACTOR },
      "https://a.example/api/v1/accounts/7/featured_tags": [{ name: "expiredfilm", statuses_count: "52" }, { name: "other", statuses_count: 3 }],
    },
  });
  const answer = { pinned: [`${ACTOR}/statuses/1`, `${ACTOR}/statuses/2`], tags: [{ name: "ExpiredFilm", posts: 52 }, { name: "Leeds", posts: null }], read: true };
  expect(await posts.featured(ACTOR)).toEqual(answer);
  await vi.waitFor(() => expect(brought()).toEqual(answer.pinned));
  expect(await posts.featured(ACTOR)).toEqual(answer);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it("shows hashtags without counts when the server has none, and one part when the other can't be read", async () => {
  const { posts } = setup({ docs: { [ACTOR]: { id: ACTOR, preferredUsername: "ada", featured: "https://other.example/pins", featuredTags: TAGS } } });
  expect(await posts.featured(ACTOR)).toEqual({ pinned: [], tags: [{ name: "ExpiredFilm", posts: null }, { name: "Leeds", posts: null }], read: true });
});

it("reads a Bluesky account's one pinned post, only its own, and never asks a blocked server", async () => {
  const { posts, appView, fetch } = setup();
  appView.mockResolvedValueOnce({ did: DID, pinnedPost: { uri: atPost(3) } });
  expect(await posts.featured(DID)).toEqual({ pinned: [atPost(3)], tags: [], read: true });
  const other = `did:plc:${"b".repeat(24)}`;
  appView.mockResolvedValueOnce({ did: other, pinnedPost: { uri: atPost(3) } });
  expect(await posts.featured(other)).toEqual({ pinned: [], tags: [], read: true });
  expect(await posts.featured("https://blocked.example/users/x")).toEqual({ pinned: [], tags: [], read: false });
  expect(await posts.featured(ACTOR)).toEqual({ pinned: [], tags: [], read: false });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("goes past a Pod's pages with only chat keys and deleted posts to the posts", async () => {
  const create = (n: number, type: unknown) => ({ type: "Create", published: ago(n), object: { type, id: `${ACTOR}/data/${n}`, attributedTo: ACTOR } });
  const { posts, brought } = setup({
    docs: {
      [ACTOR]: { id: ACTOR, outbox: `${ACTOR}/outbox` },
      [`${ACTOR}/outbox`]: { type: "OrderedCollection", first: `${ACTOR}/outbox?page=1` },
      [`${ACTOR}/outbox?page=1`]: { orderedItems: [create(1, ["Object", "KeyPackage"]), create(2, "Tombstone")], next: `${ACTOR}/outbox?page=2` },
      // One posted without a Create.
      [`${ACTOR}/outbox?page=2`]: { orderedItems: [create(3, "Note"), { type: "Note", id: `${ACTOR}/data/4`, attributedTo: ACTOR, published: ago(4) }] },
    },
  });
  expect(await posts.open(ACTOR)).toEqual({ uris: [`${ACTOR}/data/3`, `${ACTOR}/data/4`], through: ago(4), more: false, read: true });
  await vi.waitFor(() => expect(brought()).toHaveLength(2));
});

it("takes in quoted posts by their address, each once, and nothing that isn't a post's", async () => {
  const { posts, bring } = setup();
  const quoted = "https://a.example/notes/7";
  expect(posts.bringPosts([atPost(1), quoted, quoted, `at://${DID}/app.bsky.graph.list/1`, "http://a.example/8", "nope"])).toBe(2);
  await vi.waitFor(() => expect(bring.mock.calls).toEqual([[{ protocol: "at", uri: atPost(1) }], [{ protocol: "ap", uri: quoted }]]));

  const app = Fastify();
  registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { authorPosts: posts } as any });
  const ask = (uris: unknown, authorization = "Bearer secret") =>
    app.inject({ method: "POST", url: "/internal/discovery/posts", headers: { authorization }, payload: { uris } });
  expect((await ask([quoted])).json()).toEqual({ asked: 1 });
  expect((await ask([quoted], "Bearer wrong")).statusCode).toBe(401);
  for (const wrong of [[], "x", [3], Array.from({ length: 31 }, () => quoted)]) expect((await ask(wrong)).statusCode).toBe(400);
  await app.close();
});
