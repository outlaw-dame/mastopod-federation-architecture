import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { LinkSafetyChecker, sha256 } from "./linkSafety.js";
import { redisLinkSafetyCache, registerLinkSafetyRoutes } from "./LinkSafetyRoutes.js";

const listed = sha256("evil.example/login");
const fetchImpl = (async () =>
  new Response(
    JSON.stringify({
      fullHashes: [{ fullHash: listed.toString("base64"), fullHashDetails: [{ threatType: "SOCIAL_ENGINEERING" }] }],
      cacheDuration: "300s",
    }),
    { status: 200 },
  )) as unknown as typeof fetch;

function app(checker: LinkSafetyChecker | null) {
  const server = Fastify();
  // As the sidecar does: JSON bodies arrive as text.
  server.addContentTypeParser(["application/json"], { parseAs: "string" }, (_req, body, done) => done(null, body));
  registerLinkSafetyRoutes(server, { bearerToken: "t", checker });
  return server;
}

const ask = (server: ReturnType<typeof app>, body: unknown, token = "t") =>
  server.inject({ method: "POST", url: "/internal/link-safety/check", headers: { authorization: `Bearer ${token}` }, payload: body as object });

describe("POST /internal/link-safety/check", () => {
  it("answers per link, with the advisory line a warning must carry", async () => {
    const server = app(new LinkSafetyChecker({ provider: "safe-browsing", apiKey: "k", fetchImpl }));
    const response = await ask(server, { urls: ["https://evil.example/login", "https://good.example/", "mailto:a@b.c"] });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      provider: "safe-browsing",
      results: [
        { url: "https://evil.example/login", verdict: "unsafe", threats: ["SOCIAL_ENGINEERING"] },
        { url: "https://good.example/", verdict: "safe", threats: [] },
        { url: "mailto:a@b.c", verdict: "unknown", threats: [], reason: "not-http" },
      ],
      advisory: { text: "Advisory provided by Google", url: "https://developers.google.com/safe-browsing/v4/advisory" },
    });
  });

  it("attributes local reputation separately and preserves unknown", async () => {
    const server = app(new LinkSafetyChecker({ provider: "local-phishing", apiKey: "" }));
    try {
      const response = await ask(server, { urls: ["https://listed.example/"] });
      expect(response.json()).toEqual({ provider: "local-phishing",
        results: [{ url: "https://listed.example/", verdict: "unknown", threats: [], reason: "snapshot-unavailable" }],
        advisory: { text: "Advisory based on Phishing.Database", url: "https://github.com/Phishing-Database/Phishing.Database" } });
    } finally { await server.close(); }
  });

  it("without a key every link is unknown, never safe", async () => {
    const response = await ask(app(null), { urls: ["https://evil.example/login"] });
    expect(response.json().results).toEqual([{ url: "https://evil.example/login", verdict: "unknown", threats: [], reason: "no-key" }]);
  });

  it("refuses a wrong token and bad bodies", async () => {
    const server = app(null);
    expect((await ask(server, { urls: ["https://a.example/"] }, "nope")).statusCode).toBe(401);
    expect((await ask(server, { urls: [] })).statusCode).toBe(400);
    expect((await ask(server, { urls: new Array(21).fill("https://a.example/") })).statusCode).toBe(400);
    expect((await ask(server, { urls: [42] })).statusCode).toBe(400);
    const broken = await server.inject({
      method: "POST",
      url: "/internal/link-safety/check",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      payload: "{not json",
    });
    expect(broken.statusCode).toBe(400);
  });
});

describe("redisLinkSafetyCache", () => {
  it("stores with a millisecond expiry and skips expired answers", async () => {
    const calls: unknown[][] = [];
    const cache = redisLinkSafetyCache({
      get: async () => null,
      set: async (...args) => {
        calls.push(args);
        return "OK";
      },
    });
    await cache.set("k", "[]", 1500.2);
    await cache.set("k2", "[]", 0);
    expect(calls).toEqual([["k", "[]", "PX", 1501]]);
  });
});
