/**
 * app.bsky.bookmark.* served by this PDS from the owner's private bookmarks in
 * their Pod: never a repo record, posts only, views read from the AppView.
 */
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAtXrpcRoutes } from "../../xrpc/AtXrpcFastifyBridge.js";
import {
  AppViewPostViewReader,
  AtBookmarkService,
  HttpAtPodBookmarkClient,
  type AtPodBookmark,
  type AtPodBookmarkClient,
} from "../AtBookmarkService.js";
import { AtPrivateStateXrpc } from "../AtPrivateStateXrpc.js";

const ALICE = "did:plc:alice";
const EXTERNAL = "did:plc:external";
const AUTHOR = "did:plc:abcdefghijklmnopqrstuvwx";
const POST_1 = `at://${AUTHOR}/app.bsky.feed.post/3kpostone`;
const POST_2 = `at://${AUTHOR}/app.bsky.feed.post/3kposttwo`;
const CID = "bafyreib2rxk3rybk3aobmv5cjuql3bm2twh4jo5uxgf5lwh7c4xdzgj2la";
const TOKEN = "internal-secret";

const bindings: Record<string, any> = {
  [ALICE]: { canonicalAccountId: "https://pod.example/alice", atprotoDid: ALICE, atprotoSource: "local", atprotoManaged: true, status: "active" },
  [EXTERNAL]: { canonicalAccountId: "https://pod.example/ext", atprotoDid: EXTERNAL, atprotoSource: "external", atprotoManaged: false, status: "active" },
};
const identityRepo = { getByAtprotoDid: vi.fn(async (did: string) => bindings[did] ?? null) };
const caller = (did: string) => ({ canonicalAccountId: bindings[did]?.canonicalAccountId ?? did, did });

class FakePod implements AtPodBookmarkClient {
  entries: AtPodBookmark[] = [];
  list = vi.fn(async (_id: string, limit: number) => ({ bookmarks: this.entries.slice(0, limit) }));
  add = vi.fn(async (_id: string, uri: string, cid: string) => {
    if (!this.entries.some((entry) => entry.uri === uri)) this.entries.unshift({ uri, cid, createdAt: "2026-12-18T00:00:00.000Z" });
  });
  remove = vi.fn(async (_id: string, uri: string) => {
    this.entries = this.entries.filter((entry) => entry.uri !== uri);
  });
}

function bookmarks(views = new Map<string, Record<string, unknown>>()) {
  const pod = new FakePod();
  const posts = { getPosts: vi.fn(async (_uris: string[]) => views) };
  return { pod, posts, service: new AtBookmarkService({ pod, identityRepo, posts }) };
}

describe("AtBookmarkService", () => {
  it("adds, lists with post views and removes", async () => {
    const view = { uri: POST_1, cid: CID, author: { did: AUTHOR }, record: {}, indexedAt: "x", viewer: { like: "at://l" } };
    const { pod, posts, service } = bookmarks(new Map([[POST_1, view]]));
    await service.createBookmark(caller(ALICE), { uri: POST_1, cid: CID });
    await service.createBookmark(caller(ALICE), { uri: POST_2, cid: CID });
    expect(pod.add).toHaveBeenCalledWith("https://pod.example/alice", POST_1, CID);

    const page = await service.getBookmarks(caller(ALICE), {});
    expect(posts.getPosts).toHaveBeenCalledWith([POST_2, POST_1]);
    expect(page.bookmarks).toEqual([
      {
        subject: { uri: POST_2, cid: CID },
        createdAt: "2026-12-18T00:00:00.000Z",
        item: { $type: "app.bsky.feed.defs#notFoundPost", uri: POST_2, notFound: true },
      },
      {
        subject: { uri: POST_1, cid: CID },
        createdAt: "2026-12-18T00:00:00.000Z",
        item: { $type: "app.bsky.feed.defs#postView", ...view, viewer: { like: "at://l", bookmarked: true } },
      },
    ]);

    await service.deleteBookmark(caller(ALICE), { uri: POST_1 });
    expect(pod.entries.map((entry) => entry.uri)).toEqual([POST_2]);
  });

  it("bookmarks posts only, with their CID", async () => {
    const { service } = bookmarks();
    await expect(service.createBookmark(caller(ALICE), { uri: `at://${AUTHOR}/app.bsky.feed.like/3k`, cid: CID }))
      .rejects.toMatchObject({ status: 400, code: "UnsupportedCollection" });
    await expect(service.createBookmark(caller(ALICE), { uri: POST_1 })).rejects.toMatchObject({ status: 400 });
    await expect(service.createBookmark(caller(ALICE), { uri: "https://example.com/x", cid: CID }))
      .rejects.toMatchObject({ status: 400 });
  });

  it("refuses an account not hosted here", async () => {
    const { service, pod } = bookmarks();
    await expect(service.getBookmarks(caller(EXTERNAL), {})).rejects.toMatchObject({ status: 400 });
    await expect(service.getBookmarks(caller("did:plc:nobody"), {})).rejects.toMatchObject({ status: 404 });
    expect(pod.list).not.toHaveBeenCalled();
  });

  it("shows ATProto posts only, and lists them even when the AppView is down", async () => {
    const pod = new FakePod();
    pod.entries = [
      { uri: "https://mastodon.example/@bob/1", createdAt: "2026-12-18T00:00:00.000Z" },
      { uri: POST_1, cid: CID, createdAt: "2026-12-17T00:00:00.000Z" },
    ];
    const service = new AtBookmarkService({
      pod,
      identityRepo,
      posts: { getPosts: vi.fn(async () => { throw new Error("down"); }) },
    });
    const page = await service.getBookmarks(caller(ALICE), { limit: "500" });
    expect(pod.list).toHaveBeenCalledWith("https://pod.example/alice", 100, undefined);
    expect(page.bookmarks.map((entry) => entry.subject.uri)).toEqual([POST_1]);
    expect(page.bookmarks[0]!.item["$type"]).toBe("app.bsky.feed.defs#notFoundPost");
  });
});

describe("HTTP clients", () => {
  it("calls the Pod's internal bookmark routes with the internal token", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      bookmarks: [{ uri: POST_1, cid: CID, createdAt: "t" }, { nope: true }],
      cursor: "next",
    })));
    const client = new HttpAtPodBookmarkClient({ activityPodsBaseUrl: "https://pod.example", bearerToken: TOKEN, fetchImpl: fetchImpl as any });
    expect(await client.list("https://pod.example/alice", 10, "c1")).toEqual({
      bookmarks: [{ uri: POST_1, cid: CID, createdAt: "t" }],
      cursor: "next",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, any];
    expect(url).toBe("https://pod.example/api/internal/atproto-bookmarks/list");
    expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body)).toEqual({ canonicalAccountId: "https://pod.example/alice", limit: 10, cursor: "c1" });
    expect(() => new HttpAtPodBookmarkClient({ activityPodsBaseUrl: "http://pod.example.com", bearerToken: TOKEN })).toThrow();
  });

  it("maps a Pod refusal to InvalidRequest and an outage to UpstreamFailure", async () => {
    const make = (status: number) => new HttpAtPodBookmarkClient({
      activityPodsBaseUrl: "https://pod.example",
      bearerToken: TOKEN,
      fetchImpl: (async () => new Response("{}", { status })) as any,
    });
    await expect(make(400).add("a", POST_1, CID)).rejects.toMatchObject({ status: 400, code: "InvalidRequest" });
    await expect(make(500).add("a", POST_1, CID)).rejects.toMatchObject({ status: 502, code: "UpstreamFailure" });
  });

  it("reads post views 25 URIs at a time", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const uris = new URL(url).searchParams.getAll("uris");
      return new Response(JSON.stringify({ posts: uris.map((uri) => ({ uri })) }));
    });
    const reader = new AppViewPostViewReader({ appViewUrl: "https://appview.example", fetchImpl: fetchImpl as any });
    const uris = Array.from({ length: 30 }, (_, i) => `at://${AUTHOR}/app.bsky.feed.post/3k${i}`);
    const views = await reader.getPosts(uris);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(views.size).toBe(30);
    expect(String(fetchImpl.mock.calls[0]![0])).toContain("/xrpc/app.bsky.feed.getPosts?uris=");
  });
});

describe("XRPC routes", () => {
  function server() {
    const app = Fastify();
    const { service, pod } = bookmarks();
    registerAtXrpcRoutes(app, {
      xrpcServer: {} as any,
      sessionService: {
        verifyAccessToken: vi.fn(async (token: string) =>
          token === "alice-token" ? { ...caller(ALICE), handle: ALICE, scope: "full" } : null),
      } as any,
      privateState: new AtPrivateStateXrpc({
        preferences: { getPreferences: vi.fn(), putPreferences: vi.fn() } as any,
        bookmarks: service,
      }),
    });
    return { app, pod };
  }

  it("need the account's own session", async () => {
    const { app } = server();
    const res = await app.inject({ method: "GET", url: "/xrpc/app.bsky.bookmark.getBookmarks" });
    expect(res.statusCode).toBe(401);
  });

  it("createBookmark, getBookmarks and deleteBookmark", async () => {
    const { app, pod } = server();
    const headers = { authorization: "Bearer alice-token" };
    const created = await app.inject({
      method: "POST",
      url: "/xrpc/app.bsky.bookmark.createBookmark",
      headers,
      payload: { uri: POST_1, cid: CID },
    });
    expect(created.statusCode).toBe(200);
    const listed = await app.inject({ method: "GET", url: "/xrpc/app.bsky.bookmark.getBookmarks?limit=5", headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.headers["cache-control"]).toBe("no-store");
    expect(listed.json().bookmarks.map((entry: any) => entry.subject.uri)).toEqual([POST_1]);
    const bad = await app.inject({
      method: "POST",
      url: "/xrpc/app.bsky.bookmark.createBookmark",
      headers,
      payload: { uri: "at://x", cid: CID },
    });
    expect(bad.statusCode).toBe(400);
    const deleted = await app.inject({
      method: "POST",
      url: "/xrpc/app.bsky.bookmark.deleteBookmark",
      headers,
      payload: { uri: POST_1 },
    });
    expect(deleted.statusCode).toBe(200);
    expect(pod.entries).toEqual([]);
  });

  it("answers MethodNotImplemented when bookmarks are not set up", async () => {
    const app = Fastify();
    registerAtXrpcRoutes(app, {
      xrpcServer: {} as any,
      sessionService: { verifyAccessToken: vi.fn(async () => ({ ...caller(ALICE), handle: ALICE, scope: "full" })) } as any,
      privateState: new AtPrivateStateXrpc({ preferences: { getPreferences: vi.fn(), putPreferences: vi.fn() } as any }),
    });
    const res = await app.inject({
      method: "GET",
      url: "/xrpc/app.bsky.bookmark.getBookmarks",
      headers: { authorization: "Bearer x" },
    });
    expect(res.statusCode).toBe(501);
  });
});
