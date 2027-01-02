import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerConversationRefreshRoute, registerCountsRefreshRoute } from "./routes.js";

const TOKEN = "t".repeat(40);

function app(refresh: (postId: string) => "started" | "unavailable" | "invalid" = () => "started") {
  const server = Fastify();
  const spy = vi.fn(refresh);
  registerConversationRefreshRoute(server, { token: TOKEN, refresh: spy });
  return { server, spy };
}

const post = (server: ReturnType<typeof Fastify>, body: unknown, auth = `Bearer ${TOKEN}`) =>
  server.inject({ method: "POST", url: "/internal/ap/conversation/refresh", headers: { authorization: auth }, payload: body as any });

describe("POST /internal/ap/conversation/refresh", () => {
  it("starts a refresh for the sidecar token's holder", async () => {
    const { server, spy } = app();
    const res = await post(server, { postId: "https://origin.example/notes/1" });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: "started" });
    expect(spy).toHaveBeenCalledWith("https://origin.example/notes/1");
  });

  it("refuses anyone without the token", async () => {
    const { server, spy } = app();
    expect((await post(server, { postId: "https://origin.example/notes/1" }, "Bearer wrong")).statusCode).toBe(401);
    expect((await post(server, { postId: "https://origin.example/notes/1" }, "")).statusCode).toBe(401);
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses a missing or invalid post, and says when backfill is off", async () => {
    expect((await post(app().server, {})).statusCode).toBe(400);
    expect((await post(app().server, { postId: 7 })).statusCode).toBe(400);
    expect((await post(app(() => "invalid").server, { postId: "http://x.example/1" })).statusCode).toBe(400);
    expect((await post(app(() => "unavailable").server, { postId: "https://x.example/1" })).statusCode).toBe(503);
  });
});

describe("POST /internal/ap/counts/refresh", () => {
  const ask = (body: unknown, { auth = `Bearer ${TOKEN}`, taking = ((uris: string[]) => uris.length) as ((uris: string[]) => number) | null } = {}) => {
    const server = Fastify();
    registerCountsRefreshRoute(server, { token: TOKEN, ask: taking });
    return server.inject({ method: "POST", url: "/internal/ap/counts/refresh", headers: { authorization: auth }, payload: body as any });
  };
  const POST = "https://origin.example/notes/1";

  it("queues the posts and says how many", async () => {
    const res = await ask({ uris: [POST, `${POST}1`] });
    expect([res.statusCode, res.json()]).toEqual([202, { taken: 2 }]);
  });

  it("refuses anyone without the token, and what isn't a short list of posts", async () => {
    expect((await ask({ uris: [POST] }, { auth: "Bearer wrong" })).statusCode).toBe(401);
    for (const uris of [undefined, [], [7], POST, ["x".repeat(4000)], Array(51).fill(POST)]) expect((await ask({ uris })).statusCode).toBe(400);
    expect((await ask({ uris: [POST] }, { taking: null })).statusCode).toBe(503);
  });
});
