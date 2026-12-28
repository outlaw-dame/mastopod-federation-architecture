import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { proofTarget, registerFep3ab2Routes } from "../Fep3ab2FastifyRoutes.js";
import { Fep3ab2EventHub } from "../Fep3ab2EventHub.js";
import { Fep3ab2ReplayStore } from "../Fep3ab2ReplayStore.js";
import { Fep3ab2SessionStore } from "../Fep3ab2SessionStore.js";
import { MemoryRedis } from "./MemoryRedis.js";

// An app whose token is bound to its key signs a DPoP proof for each stream request. ActivityPods can only check it
// against the address the app signed: this sidecar's public address, from its configured base URL, never from the
// request's own Host or X-Forwarded headers, which a caller controls.
describe("proofTarget", () => {
  const request = { method: "post", url: "/streaming/control?x=1" };

  it("gives the proof, method and public address without the query", () => {
    expect(proofTarget(request, "https://sidecar.example/", "proof")).toEqual({
      dpop: "proof",
      method: "POST",
      url: "https://sidecar.example/streaming/control",
    });
  });

  it("forwards nothing without an https public base URL", () => {
    expect(proofTarget(request, undefined, "proof")).toEqual({});
    expect(proofTarget(request, "http://sidecar.example/", "proof")).toEqual({});
    expect(proofTarget(request, "not a url", "proof")).toEqual({});
  });

  it("keeps the request path on the configured origin", () => {
    expect(proofTarget({ method: "GET", url: "//evil.example/streaming/stream" }, "https://sidecar.example", "p"))
      .toEqual({ dpop: "p", method: "GET", url: "https://sidecar.example/streaming/stream" });
    expect(proofTarget({ method: "GET", url: "/a//b" }, "https://sidecar.example/base/", "p"))
      .toEqual({ dpop: "p", method: "GET", url: "https://sidecar.example/a//b" });
  });
});

describe("stream routes", () => {
  it("send the proof to ActivityPods with the public address, not the Host header", async () => {
    const app = Fastify();
    const redis = new MemoryRedis();
    const resolvePrincipal = vi.fn(async () => ({ principal: "https://pod.example/alice" }));
    registerFep3ab2Routes(app, {
      authorityClient: { resolvePrincipal, authorizeTopics: vi.fn() } as any,
      sessionStore: new Fep3ab2SessionStore(redis as any, { ticketSecret: "test-secret", ticketTtlSec: 300 }),
      eventHub: new Fep3ab2EventHub(60_000),
      replayStore: new Fep3ab2ReplayStore(redis as any, { prefix: "t", ttlSec: 300, maxReplayEvents: 10 }),
      cookieSecure: false,
      publicBaseUrl: "https://sidecar.example",
    });
    await app.ready();
    await app.inject({
      method: "POST",
      url: "/streaming/control",
      headers: { host: "attacker.example", authorization: "DPoP token", dpop: "proof", "content-type": "application/json" },
      payload: {},
    });
    expect(resolvePrincipal).toHaveBeenCalledWith(expect.objectContaining({
      authorization: "DPoP token",
      dpop: "proof",
      method: "POST",
      url: "https://sidecar.example/streaming/control",
    }));
    await app.close();
  });

  it("let a browser app on an allowed origin send its DPoP proof", async () => {
    const app = Fastify();
    const redis = new MemoryRedis();
    registerFep3ab2Routes(app, {
      authorityClient: { resolvePrincipal: vi.fn(), authorizeTopics: vi.fn() } as any,
      sessionStore: new Fep3ab2SessionStore(redis as any, { ticketSecret: "test-secret", ticketTtlSec: 300 }),
      eventHub: new Fep3ab2EventHub(60_000),
      replayStore: new Fep3ab2ReplayStore(redis as any, { prefix: "t", ttlSec: 300, maxReplayEvents: 10 }),
      cookieSecure: false,
      allowedOrigins: ["https://app.example"],
    });
    await app.ready();
    for (const url of ["/streaming/control", "/streaming/control/subscriptions", "/streaming/stream"]) {
      const res = await app.inject({
        method: "OPTIONS",
        url,
        headers: { origin: "https://app.example", "access-control-request-headers": "authorization,dpop" },
      });
      const allowed = String(res.headers["access-control-allow-headers"] ?? "").toLowerCase().split(",");
      expect(allowed).toContain("dpop");
      expect(allowed).toContain("authorization");
    }
    await app.close();
  });
});

