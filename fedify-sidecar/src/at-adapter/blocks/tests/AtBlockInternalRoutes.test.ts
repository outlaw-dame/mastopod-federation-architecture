import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAtBlockInternalRoutes } from "../AtBlockInternalRoutes.js";
import { AtBlockWriteError } from "../AtBlockWriteService.js";
import { AtBlockPodNotifier, AT_BLOCK_NOTIFY_PATH } from "../AtBlockPodNotifier.js";
import { InMemoryAtBlockRelationStore, RedisAtBlockRelationStore } from "../AtBlockRelationStore.js";

const TOKEN = "internal-secret";
const OWNER = "https://pod.example/alice";
const LIST = "at://did:plc:listowner/app.bsky.graph.list/3kmod";

function app(overrides: { block?: any; tellBlocksChanged?: any } = {}) {
  const server = Fastify();
  const writeService = {
    block: overrides.block ?? vi.fn().mockResolvedValue({ created: true, subjectDid: "did:plc:bob", uri: "at://x", rkey: "3k" }),
    unblock: vi.fn().mockResolvedValue({ deleted: 1, subjectDid: "did:plc:bob" }),
    list: vi.fn().mockResolvedValue({ did: "did:plc:alice", blocks: [], removed: [] }),
    describeSubject: vi.fn().mockResolvedValue({ did: "did:plc:bob", handle: "bob.example.com", alsoKnownAs: [] }),
    subscribeList: vi.fn().mockResolvedValue({ created: true, listUri: LIST, uri: "at://y", rkey: "3l", name: "Spam" }),
    unsubscribeList: vi.fn().mockResolvedValue({ deleted: 1, listUri: LIST }),
    listSubscriptions: vi.fn().mockResolvedValue({ did: "did:plc:alice", lists: [], removed: [] }),
  };
  const relations = {
    relationship: vi.fn(async (_a: string, b: string) => ({ blocking: b === "did:plc:bob", blockedBy: b === "did:plc:mallory" })),
  };
  const identityRepo = {
    getByCanonicalAccountId: vi.fn(async (id: string) => (id === OWNER ? { atprotoDid: "did:plc:alice" } : null)),
  };
  registerAtBlockInternalRoutes(server, { bearerToken: TOKEN, writeService, relations, identityRepo: identityRepo as any, tellBlocksChanged: overrides.tellBlocksChanged });
  return { server, writeService, relations };
}

const auth = { authorization: `Bearer ${TOKEN}` };

describe("ATProto block internal routes", () => {
  it("require the internal bearer token", async () => {
    const { server, writeService } = app();
    const res = await server.inject({ method: "POST", url: "/api/internal/atproto/blocks", payload: { canonicalAccountId: OWNER, subject: "did:plc:bob" } });
    expect(res.statusCode).toBe(401);
    const wrong = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks",
      headers: { authorization: "Bearer nope" },
      payload: { canonicalAccountId: OWNER, subject: "did:plc:bob" },
    });
    expect(wrong.statusCode).toBe(401);
    expect(writeService.block).not.toHaveBeenCalled();
  });

  it("are not registered without a token", async () => {
    const server = Fastify();
    registerAtBlockInternalRoutes(server, {
      bearerToken: "",
      writeService: {} as any,
      relations: {} as any,
      identityRepo: {} as any,
    });
    expect((await server.inject({ method: "GET", url: "/api/internal/atproto/blocks" })).statusCode).toBe(404);
  });

  it("pass on whose blocks changed, and say when that failed", async () => {
    const url = "/api/internal/atproto/blocks/changed";
    const tellBlocksChanged = vi.fn(async () => undefined);
    const { server } = app({ tellBlocksChanged });
    const send = (to: typeof server, payload: object, headers: Record<string, string> = auth) => to.inject({ method: "POST", url, headers, payload });
    expect((await send(server, { canonicalAccountIds: [OWNER] }, {})).statusCode).toBe(401);
    expect((await send(server, { canonicalAccountIds: [] })).statusCode).toBe(400);
    expect(tellBlocksChanged).not.toHaveBeenCalled();
    expect((await send(server, { canonicalAccountIds: [OWNER, OWNER] })).json()).toEqual({ told: true });
    expect(tellBlocksChanged).toHaveBeenCalledExactlyOnceWith([OWNER]);
    expect((await send(app().server, { canonicalAccountIds: [OWNER] })).json()).toEqual({ told: false });
    const failing = app({ tellBlocksChanged: vi.fn(async () => { throw new Error("away"); }) });
    expect((await send(failing.server, { canonicalAccountIds: [OWNER] })).statusCode).toBe(502);
  });

  it("block, remove, list and describe", async () => {
    const { server, writeService } = app();
    const blocked = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks",
      headers: auth,
      payload: { canonicalAccountId: OWNER, subject: "did:plc:bob" },
    });
    expect(blocked.statusCode).toBe(200);
    expect(blocked.json()).toEqual({ created: true, subjectDid: "did:plc:bob", uri: "at://x", rkey: "3k" });
    expect(blocked.headers["cache-control"]).toBe("no-store");
    expect(writeService.block).toHaveBeenCalledWith(OWNER, "did:plc:bob");

    const removed = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks/remove",
      headers: auth,
      payload: { canonicalAccountId: OWNER, subject: "bob.example.com" },
    });
    expect(removed.json()).toEqual({ deleted: 1, subjectDid: "did:plc:bob" });
    expect(writeService.unblock).toHaveBeenCalledWith(OWNER, "bob.example.com");

    const listed = await server.inject({
      method: "GET",
      url: `/api/internal/atproto/blocks?canonicalAccountId=${encodeURIComponent(OWNER)}`,
      headers: auth,
    });
    expect(listed.json()).toEqual({ did: "did:plc:alice", blocks: [], removed: [] });

    const described = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/identity/describe",
      headers: auth,
      payload: { subject: "did:plc:bob" },
    });
    expect(described.json()).toEqual({ did: "did:plc:bob", handle: "bob.example.com", alsoKnownAs: [] });
  });

  it("answer relationships both ways for the owner's DID", async () => {
    const { server, relations } = app();
    const res = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks/relationships",
      headers: auth,
      payload: { canonicalAccountId: OWNER, dids: ["did:plc:bob", "did:plc:mallory", "did:plc:zed", "nonsense"] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      did: "did:plc:alice",
      relationships: {
        "did:plc:bob": { blocking: true, blockedBy: false },
        "did:plc:mallory": { blocking: false, blockedBy: true },
        "did:plc:zed": { blocking: false, blockedBy: false },
        nonsense: { blocking: false, blockedBy: false },
      },
    });
    expect(relations.relationship).toHaveBeenCalledWith("did:plc:alice", "did:plc:mallory");

    const bad = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks/relationships",
      headers: auth,
      payload: { canonicalAccountId: OWNER, dids: [] },
    });
    expect(bad.statusCode).toBe(400);
    const unknown = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks/relationships",
      headers: auth,
      payload: { canonicalAccountId: "https://pod.example/nobody", dids: ["did:plc:bob"] },
    });
    expect(unknown.statusCode).toBe(404);
  });

  it("map service errors to their status and code, and hide unexpected ones", async () => {
    const refused = app({ block: vi.fn().mockRejectedValue(new AtBlockWriteError(409, "ExternalAccount", "hosted elsewhere")) });
    const res = await refused.server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks",
      headers: auth,
      payload: { canonicalAccountId: OWNER, subject: "did:plc:bob" },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "ExternalAccount", message: "hosted elsewhere" });

    const broken = app({ block: vi.fn().mockRejectedValue(new Error("secret internals")) });
    const failed = await broken.server.inject({
      method: "POST",
      url: "/api/internal/atproto/blocks",
      headers: auth,
      payload: { canonicalAccountId: OWNER, subject: "did:plc:bob" },
    });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain("secret internals");
  });
});

describe("list members for the Pod (POST /api/internal/atproto/lists/members)", () => {
  const OWNER_DID = "did:plc:listowner";
  function membership(overrides: Record<string, unknown> = {}) {
    return {
      uri: LIST,
      ownerDid: OWNER_DID,
      exists: true,
      purpose: "app.bsky.graph.defs#modlist",
      name: "Spam",
      cid: "bafylist",
      isModlist: true,
      items: new Map(),
      memberCounts: new Map([["did:plc:spam1", 1], [OWNER_DID, 1], ["did:plc:spam2", 2]]),
      complete: true,
      fetchedAt: "2026-12-21T10:00:00.000Z",
      ...overrides,
    };
  }

  function server(resolved: unknown, resolveListUri = vi.fn(async (input: unknown) => {
    if (input === LIST || input === "https://bsky.app/profile/spam.example/lists/3kmod") return LIST;
    if (input === "at://gone.example/app.bsky.graph.list/3k") throw new AtBlockWriteError(404, "SubjectNotFound", "Handle gone.example does not resolve");
    throw new AtBlockWriteError(400, "InvalidList", "Not a list");
  })) {
    const app = Fastify();
    const resolve = vi.fn(async () => resolved as any);
    registerAtBlockInternalRoutes(app, {
      bearerToken: TOKEN,
      writeService: {} as any,
      relations: {} as any,
      identityRepo: {} as any,
      listMembers: { resolveListUri: resolveListUri as any, resolve },
    });
    return { app, resolve };
  }
  const post = (app: ReturnType<typeof Fastify>, payload: Record<string, unknown>, headers: Record<string, string> = auth) =>
    app.inject({ method: "POST", url: "/api/internal/atproto/lists/members", headers, payload });

  it("needs the internal token, and is not there without the list reader", async () => {
    const { app: withLists, resolve } = server(membership());
    expect((await post(withLists, { list: LIST }, {})).statusCode).toBe(401);
    expect(resolve).not.toHaveBeenCalled();
    expect((await post(app().server, { list: LIST })).statusCode).toBe(404);
  });

  it("answers a moderation list's members (never its owner), from an at:// URI or a bsky.app link", async () => {
    const { app, resolve } = server(membership());
    const res = await post(app, { list: "https://bsky.app/profile/spam.example/lists/3kmod" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({
      listUri: LIST,
      name: "Spam",
      purpose: "app.bsky.graph.defs#modlist",
      members: ["did:plc:spam1", "did:plc:spam2"],
      memberCount: 2,
      complete: true,
    });
    expect(resolve).toHaveBeenCalledWith(LIST);
  });

  it("is bounded: a limit, or a read that stopped at its bound, answers complete: false", async () => {
    expect((await post(server(membership()).app, { list: LIST, limit: 1 })).json()).toMatchObject({
      members: ["did:plc:spam1"],
      memberCount: 2,
      complete: false,
    });
    expect((await post(server(membership({ complete: false })).app, { list: LIST })).json()).toMatchObject({
      members: ["did:plc:spam1", "did:plc:spam2"],
      complete: false,
    });
    for (const limit of [0, -1, 1.5, "many"]) {
      expect((await post(server(membership()).app, { list: LIST, limit })).statusCode).toBe(400);
    }
  });

  it("answers no members for a list that is not a moderation list", async () => {
    const curated = membership({ purpose: "app.bsky.graph.defs#curatelist", isModlist: false, memberCounts: new Map() });
    expect((await post(server(curated).app, { list: LIST })).json()).toEqual({
      listUri: LIST,
      name: "Spam",
      purpose: "app.bsky.graph.defs#curatelist",
      members: [],
      memberCount: 0,
      complete: true,
    });
  });

  it("answers 400 InvalidList, 404 ListNotFound and 502 ListUnavailable", async () => {
    const bad = await post(server(membership()).app, { list: "nope" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("InvalidList");
    const missing = await post(server(membership({ exists: false })).app, { list: LIST });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe("ListNotFound");
    const noOwner = await post(server(membership()).app, { list: "at://gone.example/app.bsky.graph.list/3k" });
    expect(noOwner.statusCode).toBe(404);
    expect(noOwner.json().error).toBe("ListNotFound");
    const unreadable = await post(server(null).app, { list: LIST });
    expect(unreadable.statusCode).toBe(502);
    expect(unreadable.json().error).toBe("ListUnavailable");
  });
});

describe("AtBlockPodNotifier", () => {
  const event = {
    event: "block.created" as const,
    blockerDid: "did:plc:mallory",
    subjectDid: "did:plc:alice",
    rkey: "3k",
    uri: "at://did:plc:mallory/app.bsky.graph.block/3k",
    blockerCanonicalAccountId: null,
    subjectCanonicalAccountId: OWNER,
    source: "network" as const,
    occurredAt: "2026-12-04T10:00:00.000Z",
  };

  it("posts the change to ActivityPods with the internal token", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    const notifier = new AtBlockPodNotifier({ activityPodsBaseUrl: "http://activitypods:3000", bearerToken: TOKEN, fetchImpl });
    await notifier.notify(event);
    expect(fetchImpl).toHaveBeenCalledWith(
      `http://activitypods:3000${AT_BLOCK_NOTIFY_PATH}`,
      expect.objectContaining({
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(event),
      }),
    );
  });

  it("throws on a refusal, and refuses an insecure public URL or an empty token", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("nope", { status: 401 }));
    const notifier = new AtBlockPodNotifier({ activityPodsBaseUrl: "https://pods.example", bearerToken: TOKEN, fetchImpl });
    await expect(notifier.notify(event)).rejects.toThrow("ActivityPods refused the block notice (401)");
    expect(() => new AtBlockPodNotifier({ activityPodsBaseUrl: "http://pods.example.com", bearerToken: TOKEN })).toThrow();
    expect(() => new AtBlockPodNotifier({ activityPodsBaseUrl: "https://pods.example", bearerToken: " " })).toThrow();
  });
});

describe("RedisAtBlockRelationStore", () => {
  function fakeRedis() {
    const strings = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    return {
      get: vi.fn(async (key: string) => strings.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => { strings.set(key, value); }),
      del: vi.fn(async (key: string) => { strings.delete(key); }),
      sadd: vi.fn(async (key: string, member: string) => { (sets.get(key) ?? sets.set(key, new Set()).get(key)!).add(member); }),
      srem: vi.fn(async (key: string, member: string) => { sets.get(key)?.delete(member); }),
      scard: vi.fn(async (key: string) => sets.get(key)?.size ?? 0),
      smembers: vi.fn(async (key: string) => [...(sets.get(key) ?? [])]),
    };
  }

  it("behaves like the in-memory store", async () => {
    for (const store of [new RedisAtBlockRelationStore(fakeRedis()), new InMemoryAtBlockRelationStore()]) {
      expect(await store.put("did:plc:a", "3k1", "did:plc:b")).toBe(true);
      expect(await store.put("did:plc:a", "3k1", "did:plc:b")).toBe(false);
      expect(await store.put("did:plc:a", "3k2", "did:plc:b")).toBe(true);
      expect(await store.isBlocking("did:plc:a", "did:plc:b")).toBe(true);
      expect(await store.isBlocking("did:plc:b", "did:plc:a")).toBe(false);
      expect(await store.remove("did:plc:a", "3k1")).toBe("did:plc:b");
      expect(await store.isBlocking("did:plc:a", "did:plc:b")).toBe(true);
      expect(await store.remove("did:plc:a", "3k2")).toBe("did:plc:b");
      expect(await store.remove("did:plc:a", "3k2")).toBeNull();
      expect(await store.isBlocking("did:plc:a", "did:plc:b")).toBe(false);
      // a record whose subject changes moves to the new pair
      await store.put("did:plc:a", "3k3", "did:plc:b");
      expect(await store.put("did:plc:a", "3k3", "did:plc:c")).toBe(true);
      expect(await store.isBlocking("did:plc:a", "did:plc:b")).toBe(false);
      expect(await store.isBlocking("did:plc:a", "did:plc:c")).toBe(true);

      // When the network last confirmed a pair; forgotten with the pair.
      expect(await store.verifiedAt("did:plc:a", "did:plc:c")).toBeNull();
      await store.markVerified("did:plc:a", "did:plc:c", 1_700_000_000_000);
      expect(await store.verifiedAt("did:plc:a", "did:plc:c")).toBe(1_700_000_000_000);
      await store.put("did:plc:a", "3k4", "did:plc:c");
      expect((await store.removePair("did:plc:a", "did:plc:c")).sort()).toEqual(["3k3", "3k4"]);
      expect(await store.isBlocking("did:plc:a", "did:plc:c")).toBe(false);
      expect(await store.verifiedAt("did:plc:a", "did:plc:c")).toBeNull();
      expect(await store.remove("did:plc:a", "3k3")).toBeNull();
      expect(await store.removePair("did:plc:a", "did:plc:c")).toEqual([]);
      await store.put("did:plc:a", "3k5", "did:plc:d");
      await store.markVerified("did:plc:a", "did:plc:d", 1);
      await store.remove("did:plc:a", "3k5");
      expect(await store.verifiedAt("did:plc:a", "did:plc:d")).toBeNull();
    }
  });
});
