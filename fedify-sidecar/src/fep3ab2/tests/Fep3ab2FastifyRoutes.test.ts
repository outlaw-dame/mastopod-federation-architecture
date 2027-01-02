import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerFep3ab2Routes } from "../Fep3ab2FastifyRoutes.js";
import { FepAuthorityClientError } from "../Fep3ab2ActivityPodsClient.js";
import { Fep3ab2EventHub } from "../Fep3ab2EventHub.js";
import { Fep3ab2ReplayStore, buildReplayEventId } from "../Fep3ab2ReplayStore.js";
import { Fep3ab2SessionStore } from "../Fep3ab2SessionStore.js";
import type { FepAuthorizeTopicsResponse } from "../contracts.js";
import { MemoryRedis } from "./MemoryRedis.js";

const PRINCIPAL = "https://example.com/users/alice";
const USER_AUTH_HEADER = "Bearer user-auth-token";

function createAuthorityClient() {
  return {
    resolvePrincipal: vi.fn(async (context: { authorization?: string }) => {
      if (context.authorization === USER_AUTH_HEADER) {
        return { principal: PRINCIPAL };
      }
      throw new FepAuthorityClientError("login required", "login_required", 401);
    }),
    authorizeTopics: vi.fn(async (_principal: string, topics: string[]): Promise<FepAuthorizeTopicsResponse> => {
      const deniedTopics = topics
        .filter((topic) => topic === "notifications")
        .map((topic) => ({ topic, reasonCode: "private_topic_not_enabled" }));
      return {
        allowedTopics: topics.filter((topic) => topic !== "notifications"),
        deniedTopics,
      };
    }),
  };
}

async function buildApp(options: { publicTopics?: boolean } = {}) {
  const app = Fastify();
  const redis = new MemoryRedis();
  const sessionStore = new Fep3ab2SessionStore(redis as any, {
    ticketSecret: "test-secret",
    ticketTtlSec: 300,
  });
  const eventHub = new Fep3ab2EventHub(60_000);
  const replayStore = new Fep3ab2ReplayStore(redis as any, {
    prefix: "test-fep",
    ttlSec: 300,
    maxReplayEvents: 50,
  });
  const authorityClient = createAuthorityClient();

  registerFep3ab2Routes(app, {
    authorityClient: authorityClient as any,
    sessionStore,
    eventHub,
    replayStore,
    cookieSecure: false,
    ...options,
  });

  await app.ready();
  return { app, sessionStore, eventHub, replayStore, authorityClient, redis };
}

function getCookie(response: { headers: Record<string, string | string[] | number | undefined> }): string {
  const raw = response.headers["set-cookie"];
  const cookieHeader = Array.isArray(raw) ? raw[0] : raw;
  if (typeof cookieHeader !== "string" || !cookieHeader) {
    throw new Error("missing set-cookie header");
  }
  return cookieHeader.split(";")[0] ?? cookieHeader;
}

describe("Fep3ab2FastifyRoutes", () => {
  const apps: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) {
        await app.close();
      }
    }
  });

  it("creates a control session and returns the ticket cookie", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);

    const response = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control",
      headers: {
        authorization: USER_AUTH_HEADER,
      },
    });

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({
      wildcard_support: true,
      subscriptions_url: expect.stringContaining("/streaming/control/subscriptions"),
      stream_url: expect.stringContaining("/streaming/stream"),
    });
    expect(getCookie(response)).toContain("ap_stream_ticket=");
  });

  it("refuses public topics when no public events come in, and leaves private ones to the authority", async () => {
    const runtime = await buildApp({ publicTopics: false });
    apps.push(runtime.app);
    const session = await runtime.app.inject({
      method: "POST", url: "/streaming/control", headers: { authorization: USER_AUTH_HEADER },
    });
    expect(session.json()).toMatchObject({ wildcard_support: false });
    const subscribe = (topics: string[]) => runtime.app.inject({
      method: "POST",
      url: "/streaming/control/subscriptions",
      headers: { authorization: USER_AUTH_HEADER, cookie: getCookie(session) },
      payload: { topics },
    });

    const refused = await subscribe(["notifications", "feeds/public/unified", "feeds/global"]);
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({
      error: "topic_unavailable",
      unavailableTopics: ["feeds/public/unified", "feeds/global"],
    });
    expect(runtime.authorityClient.authorizeTopics).not.toHaveBeenCalled();
    await subscribe(["notifications"]);
    expect(runtime.authorityClient.authorizeTopics).toHaveBeenCalledTimes(1);
  });

  it("accepts bounded wildcard URI subscriptions and rejects denied topics", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);

    const sessionResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control",
      headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(sessionResponse);

    const deniedResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control/subscriptions",
      headers: {
        authorization: USER_AUTH_HEADER,
        cookie,
      },
      payload: {
        topics: ["notifications"],
      },
    });
    expect(deniedResponse.statusCode).toBe(403);

    const addResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control/subscriptions",
      headers: {
        authorization: USER_AUTH_HEADER,
        cookie,
      },
      payload: {
        topics: ["feeds/public/local", "server.example/note/#"],
      },
    });
    expect(addResponse.statusCode).toBe(200);
    expect(addResponse.json()).toEqual({
      topics: ["feeds/public/local", "server.example/note/#"],
    });
  });

  it("does not consume a stream ticket when principal authentication fails", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);

    const sessionResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control",
      headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(sessionResponse);

    const addResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control/subscriptions",
      headers: {
        authorization: USER_AUTH_HEADER,
        cookie,
      },
      payload: {
        topics: ["feeds/public/local"],
      },
    });
    expect(addResponse.statusCode).toBe(200);

    const unauthorizedStream = await runtime.app.inject({
      method: "GET",
      url: "/streaming/stream",
      headers: {
        accept: "text/event-stream",
        cookie,
      },
    });
    expect(unauthorizedStream.statusCode).toBe(401);

    const ticket = cookie.split("=")[1] ?? "";
    const session = await runtime.sessionStore.loadControlSession(ticket, PRINCIPAL);

    const registered = vi.spyOn(runtime.eventHub, "registerConnection");
    const streamPromise = runtime.app.inject({
      method: "GET",
      url: "/streaming/stream",
      headers: {
        accept: "text/event-stream",
        authorization: USER_AUTH_HEADER,
        cookie,
      },
    });

    try {
      await vi.waitFor(() => expect(registered).toHaveBeenCalledTimes(1));
      runtime.eventHub.publish({
        topic: "feeds/public/local",
        event: "activitypub",
        id: "evt-1",
        data: {
          topic: "feeds/public/local",
          payload: { id: "https://example.com/activities/1", type: "Create" },
        },
      });
    } finally {
      runtime.eventHub.closeSession(session.sessionId, "test-complete");
    }

    const streamResponse = await streamPromise;
    expect(streamResponse.statusCode).toBe(200);
    expect(streamResponse.payload).toContain("event: activitypub");
  });

  it("matches wildcard URI subscriptions and prevents ticket reuse", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);

    const sessionResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control",
      headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(sessionResponse);

    const addResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control/subscriptions",
      headers: {
        authorization: USER_AUTH_HEADER,
        cookie,
      },
      payload: {
        topics: ["server.example/note/#"],
      },
    });
    expect(addResponse.statusCode).toBe(200);

    const ticket = cookie.split("=")[1] ?? "";
    const session = await runtime.sessionStore.loadControlSession(ticket, PRINCIPAL);

    const registered = vi.spyOn(runtime.eventHub, "registerConnection");
    const streamPromise = runtime.app.inject({
      method: "GET",
      url: "/streaming/stream",
      headers: {
        accept: "text/event-stream",
        authorization: USER_AUTH_HEADER,
        cookie,
      },
    });

    try {
      await vi.waitFor(() => expect(registered).toHaveBeenCalledTimes(1));
      runtime.eventHub.publish({
        topic: "server.example/note/123",
        event: "activitypub",
        id: "evt-2",
        data: {
          topic: "server.example/note/123",
          payload: { id: "https://server.example/note/123", type: "Note" },
        },
      });
    } finally {
      runtime.eventHub.closeSession(session.sessionId, "test-complete");
    }

    const streamResponse = await streamPromise;
    expect(streamResponse.statusCode).toBe(200);
    expect(streamResponse.payload).toContain("\"topic\":\"server.example/note/123\"");

    const secondAttempt = await runtime.app.inject({
      method: "GET",
      url: "/streaming/stream",
      headers: {
        accept: "text/event-stream",
        authorization: USER_AUTH_HEADER,
        cookie,
      },
    });
    expect(secondAttempt.statusCode).toBe(409);
  });

  it("requires current object authority before replaying historical content", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);

    const sessionResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control",
      headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(sessionResponse);
    const ticket = cookie.split("=")[1] ?? "";

    const addResponse = await runtime.app.inject({
      method: "POST",
      url: "/streaming/control/subscriptions",
      headers: {
        authorization: USER_AUTH_HEADER,
        cookie,
      },
      payload: {
        topics: ["feeds/public/local"],
      },
    });
    expect(addResponse.statusCode).toBe(200);

    const previous = await runtime.replayStore.append({
      topic: "feeds/public/local",
      event: "activitypub",
      data: {
        topic: "feeds/public/local",
        payload: { id: "https://example.com/activities/older", type: "Create" },
      },
    });
    const replayed = await runtime.replayStore.append({
      topic: "feeds/public/local",
      event: "activitypub",
      data: {
        topic: "feeds/public/local",
        payload: { id: "https://example.com/activities/newer", type: "Create" },
      },
    });
    expect(previous).not.toBeNull();
    expect(replayed).not.toBeNull();

    const session = await runtime.sessionStore.loadControlSession(ticket, PRINCIPAL);

    const streamPromise = runtime.app.inject({
      method: "GET",
      url: "/streaming/stream",
      headers: {
        accept: "text/event-stream",
        authorization: USER_AUTH_HEADER,
        cookie,
        "last-event-id": buildReplayEventId(previous?.sequence ?? 0),
      },
    });

    const streamResponse = await streamPromise;
    expect(streamResponse.statusCode).toBe(200);
    expect(streamResponse.payload).toContain('"cause":"current_authority_required"');
    expect(streamResponse.payload).not.toContain("https://example.com/activities/newer");
    expect(streamResponse.payload).not.toContain("event: activitypub");
    expect(streamResponse.payload).not.toContain(`id: ${buildReplayEventId(replayed?.sequence ?? 0)}`);
  });
  it("replays only reconstructed static invalidations, not retained source payloads", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);
    const created = await runtime.app.inject({
      method: "POST", url: "/streaming/control", headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(created);
    const added = await runtime.app.inject({
      method: "POST", url: "/streaming/control/subscriptions",
      headers: { authorization: USER_AUTH_HEADER, cookie }, payload: { topics: ["feeds/global"] },
    });
    expect(added.statusCode).toBe(200);
    const first = await runtime.replayStore.append({ topic: "feeds/global", event: "feed", data: { reason: "refresh_required" } });
    const next = await runtime.replayStore.append({
      topic: "feeds/global", event: "feed", data: { reason: "refresh_required", payload: { text: "old source data" } },
    });
    const session = await runtime.sessionStore.loadControlSession(cookie.split("=")[1]!, PRINCIPAL);
    const replayDelivery = vi.spyOn(runtime.eventHub, "sendReplay");
    const pending = runtime.app.inject({
      method: "GET", url: "/streaming/stream",
      headers: { authorization: USER_AUTH_HEADER, cookie, accept: "text/event-stream", "last-event-id": first!.wireId },
    });
    try {
      await vi.waitFor(() => expect(replayDelivery).toHaveBeenCalledTimes(1));
    } finally {
      runtime.eventHub.closeSession(session.sessionId, "test-complete");
    }
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.payload).toContain(`id: ${next!.wireId}`);
    expect(response.payload).toContain('"topic":"feeds/global","reason":"refresh_required"');
    expect(response.payload).not.toContain("old source data");
  });

  it("signals explicit reconciliation when a retained replay record is missing", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);
    const sessionResponse = await runtime.app.inject({
      method: "POST", url: "/streaming/control", headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(sessionResponse);
    const add = await runtime.app.inject({
      method: "POST", url: "/streaming/control/subscriptions",
      headers: { authorization: USER_AUTH_HEADER, cookie }, payload: { topics: ["feeds/public/unified"] },
    });
    expect(add.statusCode).toBe(200);
    const first = await runtime.replayStore.append({ topic: "feeds/public/unified", event: "canonical", data: { n: 1 } });
    await runtime.replayStore.append({ topic: "feeds/public/unified", event: "canonical", data: { n: 2 } });
    await runtime.redis.del("test-fep:replay:event:2");
    const result = await runtime.app.inject({
      method: "GET", url: "/streaming/stream", headers: {
        accept: "text/event-stream", authorization: USER_AUTH_HEADER, cookie, "last-event-id": first!.wireId,
      },
    });
    expect(result.statusCode).toBe(200);
    expect(result.payload).toContain("event: feed");
    expect(result.payload).toContain('"replayStatus":"resync_required"');
    expect(result.payload).toContain('"cause":"record_missing"');
    expect(result.payload).not.toContain("event: canonical");
  });
  it("rejects a same-length substituted authorization grant", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);
    const created = await runtime.app.inject({
      method: "POST", url: "/streaming/control", headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(created);
    runtime.authorityClient.authorizeTopics.mockResolvedValueOnce({
      allowedTopics: ["feeds/public/remote"], deniedTopics: [],
    });
    const result = await runtime.app.inject({
      method: "POST", url: "/streaming/control/subscriptions",
      headers: { authorization: USER_AUTH_HEADER, cookie },
      payload: { topics: ["feeds/public/local"] },
    });
    expect(result.statusCode).toBe(403);
    const session = await runtime.sessionStore.loadControlSession(cookie.split("=")[1]!, PRINCIPAL);
    expect(session.topics).toEqual([]);
  });

  it("denies a previously permitted subscription when authority changes before connection", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);
    const created = await runtime.app.inject({
      method: "POST", url: "/streaming/control", headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(created);
    const added = await runtime.app.inject({
      method: "POST", url: "/streaming/control/subscriptions",
      headers: { authorization: USER_AUTH_HEADER, cookie },
      payload: { topics: ["feeds/public/local"] },
    });
    expect(added.statusCode).toBe(200);
    runtime.authorityClient.authorizeTopics.mockResolvedValueOnce({
      allowedTopics: [], deniedTopics: [{ topic: "feeds/public/local", reasonCode: "revoked" }],
    });
    const result = await runtime.app.inject({
      method: "GET", url: "/streaming/stream",
      headers: { authorization: USER_AUTH_HEADER, cookie, accept: "text/event-stream" },
    });
    expect(result.statusCode).toBe(403);
    expect(result.headers["content-type"]).not.toContain("text/event-stream");
  });

  it("does not silently treat an oversized resume cursor as a fresh stream", async () => {
    const runtime = await buildApp();
    apps.push(runtime.app);
    const created = await runtime.app.inject({
      method: "POST", url: "/streaming/control", headers: { authorization: USER_AUTH_HEADER },
    });
    const cookie = getCookie(created);
    const result = await runtime.app.inject({
      method: "GET", url: "/streaming/stream",
      headers: { authorization: USER_AUTH_HEADER, cookie, accept: "text/event-stream", "last-event-id": "x".repeat(513) },
    });
    expect(result.statusCode).toBe(200);
    expect(result.payload).toContain('"replayStatus":"resync_required"');
    expect(result.payload).toContain('"cause":"cursor_invalid"');
  });

});
