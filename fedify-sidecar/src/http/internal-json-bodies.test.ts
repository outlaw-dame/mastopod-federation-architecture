import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAppLabelRoutes } from "../admin/moderation/app-label-routes.js";
import { parseInternalJsonBodies, takesParsedJson } from "./internal-json-bodies.js";

/** As in index.ts: JSON bodies arrive as text. */
function server() {
  const app = Fastify();
  app.addContentTypeParser(["application/activity+json", "application/ld+json", "application/json"], { parseAs: "string" }, (_req, body, done) => done(null, body));
  parseInternalJsonBodies(app);
  return app;
}
const json = { "content-type": "application/json; charset=utf-8", authorization: "Bearer token" };

describe("JSON bodies of internal routes", () => {
  it("looks labels up for the subjects that were sent", async () => {
    const app = server();
    const query = vi.fn(async () => ({ labels: [] }));
    registerAppLabelRoutes(app, { sidecarToken: "token", defaultLabelers: ["did:plc:ar7c4by46qjdydhdevvrndac"], lookup: { query } as any, definitions: {} as any });
    const uri = "at://did:plc:ewvi7nxzyoun6zhxrhs64oiz/app.bsky.feed.post/3kabc";
    const answer = await app.inject({ method: "POST", url: "/internal/labels/query", headers: json, payload: JSON.stringify({ subjects: [uri] }) });
    expect(answer.statusCode).toBe(200);
    expect(query).toHaveBeenCalledWith([expect.objectContaining({ uri })], ["did:plc:ar7c4by46qjdydhdevvrndac"]);
  });

  it("refuses text that is not JSON, and leaves inboxes and other routes the text", async () => {
    const app = server();
    for (const url of ["/internal/x", "/internal/bench/ada/inbox", "/ada/inbox", "/webhook/outbox"]) app.post(url, async (req) => ({ kind: typeof req.body }));
    const kind = async (url: string, payload = '{"a":1}', type = "application/json") => {
      const answer = await app.inject({ method: "POST", url, headers: { "content-type": type }, payload });
      return answer.statusCode === 200 ? answer.json().kind : answer.statusCode;
    };
    expect(await kind("/internal/x?y=1")).toBe("object");
    expect(await kind("/internal/x", "{no")).toBe(400);
    expect(await kind("/internal/x", '{"a":1}', "application/activity+json")).toBe("string");
    expect(await Promise.all(["/internal/bench/ada/inbox", "/ada/inbox", "/webhook/outbox"].map((url) => kind(url)))).toEqual(["string", "string", "string"]);
    expect([takesParsedJson("/streaming/control/subscriptions"), takesParsedJson("/internalx")]).toEqual([true, false]);
  });
});
