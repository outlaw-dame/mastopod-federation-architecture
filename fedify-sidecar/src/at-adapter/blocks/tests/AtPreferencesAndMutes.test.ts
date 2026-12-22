/**
 * app.bsky.actor.getPreferences / putPreferences and app.bsky.graph mutes,
 * served by this PDS for accounts hosted here (private, never repo records).
 */
import Fastify from "fastify";
import { DEFAULT_AT_LABELER_DIDS, resolveDefaultAtLabelers } from "../../../admin/moderation/default-labelers.js";
import { describe, expect, it, vi } from "vitest";
import { registerAtXrpcRoutes } from "../../xrpc/AtXrpcFastifyBridge.js";
import {
  AtActorPreferencesService,
  InMemoryAtActorPreferencesStore,
  labelerDidsOf,
} from "../AtActorPreferencesService.js";
import { AtMuteService, HttpAtPodMuteClient, type AtPodMuteClient } from "../AtMuteService.js";
import { AtPrivateStateXrpc } from "../AtPrivateStateXrpc.js";
import { registerAtBlockInternalRoutes } from "../AtBlockInternalRoutes.js";
import { AtBlockRelationService } from "../AtBlockRelationService.js";
import { InMemoryAtBlockRelationStore } from "../AtBlockRelationStore.js";

const ALICE = "did:plc:alice";
const BOB = "did:plc:bob";
const EXTERNAL = "did:plc:external";
const MALLORY = "did:plc:mallory";
const TOKEN = "internal-secret";
const LABELER = "did:plc:labeler";

const bindings: Record<string, any> = {
  [ALICE]: { canonicalAccountId: "https://pod.example/alice", atprotoDid: ALICE, atprotoHandle: "alice.example.com", atprotoSource: "local", atprotoManaged: true, status: "active" },
  [BOB]: { canonicalAccountId: "https://pod.example/bob", atprotoDid: BOB, atprotoHandle: "bob.example.com", atprotoSource: "local", atprotoManaged: true, status: "active" },
  [EXTERNAL]: { canonicalAccountId: "https://pod.example/ext", atprotoDid: EXTERNAL, atprotoSource: "external", atprotoManaged: false, status: "active" },
};
const identityRepo = {
  getByAtprotoDid: vi.fn(async (did: string) => bindings[did] ?? null),
  getByCanonicalAccountId: vi.fn(async (id: string) => Object.values(bindings).find((b: any) => b.canonicalAccountId === id) ?? null),
};
const session = (did: string, scope: "full" | "app_password_restricted" = "full") => ({
  canonicalAccountId: bindings[did]?.canonicalAccountId ?? did,
  did,
  handle: did,
  scope,
});

function preferences() {
  const notifier = { notify: vi.fn(async (_event: any) => undefined) };
  const store = new InMemoryAtActorPreferencesStore();
  const service = new AtActorPreferencesService({
    store,
    identityRepo,
    notifier,
    now: () => new Date("2026-12-04T12:00:00.000Z"),
  });
  return { service, store, notifier };
}

const MODLIST = "at://did:plc:listowner/app.bsky.graph.list/3kmod";
const CURATELIST = "at://did:plc:listowner/app.bsky.graph.list/3kcur";
const UNCACHED = "at://did:plc:otherowner/app.bsky.graph.list/3kold";
const GONE = "at://did:plc:otherowner/app.bsky.graph.list/3kgone";

function membership(uri: string, overrides: Record<string, unknown> = {}) {
  return {
    uri,
    ownerDid: "did:plc:listowner",
    exists: true,
    purpose: "app.bsky.graph.defs#modlist",
    name: "Spam",
    cid: "bafymod",
    isModlist: true,
    items: new Map(),
    memberCounts: new Map([["did:plc:spam1", 1], ["did:plc:spam2", 1]]),
    complete: true,
    fetchedAt: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

class FakePod implements AtPodMuteClient {
  readonly mutes = new Map<string, string[]>();
  readonly lists = new Map<string, string[]>();
  listLists = vi.fn(async (id: string) => [...(this.lists.get(id) ?? [])]);
  addList = vi.fn(async (id: string, uri: string) => {
    const lists = this.lists.get(id) ?? [];
    if (lists.includes(uri)) return { created: false };
    this.lists.set(id, [...lists, uri]);
    return { created: true };
  });
  removeList = vi.fn(async (id: string, uri: string) => {
    const lists = this.lists.get(id) ?? [];
    this.lists.set(id, lists.filter((entry) => entry !== uri));
    return { deleted: lists.includes(uri) ? 1 : 0 };
  });
  list = vi.fn(async (id: string) => [...(this.mutes.get(id) ?? [])]);
  add = vi.fn(async (id: string, did: string) => {
    const list = this.mutes.get(id) ?? [];
    if (list.includes(did)) return { created: false };
    this.mutes.set(id, [...list, did]);
    return { created: true };
  });
  remove = vi.fn(async (id: string, did: string) => {
    const list = this.mutes.get(id) ?? [];
    this.mutes.set(id, list.filter((entry) => entry !== did));
    return { deleted: list.includes(did) ? 1 : 0 };
  });
}

function mutes() {
  const pod = new FakePod();
  const service = new AtMuteService({
    pod,
    identityRepo,
    resolveActor: async (actor) => {
      if (actor.startsWith("did:")) return actor;
      if (actor === "mallory.example.com") return MALLORY;
      throw Object.assign(new Error(`Handle ${actor} does not resolve`), { status: 404 });
    },
    handleOf: async (did) => (did === MALLORY ? "mallory.example.com" : did === "did:plc:listowner" ? "lists.example.com" : null),
    resolveList: async (list) => {
      if (list === "https://bsky.app/profile/lists.example.com/lists/3kmod") return MODLIST;
      if (list.startsWith("at://did:")) return list;
      throw Object.assign(new Error(`Not a list: ${list}`), { status: 400 });
    },
    lists: {
      resolve: vi.fn(async (uri: string) =>
        uri === MODLIST
          ? (membership(MODLIST) as any)
          : uri === CURATELIST
            ? (membership(CURATELIST, { purpose: "app.bsky.graph.defs#curatelist", isModlist: false, memberCounts: new Map() }) as any)
            : uri === GONE
              ? (membership(GONE, { exists: false }) as any)
              : null),
      cached: (uri: string) => (uri === MODLIST ? (membership(MODLIST) as any) : null),
    },
    listRecords: {
      getRecord: vi.fn(async (did: string, _collection: string, rkey: string) =>
        did === "did:plc:otherowner" && rkey === "3kold"
          ? {
              uri: UNCACHED,
              rkey,
              cid: "bafyold",
              value: { $type: "app.bsky.graph.list", purpose: "app.bsky.graph.defs#modlist", name: "Old list", createdAt: "2026-01-02T03:04:05.000Z" },
            }
          : null),
    },
  });
  return { pod, service };
}

describe("app.bsky.actor preferences kept by this PDS", () => {
  it("put then get round-trips the caller's preferences and tells ActivityPods", async () => {
    const { service, notifier } = preferences();
    const prefs = [
      { $type: "app.bsky.actor.defs#adultContentPref", enabled: false },
      { $type: "app.bsky.actor.defs#labelersPref", labelers: [{ did: LABELER }] },
      { $type: "app.bsky.actor.defs#mutedWordsPref", items: [{ value: "spoiler", targets: ["content"] }] },
    ];
    await service.putPreferences(session(ALICE), prefs);
    expect(await service.getPreferences(session(ALICE))).toEqual({ preferences: prefs });
    expect(notifier.notify).toHaveBeenCalledWith({
      event: "preferences.updated",
      did: ALICE,
      canonicalAccountId: "https://pod.example/alice",
      occurredAt: "2026-12-04T12:00:00.000Z",
    });
    expect(labelerDidsOf(prefs)).toEqual([LABELER]);
  });

  it("validates the shape and size", async () => {
    const { service } = preferences();
    await expect(service.putPreferences(session(ALICE), "nope")).rejects.toMatchObject({ status: 400 });
    await expect(service.putPreferences(session(ALICE), [{ enabled: true }])).rejects.toMatchObject({ message: "Preference is missing a $type" });
    await expect(service.putPreferences(session(ALICE), [{ $type: "com.example.pref#x" }])).rejects.toMatchObject({
      message: "Some preferences are not in the app.bsky namespace",
    });
    await expect(service.putPreferences(session(ALICE), [["array"]])).rejects.toMatchObject({ status: 400 });
    await expect(service.putPreferences(session(ALICE), Array.from({ length: 201 }, () => ({ $type: "app.bsky.actor.defs#x" }))))
      .rejects.toMatchObject({ status: 400 });
    await expect(service.putPreferences(session(ALICE), [{ $type: "app.bsky.actor.defs#x", blob: "x".repeat(200_000) }]))
      .rejects.toMatchObject({ status: 400 });
  });

  it("is private: each session reads and writes only its own account; accounts hosted elsewhere are refused", async () => {
    const { service } = preferences();
    await service.putPreferences(session(ALICE), [{ $type: "app.bsky.actor.defs#adultContentPref", enabled: true }]);
    expect(await service.getPreferences(session(BOB))).toEqual({ preferences: [] });
    // A session whose canonical id points elsewhere still reads only its own DID's preferences.
    expect(await service.getPreferences({ ...session(BOB), canonicalAccountId: "https://pod.example/alice" })).toEqual({ preferences: [] });
    await expect(service.getPreferences(session(EXTERNAL))).rejects.toMatchObject({ status: 400, code: "InvalidRequest", message: "Linked accounts are no longer supported; migrate the account into this server" });
    await expect(service.getPreferences(session(MALLORY))).rejects.toMatchObject({ status: 404 });
  });

  it("an app-password session neither sees nor changes personal details", async () => {
    const { service } = preferences();
    const personal = { $type: "app.bsky.actor.defs#personalDetailsPref", birthDate: "1990-01-01T00:00:00.000Z" };
    await service.putPreferences(session(ALICE), [personal, { $type: "app.bsky.actor.defs#adultContentPref", enabled: false }]);
    expect(await service.getPreferences(session(ALICE, "app_password_restricted"))).toEqual({
      preferences: [{ $type: "app.bsky.actor.defs#adultContentPref", enabled: false }],
    });
    await expect(service.putPreferences(session(ALICE, "app_password_restricted"), [personal])).rejects.toMatchObject({
      message: "Do not have authorization to set preferences.",
    });
    await service.putPreferences(session(ALICE, "app_password_restricted"), [{ $type: "app.bsky.actor.defs#adultContentPref", enabled: false }]);
    expect((await service.getPreferences(session(ALICE))).preferences).toEqual([
      personal,
      { $type: "app.bsky.actor.defs#adultContentPref", enabled: false },
    ]);
  });

  it("Settings sets labelers (other preferences kept), without being announced back", async () => {
    const { service, notifier } = preferences();
    await service.putPreferences(session(ALICE), [{ $type: "app.bsky.actor.defs#adultContentPref", enabled: false }]);
    notifier.notify.mockClear();
    expect(await service.setLabelers("https://pod.example/alice", [LABELER])).toEqual({ did: ALICE, labelers: [LABELER], changed: true });
    expect(await service.setLabelers("https://pod.example/alice", [LABELER])).toMatchObject({ changed: false });
    expect(await service.getForAccount("https://pod.example/alice")).toEqual({
      did: ALICE,
      labelers: [LABELER],
      preferences: [
        { $type: "app.bsky.actor.defs#adultContentPref", enabled: false },
        { $type: "app.bsky.actor.defs#labelersPref", labelers: [{ did: LABELER }] },
      ],
    });
    await expect(service.setLabelers("https://pod.example/alice", ["not a did"])).rejects.toMatchObject({ status: 400 });
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it("internal routes need the internal token", async () => {
    const { service } = preferences();
    const server = Fastify();
    registerAtBlockInternalRoutes(server, {
      bearerToken: TOKEN,
      writeService: {} as any,
      relations: {} as any,
      identityRepo: identityRepo as any,
      preferences: service,
    });
    const url = `/api/internal/atproto/preferences?canonicalAccountId=${encodeURIComponent("https://pod.example/alice")}`;
    expect((await server.inject({ method: "GET", url })).statusCode).toBe(401);
    const ok = await server.inject({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.json()).toEqual({ did: ALICE, preferences: [], labelers: [] });
    const set = await server.inject({
      method: "POST",
      url: "/api/internal/atproto/preferences/labelers",
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { canonicalAccountId: "https://pod.example/alice", labelers: [LABELER] },
    });
    expect(set.json()).toEqual({ did: ALICE, labelers: [LABELER], changed: true });
  });
});

describe("app.bsky.graph mutes backed by Settings at ActivityPods", () => {
  it("mute, list and unmute; never a repo record, never a block", async () => {
    const { pod, service } = mutes();
    const relations = new AtBlockRelationService({ store: new InMemoryAtBlockRelationStore(), identityRepo });
    await service.muteActor(session(ALICE), "mallory.example.com");
    await service.muteActor(session(ALICE), MALLORY); // idempotent at the Pod
    expect(pod.add).toHaveBeenCalledWith("https://pod.example/alice", MALLORY);
    expect(await service.getMutes(session(ALICE), {})).toEqual({
      mutes: [{ did: MALLORY, handle: "mallory.example.com", viewer: { muted: true } }],
    });
    // One-directional and private: Mallory sees nothing, and a mute is not a block either way.
    expect(await service.getMutes(session(BOB), {})).toEqual({ mutes: [] });
    expect(await relations.relationship(ALICE, MALLORY)).toEqual({ blocking: false, blockedBy: false });

    await service.unmuteActor(session(ALICE), MALLORY);
    expect(await service.getMutes(session(ALICE), {})).toEqual({ mutes: [] });
  });

  it("pages with a cursor, refuses self-mutes, unknown handles and accounts hosted elsewhere", async () => {
    const { pod, service } = mutes();
    pod.mutes.set("https://pod.example/alice", ["did:plc:a1", "did:plc:a2", "did:plc:a3", BOB]);
    const first = await service.getMutes(session(ALICE), { limit: "2" });
    expect(first.mutes.map((m) => m.did)).toEqual(["did:plc:a1", "did:plc:a2"]);
    expect(first.cursor).toBe("2");
    const second = await service.getMutes(session(ALICE), { limit: "2", cursor: first.cursor });
    expect(second).toEqual({
      mutes: [
        { did: "did:plc:a3", handle: "handle.invalid", viewer: { muted: true } },
        { did: BOB, handle: "bob.example.com", viewer: { muted: true } },
      ],
    });
    await expect(service.getMutes(session(ALICE), { cursor: "abc" })).rejects.toMatchObject({ status: 400 });
    await expect(service.muteActor(session(ALICE), ALICE)).rejects.toMatchObject({ message: "Cannot mute oneself" });
    await expect(service.muteActor(session(ALICE), "nobody.example.com")).rejects.toMatchObject({ status: 400 });
    await expect(service.muteActor(session(EXTERNAL), MALLORY)).rejects.toMatchObject({ code: "InvalidRequest", message: "Linked accounts are no longer supported; migrate the account into this server" });
  });

  it("the Pod client posts to the internal mutes routes with the internal token", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: any) => new Response(JSON.stringify({ dids: [MALLORY, "bad"] }), { status: 200 }));
    const client = new HttpAtPodMuteClient({ activityPodsBaseUrl: "https://pod.example", bearerToken: TOKEN, fetchImpl: fetchImpl as any });
    expect(await client.list("https://pod.example/alice")).toEqual([MALLORY]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://pod.example/api/internal/atproto-moderation/mutes");
    expect(init.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body)).toEqual({ canonicalAccountId: "https://pod.example/alice" });
    expect(() => new HttpAtPodMuteClient({ activityPodsBaseUrl: "http://pod.example.com", bearerToken: TOKEN })).toThrow();
  });
});

describe("app.bsky.graph mute lists backed by Settings at ActivityPods", () => {
  it("mutes a moderation list (from an at:// URI or a bsky.app link), lists it and unmutes it", async () => {
    const { pod, service } = mutes();
    await service.muteActorList(session(ALICE), "https://bsky.app/profile/lists.example.com/lists/3kmod");
    await service.muteActorList(session(ALICE), MODLIST); // idempotent at the Pod
    expect(pod.addList).toHaveBeenCalledWith("https://pod.example/alice", MODLIST);
    expect(pod.lists.get("https://pod.example/alice")).toEqual([MODLIST]);
    // A list mute is no account mute.
    expect(await service.getMutes(session(ALICE), {})).toEqual({ mutes: [] });
    expect(await service.getListMutes(session(ALICE), {})).toEqual({
      lists: [
        {
          uri: MODLIST,
          cid: "bafymod",
          creator: { did: "did:plc:listowner", handle: "lists.example.com" },
          name: "Spam",
          purpose: "app.bsky.graph.defs#modlist",
          listItemCount: 2,
          indexedAt: "2026-12-21T10:00:00.000Z",
          viewer: { muted: true },
        },
      ],
    });
    expect(await service.getListMutes(session(BOB), {})).toEqual({ lists: [] });
    await service.unmuteActorList(session(ALICE), MODLIST);
    expect(await service.getListMutes(session(ALICE), {})).toEqual({ lists: [] });
  });

  it("accepts only moderation lists that exist and can be read", async () => {
    const { pod, service } = mutes();
    await expect(service.muteActorList(session(ALICE), CURATELIST)).rejects.toMatchObject({ status: 400, message: "Only moderation lists can be muted" });
    await expect(service.muteActorList(session(ALICE), GONE)).rejects.toMatchObject({ status: 400 });
    await expect(service.muteActorList(session(ALICE), UNCACHED)).rejects.toMatchObject({ status: 502 });
    await expect(service.muteActorList(session(ALICE), "nope")).rejects.toMatchObject({ status: 400 });
    await expect(service.muteActorList(session(ALICE), undefined)).rejects.toMatchObject({ status: 400 });
    await expect(service.muteActorList(session(EXTERNAL), MODLIST)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(pod.addList).not.toHaveBeenCalled();
  });

  it("pages list views, reading a list record that is not cached and leaving out one that is gone", async () => {
    const { pod, service } = mutes();
    pod.lists.set("https://pod.example/alice", [MODLIST, GONE, UNCACHED]);
    const first = await service.getListMutes(session(ALICE), { limit: "2" });
    expect(first.lists.map((list) => list.uri)).toEqual([MODLIST]);
    expect(first.cursor).toBe("2");
    expect(await service.getListMutes(session(ALICE), { limit: "2", cursor: first.cursor })).toEqual({
      lists: [
        {
          uri: UNCACHED,
          cid: "bafyold",
          creator: { did: "did:plc:otherowner", handle: "handle.invalid" },
          name: "Old list",
          purpose: "app.bsky.graph.defs#modlist",
          indexedAt: "2026-01-02T03:04:05.000Z",
          viewer: { muted: true },
        },
      ],
    });
  });

  it("answers 501 when the server has no list reader", async () => {
    const pod = new FakePod();
    const service = new AtMuteService({ pod, identityRepo, resolveActor: async (actor) => actor });
    await expect(service.muteActorList(session(ALICE), MODLIST)).rejects.toMatchObject({ status: 501 });
    await expect(service.unmuteActorList(session(ALICE), MODLIST)).rejects.toMatchObject({ status: 501 });
  });

  it("the Pod client reads lists from the mutes answer, and posts list changes to their own routes", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    let status = 200;
    const fetchImpl = vi.fn(async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith("/mutes")) return new Response(JSON.stringify({ dids: [MALLORY], lists: [MODLIST, MODLIST, "at://handle.example/app.bsky.graph.list/3k", 7] }), { status: 200 });
      return new Response(JSON.stringify(url.endsWith("/add") ? { created: true } : { deleted: 1 }), { status });
    });
    const client = new HttpAtPodMuteClient({ activityPodsBaseUrl: "https://pod.example", bearerToken: TOKEN, fetchImpl: fetchImpl as any });
    expect(await client.listLists("https://pod.example/alice")).toEqual([MODLIST]);
    expect(await client.addList("https://pod.example/alice", MODLIST)).toEqual({ created: true });
    expect(await client.removeList("https://pod.example/alice", MODLIST)).toEqual({ deleted: 1 });
    expect(calls.map((call) => call.url)).toEqual([
      "https://pod.example/api/internal/atproto-moderation/mutes",
      "https://pod.example/api/internal/atproto-moderation/mutes/lists/add",
      "https://pod.example/api/internal/atproto-moderation/mutes/lists/remove",
    ]);
    expect(calls[1]!.body).toEqual({ canonicalAccountId: "https://pod.example/alice", list: MODLIST });

    // A Pod without the list routes: not available here (501), not an upstream failure.
    status = 404;
    await expect(client.addList("https://pod.example/alice", MODLIST)).rejects.toMatchObject({ status: 501, code: "MethodNotImplemented" });
    status = 500;
    await expect(client.removeList("https://pod.example/alice", MODLIST)).rejects.toMatchObject({ status: 502 });
  });
});

describe("XRPC routes", () => {
  function server() {
    const app = Fastify();
    const prefs = preferences();
    const mute = mutes();
    const tokens: Record<string, any> = { "alice-token": session(ALICE), "bob-token": session(BOB) };
    registerAtXrpcRoutes(app, {
      xrpcServer: {} as any,
      sessionService: { verifyAccessToken: vi.fn(async (token: string) => tokens[token] ?? null) } as any,
      privateState: new AtPrivateStateXrpc({ preferences: prefs.service, mutes: mute.service }),
    });
    return { app, prefs, mute };
  }

  it("need the account's own session", async () => {
    const { app } = server();
    const anonymous = await app.inject({ method: "GET", url: "/xrpc/app.bsky.actor.getPreferences" });
    expect(anonymous.statusCode).toBe(401);
    const bad = await app.inject({ method: "GET", url: "/xrpc/app.bsky.actor.getPreferences", headers: { authorization: "Bearer nope" } });
    expect(bad.statusCode).toBe(401);
  });

  it("getPreferences / putPreferences / muteActor / getMutes / unmuteActor", async () => {
    const { app } = server();
    const alice = { authorization: "Bearer alice-token" };
    const prefs = [{ $type: "app.bsky.actor.defs#labelersPref", labelers: [{ did: LABELER }] }];
    const put = await app.inject({ method: "POST", url: "/xrpc/app.bsky.actor.putPreferences", headers: alice, payload: { preferences: prefs } });
    expect(put.statusCode).toBe(200);
    const got = await app.inject({ method: "GET", url: "/xrpc/app.bsky.actor.getPreferences", headers: alice });
    expect(got.json()).toEqual({ preferences: prefs });
    expect(got.headers["cache-control"]).toBe("no-store");
    const bobs = await app.inject({ method: "GET", url: "/xrpc/app.bsky.actor.getPreferences", headers: { authorization: "Bearer bob-token" } });
    expect(bobs.json()).toEqual({ preferences: [] });
    const invalid = await app.inject({ method: "POST", url: "/xrpc/app.bsky.actor.putPreferences", headers: alice, payload: { preferences: [{}] } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toBe("InvalidRequest");

    expect((await app.inject({ method: "POST", url: "/xrpc/app.bsky.graph.muteActor", headers: alice, payload: { actor: MALLORY } })).statusCode).toBe(200);
    const muted = await app.inject({ method: "GET", url: "/xrpc/app.bsky.graph.getMutes?limit=10", headers: alice });
    expect(muted.json().mutes).toEqual([{ did: MALLORY, handle: "mallory.example.com", viewer: { muted: true } }]);
    expect((await app.inject({ method: "POST", url: "/xrpc/app.bsky.graph.unmuteActor", headers: alice, payload: { actor: MALLORY } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/xrpc/app.bsky.graph.getMutes", headers: alice })).json()).toEqual({ mutes: [] });
  });

  it("muteActorList / getListMutes / unmuteActorList", async () => {
    const { app } = server();
    const alice = { authorization: "Bearer alice-token" };
    expect((await app.inject({ method: "POST", url: "/xrpc/app.bsky.graph.muteActorList", payload: { list: MODLIST } })).statusCode).toBe(401);
    const muted = await app.inject({ method: "POST", url: "/xrpc/app.bsky.graph.muteActorList", headers: alice, payload: { list: MODLIST } });
    expect(muted.statusCode).toBe(200);
    const listed = await app.inject({ method: "GET", url: "/xrpc/app.bsky.graph.getListMutes?limit=10", headers: alice });
    expect(listed.headers["cache-control"]).toBe("no-store");
    expect(listed.json().lists.map((list: any) => list.uri)).toEqual([MODLIST]);
    const curated = await app.inject({ method: "POST", url: "/xrpc/app.bsky.graph.muteActorList", headers: alice, payload: { list: CURATELIST } });
    expect(curated.statusCode).toBe(400);
    expect(curated.json().error).toBe("InvalidRequest");
    expect((await app.inject({ method: "POST", url: "/xrpc/app.bsky.graph.unmuteActorList", headers: alice, payload: { list: MODLIST } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/xrpc/app.bsky.graph.getListMutes", headers: alice })).json()).toEqual({ lists: [] });
  });
});

describe("provider default native labelers", () => {
  it("defaults only uninitialized accounts and preserves explicit empty or custom choices", async () => {
    const store = new InMemoryAtActorPreferencesStore();
    const service = new AtActorPreferencesService({ store, identityRepo, defaultLabelers: resolveDefaultAtLabelers(undefined) });
    expect((await service.getForAccount("https://pod.example/alice")).labelers).toEqual([...DEFAULT_AT_LABELER_DIDS]);
    expect(labelerDidsOf((await service.getPreferences(session(ALICE))).preferences)).toEqual([...DEFAULT_AT_LABELER_DIDS]);
    expect(await store.get(ALICE)).toBeNull();
    await service.setLabelers("https://pod.example/alice", []);
    expect((await service.getForAccount("https://pod.example/alice")).labelers).toEqual([]);
    expect((await service.getForAccount("https://pod.example/bob")).labelers).toEqual([...DEFAULT_AT_LABELER_DIDS]);
    await service.putPreferences(session(BOB), [{ $type: "app.bsky.actor.defs#labelersPref", labelers: [{ did: LABELER }] }]);
    expect((await service.getForAccount("https://pod.example/bob")).labelers).toEqual([LABELER]);
  });
  it("retains legacy opt-outs and validates configured defaults", async () => {
    const store = new InMemoryAtActorPreferencesStore();
    await store.put(ALICE, []);
    const service = new AtActorPreferencesService({ store, identityRepo, defaultLabelers: DEFAULT_AT_LABELER_DIDS });
    expect((await service.getPreferences(session(ALICE))).preferences).toEqual([]);
    expect(resolveDefaultAtLabelers("none")).toEqual([]);
    expect(() => resolveDefaultAtLabelers("")).toThrow();
    expect(() => resolveDefaultAtLabelers(DEFAULT_AT_LABELER_DIDS.join(",") + "," + DEFAULT_AT_LABELER_DIDS[0])).toThrow();
  });
});
