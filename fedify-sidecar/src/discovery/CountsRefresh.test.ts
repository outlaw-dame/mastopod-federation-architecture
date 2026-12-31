/** The counts of posts an app shows, read again from each post's own server. */
import { describe, expect, it, vi } from "vitest";
import { CountsRefresh, readPodCounts, readStatedCounts } from "./CountsRefresh.js";

const POST = "https://m.example/users/cy/statuses/1";
const OURS = "https://pod.example/ana/data/1";

function server(documents: Record<string, unknown>) {
  const fetch = vi.fn(async ({ url }: { url: string; bypassCache?: boolean }) => documents[url]
    ? { ok: true as const, body: documents[url], finalUrl: url } : { ok: false as const, status: 404, reason: "remote-status" });
  return { fetch } as any;
}

describe("the counts another server states", () => {
  it("are taken from the post itself, without reading its replies", async () => {
    const ap = server({ [POST]: { id: POST, likes: { id: `${POST}/likes`, totalItems: 41 }, shares: { totalItems: 7 }, replies: { id: `${POST}/replies`, first: { items: ["https://m.example/2"] } } } });
    expect((await readStatedCounts(ap, POST))?.counts).toEqual({ likeCount: 41, repostCount: 7 });
    expect(ap.fetch).toHaveBeenCalledOnce();
    expect(ap.fetch).toHaveBeenCalledWith({ url: POST, bypassCache: true });
  });

  it("are read from collections the post only links to, on its own server alone", async () => {
    const ap = server({
      [POST]: { id: POST, likes: `${POST}/likes`, shares: "https://elsewhere.example/shares", replies: `${POST}/replies` },
      [`${POST}/likes`]: { totalItems: 3 }, "https://elsewhere.example/shares": { totalItems: 9999 }, [`${POST}/replies`]: { items: ["https://m.example/2"] },
    });
    expect((await readStatedCounts(ap, POST))?.counts).toEqual({ likeCount: 3 });
    expect(ap.fetch).toHaveBeenCalledTimes(3);
  });

  it("are read from a collection given only by its id", async () => {
    const ap = server({ [POST]: { id: POST, likes: { id: `${POST}/likes`, type: "Collection" } }, [`${POST}/likes`]: { totalItems: 6 } });
    expect((await readStatedCounts(ap, POST))?.counts).toEqual({ likeCount: 6 });
  });

  it("takes a collection count only from the origin that owns the requested collection", async () => {
    const url = POST + "/likes";
    const root = { id: POST, likes: url, shares: { totalItems: 2 } };
    const read = async (body: unknown, finalUrl: string) => readStatedCounts({ fetch: async ({ url: requested }) =>
      requested === POST ? { ok: true, body: root, finalUrl: POST } : { ok: true, body, finalUrl } }, POST);
    expect((await read({ totalItems: 999 }, "https://elsewhere.example/likes"))?.counts).toEqual({ repostCount: 2 });
    expect((await read({ id: POST + "/unrelated", totalItems: 999 }, url))?.counts).toEqual({ repostCount: 2 });
    expect((await read({ id: "https://elsewhere.example/likes", totalItems: 999 }, url))?.counts).toEqual({ repostCount: 2 });
    expect((await read({ totalItems: 3 }, url))?.counts).toEqual({ likeCount: 3, repostCount: 2 });
    expect((await read({ id: url + "/canonical", totalItems: 7 }, url + "/canonical"))?.counts).toEqual({ likeCount: 7, repostCount: 2 });
    expect(await readStatedCounts({ fetch: async () => ({ ok: true, body: root, finalUrl: "https://elsewhere.example/claim" }) }, POST)).toBeNull();
  });

  it("fills only missing AP totals from a proven public same-origin status, once and without crawling replies", async () => {
    const doc = { id: POST, type: "Note", attributedTo: "https://m.example/users/cy", to: ["https://www.w3.org/ns/activitystreams#Public"],
      likes: { totalItems: 0 }, shares: { totalItems: 2 }, replies: { id: POST + "/replies", first: { items: [] } } };
    const ap = server({ [POST]: doc });
    const rest = { id: "1", uri: POST, visibility: "public", reblog: null, favourites_count: 99, reblogs_count: 99, replies_count: 8 };
    const statusGet = vi.fn(async (_url: string) => ({ body: rest, next: null }));
    expect((await readStatedCounts(ap, POST, undefined, statusGet))?.counts).toEqual({ likeCount: 0, repostCount: 2, replyCount: 8 });
    expect(ap.fetch).toHaveBeenCalledOnce();
    expect(statusGet).toHaveBeenCalledExactlyOnceWith("https://m.example/api/v1/statuses/1");
    statusGet.mockClear();
    const complete = server({ [POST]: { ...doc, replies: { totalItems: 0 } } });
    expect((await readStatedCounts(complete, POST, undefined, statusGet))?.counts).toEqual({ likeCount: 0, repostCount: 2, replyCount: 0 });
    expect(statusGet).not.toHaveBeenCalled();
    const privatePost = server({ [POST]: { ...doc, to: ["https://m.example/users/cy/followers"] } });
    await readStatedCounts(privatePost, POST, undefined, statusGet);
    expect(statusGet).not.toHaveBeenCalled();
    for (const mismatch of [
      { ...rest, uri: "https://elsewhere.example/posts/1" },
      { ...rest, id: "2" },
      { ...rest, visibility: "private" },
      { ...rest, reblog: {} },
      { ...rest, replies_count: -1 },
    ]) {
      expect((await readStatedCounts(ap, POST, undefined, async () => ({ body: mismatch, next: null })))?.counts).toEqual({ likeCount: 0, repostCount: 2 });
    }
    expect((await readStatedCounts(ap, POST, undefined, async () => { throw new Error("unavailable"); }))?.counts).toEqual({ likeCount: 0, repostCount: 2 });
  });

  it("are left out when the total makes no sense, rather than guessed", async () => {
    for (const totalItems of [-1, 1.5, 1e20, "4"]) {
      const ap = server({ [POST]: { id: POST, likes: { totalItems, items: ["https://m.example/a"] }, shares: `${POST}/shares` }, [`${POST}/shares`]: { totalItems } });
      expect(await readStatedCounts(ap, POST)).toBeNull();
    }
  });

  it("are left out when there are none, or the answer is another post", async () => {
    expect(await readStatedCounts(server({ [POST]: { id: POST } }), POST)).toBeNull();
    expect(await readStatedCounts(server({ [POST]: { id: `${POST}0`, likes: { totalItems: 5 } } }), POST)).toBeNull();
    expect(await readStatedCounts(server({}), POST)).toBeNull();
  });
});

it("a post on our Pods comes with how many of its likes are from other servers", async () => {
  const ap = server({ [OURS]: { id: OURS, likes: `${OURS}/likes` }, [`${OURS}/likes`]: { items: ["https://pod.example/bo", "https://m.example/users/cy"] } });
  expect((await readPodCounts(ap, OURS))?.counts).toMatchObject({ likeCount: 2, outsideLikeCount: 1, repostCount: 0, replyCount: 0 });
});

describe("the queue", () => {
  function setup(ap = server({ [POST]: { id: POST, likes: { totalItems: 1 } } })) {
    const claimed = new Set<string>();
    const ownAp = server({ [OURS]: { id: OURS } });
    const pass = vi.fn(async (_post: Record<string, unknown>, _counts: unknown) => true);
    const redis = { set: vi.fn(async (key: string) => (claimed.has(key) ? null : (claimed.add(key), "OK"))) };
    const logger = { info: vi.fn(), warn: vi.fn() };
    const refresh = new CountsRefresh({ ownAp, ap, redis, isOurs: (uri) => uri.startsWith("https://pod.example/"), pass, logger });
    return { refresh, pass, ap, ownAp, redis, logger };
  }

  it("reads our posts from their Pod and others from their server, and passes the counts on", async () => {
    const { refresh, pass, ownAp, ap, logger } = setup();
    expect(refresh.ask([POST, OURS, POST, "at://did:plc:a/app.bsky.feed.post/1", "http://m.example/1"])).toBe(2);
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith("post counts: read again", { read: 2, without: 0 }));
    expect(pass).toHaveBeenCalledTimes(2);
    expect(ap.fetch.mock.calls.map(([request]: any) => request.url)).toEqual([POST]);
    expect(ownAp.fetch.mock.calls.map(([request]: any) => request.url)).toEqual([OURS]);
  });

  it("says how many of a post's reactions its copy on ATProto can't have", async () => {
    const copy = "at://did:plc:c/app.bsky.feed.post/1";
    const document = { id: POST, likes: { totalItems: 22 }, shares: { totalItems: 7 } };
    const passed = async (copies: unknown, shared = { likes: 3, shares: 9, replies: 2 } as any) => {
      const pass = vi.fn(async (_post: unknown, _counts: unknown) => true);
      const read = vi.fn(async () => shared);
      new CountsRefresh({ ownAp: server({}), ap: server({ [POST]: document }), redis: { set: async () => "OK" }, isOurs: () => false, pass, bridged: { copies: { getCopy: copies as any }, reactions: { read } } }).ask([POST]);
      await vi.waitFor(() => expect(pass).toHaveBeenCalled());
      return { counts: pass.mock.calls[0]![1], read };
    };
    const { counts, read } = await passed(async () => ({ protocol: "at", uri: copy }));
    expect(read).toHaveBeenCalledWith(copy, POST);
    expect(counts).toEqual({ likeCount: 22, repostCount: 7, outsideLikeCount: 19, outsideRepostCount: 0 });
    // What isn't known isn't said, and the counts go out all the same.
    expect((await passed(async () => ({ protocol: "at", uri: copy }), { likes: null, shares: 1, replies: null })).counts).toEqual({ likeCount: 22, repostCount: 7, outsideRepostCount: 6 });
    for (const copies of [async () => null, async () => { throw new Error("down"); }]) expect((await passed(copies)).counts).toEqual({ likeCount: 22, repostCount: 7 });
  });

  it("reads a post once a minute at most", async () => {
    const { refresh, ap, logger } = setup();
    refresh.ask([POST]);
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledTimes(1));
    refresh.ask([POST]);
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledTimes(2));
    expect(ap.fetch).toHaveBeenCalledOnce();
  });

  it("reads a few at once, keeps a bounded queue, and goes on after a failure", async () => {
    let [reading, most, calls] = [0, 0, 0];
    const fetch = vi.fn(async () => {
      most = Math.max(most, reading += 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
      reading -= 1;
      if (calls++ % 2) throw new Error("no answer");
      return { ok: false, status: 429, reason: "rate-limited" };
    });
    const { refresh, logger, pass } = setup({ fetch } as any);
    let taken = 0;
    for (let page = 0; page < 20; page += 1) taken += refresh.ask(Array.from({ length: 60 }, (_, i) => `https://m.example/${page}/${i}`));
    expect(taken).toBeLessThanOrEqual(506);
    expect(taken).toBeGreaterThanOrEqual(500);
    await vi.waitFor(() => expect(logger.info).toHaveBeenCalledWith("post counts: read again", { read: 0, without: taken }));
    expect(most).toBe(6);
    expect(pass).not.toHaveBeenCalled();
  });

  it("says a post is gone only when its server does, and passes the date of an edit on", async () => {
    const run = async (answer: unknown) => {
      const [gone, pass, logger] = [vi.fn(async () => {}), vi.fn(async () => true), { info: vi.fn(), warn: vi.fn() }];
      new CountsRefresh({ ownAp: server({}), ap: { fetch: async () => ({ finalUrl: POST, ...(answer as object) }) } as any, redis: { set: async () => "OK" }, isOurs: () => false, pass, gone, logger }).ask([POST]);
      await vi.waitFor(() => expect(logger.info).toHaveBeenCalled());
      return { gone: gone.mock.calls, pass: pass.mock.calls };
    };
    expect(await run({ ok: false, status: 410, reason: "remote-status" })).toEqual({ gone: [[POST]], pass: [] });
    expect(await run({ ok: true, body: { id: POST, type: "Tombstone" } })).toEqual({ gone: [[POST]], pass: [] });
    expect(await run({ ok: true, body: { id: POST, type: "Tombstone" }, finalUrl: "https://elsewhere.example/tombstone" })).toEqual({ gone: [], pass: [] });
    expect(await run({ ok: false, status: 404, reason: "remote-status" })).toEqual({ gone: [], pass: [] });
    expect(await run({ ok: true, body: { id: "https://m.example/other", type: "Tombstone" } })).toEqual({ gone: [], pass: [] });
    const edited = { id: POST, type: "Note", updated: "2026-12-27T00:00:00Z" };
    expect(await run({ ok: true, body: edited })).toEqual({ gone: [], pass: [[edited, {}]] });
  });

  it("takes nothing once stopped", () => {
    const { refresh } = setup();
    refresh.stop();
    expect(refresh.ask([POST])).toBe(0);
  });
});
