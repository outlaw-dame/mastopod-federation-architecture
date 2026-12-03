import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RemoteFetchService, type RemoteFetchDeps } from "./RemoteFetchService.js";
import { registerRemoteFetchRoute } from "./routes.js";

/**
 * Remote reads for the pod go through the sidecar's egress policy (a real
 * local server here: loopback http is allowed only under NODE_ENV=test).
 */

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
let server: Server;
let base = "";
const requests: Array<{ path: string; signature?: string; accept?: string }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push({ path: req.url ?? "", signature: req.headers["signature"] as string, accept: req.headers["accept"] as string });
    const handler = routes.get(req.url ?? "");
    if (handler) return handler(req, res);
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function json(body: unknown, type = "application/activity+json"): Handler {
  return (_req, res) => {
    res.setHeader("content-type", type);
    res.end(JSON.stringify(body));
  };
}

function service(overrides: Partial<RemoteFetchDeps> = {}) {
  const signed: Array<{ actor: string; url: string }> = [];
  const store = new Map<string, string>();
  const deps: RemoteFetchDeps = {
    sign: async (actor, url) => {
      signed.push({ actor, url });
      return { date: new Date().toUTCString(), signature: `keyId="${actor}#main-key",signature="x"` };
    },
    isDomainBlocked: async () => false,
    checkDomainRateLimit: async () => true,
    cache: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => void store.set(key, value),
    },
    instanceActorUri: "https://pod.example/users/relay",
    userAgent: "test",
    ...overrides,
  };
  return { svc: new RemoteFetchService(deps), signed, store };
}

describe("RemoteFetchService", () => {
  it("returns the remote object, signed as the pod user when asked", async () => {
    routes.set("/users/bob", json({ id: `${base}/users/bob`, type: "Person" }));
    const { svc, signed } = service();
    const result = await svc.fetch({ url: `${base}/users/bob`, signAs: "https://pod.example/alice" });
    expect(result).toMatchObject({ ok: true, status: 200, contentType: "application/activity+json", body: { type: "Person" } });
    expect(signed).toEqual([{ actor: "https://pod.example/alice", url: `${base}/users/bob` }]);
    expect(requests.at(-1)?.signature).toContain("https://pod.example/alice#main-key");
  });

  it("signs as the instance actor otherwise, and caches only those reads", async () => {
    let hits = 0;
    routes.set("/notes/1", (req, res) => {
      hits += 1;
      json({ id: `${base}/notes/1`, type: "Note" })(req, res);
    });
    const { svc, signed } = service();
    expect((await svc.fetch({ url: `${base}/notes/1` })).ok).toBe(true);
    const again = await svc.fetch({ url: `${base}/notes/1` });
    expect(again).toMatchObject({ ok: true, cached: true });
    expect(hits).toBe(1);
    expect(signed[0]!.actor).toBe("https://pod.example/users/relay");

    await svc.fetch({ url: `${base}/notes/1`, signAs: "https://pod.example/alice" });
    await svc.fetch({ url: `${base}/notes/1`, signAs: "https://pod.example/alice" });
    expect(hits).toBe(3);
  });

  it("refuses blocked domains and policy matches before any request", async () => {
    const before = requests.length;
    const blocked = service({ isDomainBlocked: async () => true });
    expect(await blocked.svc.fetch({ url: `${base}/users/bob` })).toEqual({ ok: false, status: 403, reason: "domain-blocked" });
    const policy = service({ subjectPolicy: async () => "reject" });
    expect(await policy.svc.fetch({ url: `${base}/users/bob` })).toEqual({ ok: false, status: 403, reason: "policy" });
    const limited = service({ checkDomainRateLimit: async () => false });
    expect(await limited.svc.fetch({ url: `${base}/users/bob` })).toEqual({ ok: false, status: 429, reason: "rate-limited" });
    expect(blocked.signed.length + policy.signed.length + limited.signed.length).toBe(0);
    expect(requests.length).toBe(before);
  });

  it("re-checks every redirect hop and refuses a hop to a blocked domain", async () => {
    routes.set("/moved", (_req, res) => {
      res.statusCode = 301;
      res.setHeader("location", "/users/bob");
      res.end();
    });
    const { svc, signed } = service();
    expect(await svc.fetch({ url: `${base}/moved` })).toMatchObject({ ok: true, finalUrl: `${base}/users/bob` });
    expect(signed.map((entry) => entry.url)).toEqual([`${base}/moved`, `${base}/users/bob`]);

    routes.set("/away", (_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "https://blocked.example/thing");
      res.end();
    });
    const isDomainBlocked = vi.fn(async (domain: string) => domain === "blocked.example");
    const guarded = service({ isDomainBlocked });
    expect(await guarded.svc.fetch({ url: `${base}/away` })).toEqual({ ok: false, status: 403, reason: "domain-blocked" });
  });

  it("stops after three redirects", async () => {
    routes.set("/loop", (_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "/loop");
      res.end();
    });
    expect(await service().svc.fetch({ url: `${base}/loop` })).toEqual({ ok: false, status: 502, reason: "too-many-redirects" });
  });

  it("refuses private addresses through the egress policy", async () => {
    // 10.0.0.1 is never dialled: the egress policy refuses it after resolution.
    expect(await service().svc.fetch({ url: "https://10.0.0.1/users/bob" })).toEqual({ ok: false, status: 403, reason: "unsafe-target" });
    expect(await service().svc.fetch({ url: "https://user:pass@remote.example/a" })).toEqual({ ok: false, status: 400, reason: "invalid-url" });
    expect(await service().svc.fetch({ url: "file:///etc/passwd" })).toEqual({ ok: false, status: 400, reason: "invalid-url" });
  });

  it("caps the size, requires JSON, and does not pass remote errors through as content", async () => {
    routes.set("/big", json({ id: `${base}/big`, filler: "x".repeat(4096) }));
    expect(await service({ maxBytes: 1024 }).svc.fetch({ url: `${base}/big` })).toEqual({ ok: false, status: 413, reason: "too-large" });
    routes.set("/html", (_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<script>alert(1)</script>");
    });
    expect(await service().svc.fetch({ url: `${base}/html` })).toEqual({ ok: false, status: 415, reason: "unsupported-type" });
    routes.set("/broken", (_req, res) => {
      res.statusCode = 500;
      res.end("stack trace");
    });
    expect(await service().svc.fetch({ url: `${base}/broken` })).toEqual({ ok: false, status: 502, reason: "remote-status" });
    expect(await service().svc.fetch({ url: `${base}/missing` })).toEqual({ ok: false, status: 404, reason: "remote-status" });
  });

  it("an object claiming another origin is fetched from that origin, and must agree", async () => {
    // Served from /spoof but claims to be /users/bob on the same server: same origin, accepted.
    routes.set("/spoof-same", json({ id: `${base}/users/bob`, type: "Person" }));
    expect((await service().svc.fetch({ url: `${base}/spoof-same` })).ok).toBe(true);

    // A second server is a different origin (another port).
    let homeBody: unknown = null;
    const home = createServer((_req, res) => {
      res.setHeader("content-type", "application/activity+json");
      res.end(JSON.stringify(homeBody));
    });
    await new Promise<void>((resolve) => home.listen(0, "127.0.0.1", resolve));
    const homeBase = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;
    try {
      // Claims to be Carol from the other origin; the home server agrees: its copy is returned.
      homeBody = { id: `${homeBase}/users/carol`, type: "Person", name: "Carol (from home)" };
      routes.set("/claims-carol", json({ id: `${homeBase}/users/carol`, type: "Person", name: "forged" }));
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toMatchObject({
        ok: true,
        body: { name: "Carol (from home)" },
        finalUrl: `${homeBase}/users/carol`,
      });

      // The home server says it is someone else: refused.
      homeBody = { id: `${homeBase}/users/dave`, type: "Person" };
      expect(await service().svc.fetch({ url: `${base}/claims-carol` })).toEqual({ ok: false, status: 502, reason: "origin-mismatch" });
    } finally {
      await new Promise<void>((resolve) => home.close(() => resolve()));
    }
  });
});

describe("POST /internal/ap/fetch", () => {
  async function app() {
    const instance = Fastify();
    const { svc } = service();
    registerRemoteFetchRoute(instance, { service: svc, token: "sidecar-token", localActorOrigins: ["https://pod.example"] });
    await instance.ready();
    return instance;
  }

  it("needs the sidecar token", async () => {
    const instance = await app();
    const response = await instance.inject({ method: "POST", url: "/internal/ap/fetch", payload: { url: `${base}/users/bob` } });
    expect(response.statusCode).toBe(401);
    const wrong = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer nope" },
      payload: { url: `${base}/users/bob` },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it("signs only as an actor of this provider", async () => {
    const instance = await app();
    const response = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}/users/bob`, signAs: "https://elsewhere.example/eve" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "invalid-signer" });
  });

  it("returns the object, uncacheable", async () => {
    routes.set("/users/bob", json({ id: `${base}/users/bob`, type: "Person" }));
    const instance = await app();
    const response = await instance.inject({
      method: "POST",
      url: "/internal/ap/fetch",
      headers: { authorization: "Bearer sidecar-token" },
      payload: { url: `${base}/users/bob`, signAs: "https://pod.example/alice" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({ body: { type: "Person" }, finalUrl: `${base}/users/bob` });
  });
});
