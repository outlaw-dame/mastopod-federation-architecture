import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { FeedMediaLinker } from "../FeedMediaLinker.js";
import { registerMediaLinkRoute } from "../mediaLinkRoutes.js";

const AUTHOR = "https://remote.example/users/bob";

function appWith(answer: () => Response | Promise<Response> = () => new Response(null, { status: 500 })) {
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const { items } = JSON.parse(String(init?.body)) as { items: Array<{ url: string; account?: string }> };
    const refused = await answer();
    if (refused.status !== 200) return refused;
    return Response.json({ items: items.map(item => ({ ...item, link: `https://media.example/media/proxy/sig/${Buffer.from(item.url).toString("base64url")}` })) });
  });
  const app = Fastify();
  registerMediaLinkRoute(app, {
    token: "secret",
    linker: new FeedMediaLinker({
      localOrigins: ["https://pod.example"], pipelineBaseUrl: "http://pipeline", pipelineToken: "token",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    }),
  });
  const ask = (payload: unknown, token = "secret") => app.inject({
    method: "POST", url: "/internal/media/links", headers: { authorization: `Bearer ${token}` }, payload: payload as object,
  });
  return { ask, fetchImpl };
}

describe("POST /internal/media/links", () => {
  it("links other servers' media through the proxy, signed for the author, and ours directly", async () => {
    const { ask, fetchImpl } = appWith(() => new Response(null, { status: 200 }));
    const response = await ask({ items: [
      { url: "https://remote.example/a.jpg", account: AUTHOR },
      { url: "https://pod.example/alice/file.webp", account: "https://pod.example/alice" },
      { url: "javascript:alert(1)", account: AUTHOR },
    ] });
    expect(response.statusCode).toBe(200);
    expect(response.json().items).toEqual([
      { url: "https://remote.example/a.jpg", account: AUTHOR, link: expect.stringMatching(/^https:\/\/media\.example\/media\/proxy\//) },
      { url: "https://pod.example/alice/file.webp", account: "https://pod.example/alice", link: "https://pod.example/alice/file.webp", state: "ready" },
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({ items: [{ url: "https://remote.example/a.jpg", account: AUTHOR }] });
  });

  it("gives no link at all when the pipeline can't make one", async () => {
    const { ask } = appWith();
    const response = await ask({ items: [{ url: "https://remote.example/a.jpg" }] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [] });
  });

  it("says which videos are GIFs, asking again only for those the pipeline hasn't fetched", async () => {
    let now = 1_000_000;
    let known: Record<string, string> = { "https://remote.example/gif.mp4": "gif" };
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const { items } = JSON.parse(String(init?.body)) as { items: Array<{ url: string; kind?: string }> };
      return Response.json({ items: items.map(({ url, kind }) => ({ url, link: "https://media.example/media/proxy/x", ...(kind && known[url] ? { presentation: known[url] } : {}) })) });
    });
    const app = Fastify();
    registerMediaLinkRoute(app, {
      token: "secret",
      linker: new FeedMediaLinker({ localOrigins: [], pipelineBaseUrl: "http://pipeline", pipelineToken: "token", fetchImpl: fetchImpl as unknown as typeof fetch, now: () => now }),
    });
    const ask = async () => (await app.inject({
      method: "POST", url: "/internal/media/links", headers: { authorization: "Bearer secret" },
      payload: { items: ["gif", "later"].map(name => ({ url: `https://remote.example/${name}.mp4`, kind: "video" })) },
    })).json().items.map((item: { presentation?: string }) => item.presentation);

    expect(await ask()).toEqual(["gif", undefined]);
    expect(await ask()).toEqual(["gif", undefined]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    known = { "https://remote.example/later.mp4": "video" };
    now += 61_000;
    expect(await ask()).toEqual(["gif", "video"]);
    expect(await ask()).toEqual(["gif", "video"]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("says what the visual review finds in a file once it is here, and has missing files fetched only when asked", async () => {
    let review: Record<string, unknown> = {};
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const { items } = JSON.parse(String(init?.body)) as { items: Array<{ url: string }> };
      return Response.json({ items: items.map(({ url }) => ({ url, link: "https://media.example/media/proxy/x", ...(review[url] ?? {}) as object })) });
    });
    const app = Fastify();
    registerMediaLinkRoute(app, {
      token: "secret",
      linker: new FeedMediaLinker({ localOrigins: [], pipelineBaseUrl: "http://pipeline", pipelineToken: "token", fetchImpl: fetchImpl as unknown as typeof fetch }),
    });
    const names = ["nude", "gore", "plain", "gone", "unreviewed"];
    const url = (name: string) => `https://remote.example/${name}.jpg`;
    const ask = async (fetch?: boolean) => (await app.inject({
      method: "POST", url: "/internal/media/links", headers: { authorization: "Bearer secret" },
      payload: { items: names.map(name => ({ url: url(name) })), ...(fetch ? { fetch } : {}) },
    })).json().items.map((item: { state?: string; sensitive?: string }) => [item.state, item.sensitive]);

    expect(await ask()).toEqual(names.map(() => [undefined, undefined]));
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).not.toHaveProperty("fetch");
    review = {
      [url("nude")]: { state: "ready", visualReview: { nsfw: 0.91, nsfl: 0.02 } },
      [url("gore")]: { state: "ready", visualReview: { nsfw: 0.85, nsfl: 0.9 } },
      [url("plain")]: { state: "ready", visualReview: { nsfw: 0.79, nsfl: 0 } },
      [url("gone")]: { state: "failed" },
      [url("unreviewed")]: { state: "ready" },
    };
    const found = [["ready", "nudity"], ["ready", "graphic"], ["ready", undefined], ["failed", undefined], ["ready", undefined]];
    // Not asked about again so soon, unless they are to be fetched.
    expect(await ask()).toEqual(names.map(() => [undefined, undefined]));
    expect(await ask(true)).toEqual(found);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).toMatchObject({ fetch: true });
    expect(await ask()).toEqual(found);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("gives no link for an author it can't sign for", async () => {
    const { ask, fetchImpl } = appWith(() => new Response(null, { status: 200 }));
    expect((await ask({ items: [{ url: "https://remote.example/a.jpg", account: "" }, { url: "https://remote.example/b.jpg", account: 7 }] })).json()).toEqual({ items: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a wrong token, an odd body and too many items", async () => {
    const { ask } = appWith();
    expect((await ask({ items: [] }, "other")).statusCode).toBe(401);
    expect((await ask({})).statusCode).toBe(400);
    expect((await ask({ items: Array.from({ length: 101 }, () => ({ url: "https://a.example/x" })) })).statusCode).toBe(400);
  });
});
