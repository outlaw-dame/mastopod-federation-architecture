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
      { url: "https://pod.example/alice/file.webp", account: "https://pod.example/alice", link: "https://pod.example/alice/file.webp" },
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({ items: [{ url: "https://remote.example/a.jpg", account: AUTHOR }] });
  });

  it("gives no link at all when the pipeline can't make one", async () => {
    const { ask } = appWith();
    const response = await ask({ items: [{ url: "https://remote.example/a.jpg" }] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [] });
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
