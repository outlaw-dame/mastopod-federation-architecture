import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import type { ApReader, DiscoveryCache } from "./AccountConsent.js";
import { FollowLists } from "./FollowLists.js";
import { registerDiscoveryRoutes } from "./routes.js";
import type { SuggestionService } from "./SuggestionService.js";

const ADA = "https://masto.example/users/ada";
const FOLLOWING = `${ADA}/following`;
const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const person = (name: string) => `https://other.example/users/${name}`;
const actor = { id: ADA, type: "Person", following: FOLLOWING };

function setup(documents: Record<string, unknown>, statuses: Record<string, number> = {}, appView = vi.fn(async (): Promise<unknown> => ({}))) {
  const store = new Map<string, string>();
  const ttls: number[] = [];
  const cache: DiscoveryCache = {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value, _mode, ttl) => { store.set(key, value); ttls.push(ttl); return "OK"; },
  };
  const fetch = vi.fn(async ({ url }: { url: string }) =>
    url in documents
      ? { ok: true as const, body: documents[url], finalUrl: url }
      : { ok: false as const, status: statuses[url] ?? 404, reason: "remote-status" });
  return { lists: new FollowLists({ ap: { fetch } as ApReader, appView, cache }), fetch, appView, ttls };
}

describe("follow lists", () => {
  it("reads an ActivityPub list page by page, a bridged account as its DID, and keeps it for a day", async () => {
    const { lists, fetch, ttls } = setup({
      [ADA]: actor,
      [FOLLOWING]: { type: "OrderedCollection", totalItems: 3, first: `${FOLLOWING}?page=1` },
      [`${FOLLOWING}?page=1`]: { orderedItems: [person("bo"), `https://bsky.brid.gy/ap/${DID}`], next: `${FOLLOWING}?page=2` },
      [`${FOLLOWING}?page=2`]: { orderedItems: [{ id: person("cy") }, ADA, "http://plain.example/x"] },
    });
    const expected = { ok: true, follows: [person("bo"), DID, person("cy")] };
    expect(await lists.read(ADA)).toEqual(expected);
    expect(await lists.read(ADA)).toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(ttls).toEqual([24 * 60 * 60]);
  });

  it("takes a list with a count and no pages, or one that needs a permission, as hidden", async () => {
    expect(await setup({ [ADA]: actor, [FOLLOWING]: { totalItems: 90 } }).lists.read(ADA)).toEqual({ ok: false, reason: "hidden" });
    expect(await setup({ [ADA]: actor }, { [FOLLOWING]: 403 }).lists.read(ADA)).toEqual({ ok: false, reason: "hidden" });
    expect(await setup({ [ADA]: { ...actor, following: undefined } }).lists.read(ADA)).toEqual({ ok: false, reason: "hidden" });
    expect(await setup({ [ADA]: actor, [FOLLOWING]: { totalItems: 0 } }).lists.read(ADA)).toEqual({ ok: true, follows: [] });
  });

  it("doesn't keep a failure, and keeps a list that broke off for an hour only", async () => {
    const down = setup({ [ADA]: actor }, { [FOLLOWING]: 503 });
    expect(await down.lists.read(ADA)).toEqual({ ok: false, reason: "unreadable" });
    expect(down.ttls).toEqual([]);
    const cut = setup({
      [ADA]: actor, [FOLLOWING]: { first: { orderedItems: [person("bo")], next: `${FOLLOWING}?page=2` } },
    }, { [`${FOLLOWING}?page=2`]: 503 });
    expect(await cut.lists.read(ADA)).toEqual({ ok: true, follows: [person("bo")] });
    expect(cut.ttls).toEqual([60 * 60]);
  });

  it("waits its turn when we have asked a server enough, telling the caller at once, and gives up in the end", async () => {
    const documents: Record<string, unknown> = { [ADA]: actor, [FOLLOWING]: { first: { orderedItems: [person("bo")] } } };
    const store = new Map<string, string>();
    const cache: DiscoveryCache = { get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); return "OK"; } };
    let limited = true;
    const fetch = vi.fn(async ({ url }: { url: string }) => limited
      ? { ok: false as const, status: 429, reason: "rate-limited" }
      : { ok: true as const, body: documents[url], finalUrl: url });
    const waiting: (() => void)[] = [];
    const sleep = vi.fn(() => new Promise<void>((resolve) => { waiting.push(resolve); }));
    const lists = new FollowLists({ ap: { fetch }, appView: async () => ({}), cache, sleep });
    expect(await lists.read(ADA)).toEqual({ ok: false, reason: "unreadable" });
    expect(await lists.read(ADA)).toEqual({ ok: false, reason: "unreadable" });
    expect(fetch).toHaveBeenCalledTimes(1);

    limited = false;
    waiting.shift()!();
    await vi.waitFor(() => expect(store.size).toBe(1));
    expect(await lists.read(ADA)).toEqual({ ok: true, follows: [person("bo")] });

    limited = true;
    store.clear();
    fetch.mockClear();
    sleep.mockImplementation(async () => undefined);
    await lists.read(ADA);
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1 + 45));
    expect(fetch).toHaveBeenCalledTimes(46);
  });

  it("never leaves the account's own server, and stops at a loop or after eight pages", async () => {
    const away = setup({ [ADA]: actor, [FOLLOWING]: { first: "https://evil.example/page" }, "https://evil.example/page": { orderedItems: [person("x")] } });
    expect(await away.lists.read(ADA)).toEqual({ ok: true, follows: [] });
    expect(away.fetch).toHaveBeenCalledTimes(2);

    const loop = setup({ [ADA]: actor, [FOLLOWING]: { first: `${FOLLOWING}?page=1` }, [`${FOLLOWING}?page=1`]: { orderedItems: [person("bo")], next: `${FOLLOWING}?page=1` } });
    await loop.lists.read(ADA);
    expect(loop.fetch).toHaveBeenCalledTimes(3);

    const pages = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${FOLLOWING}?page=${i}`, { orderedItems: [person(`p${i}`)], next: `${FOLLOWING}?page=${i + 1}` }]));
    const long = await setup({ [ADA]: actor, [FOLLOWING]: { first: `${FOLLOWING}?page=0` }, ...pages }).lists.read(ADA);
    expect(long.ok && long.follows.length).toBe(8);
  });

  it("reads ATProto follows from the AppView, but not of an account that hides from logged-out viewers", async () => {
    const answers = (labels: unknown[]) => vi.fn(async (_method: string, params: Record<string, string | string[]>) => ({
      subject: { did: DID, labels },
      follows: [{ did: params["cursor"] ? "did:plc:two" : "did:plc:one" }, { did: "not a did" }],
      cursor: "more",
    }));
    const open = answers([]);
    expect(await setup({}, {}, open as never).lists.read(DID)).toEqual({ ok: true, follows: ["did:plc:one", "did:plc:two"] });
    expect(open).toHaveBeenCalledTimes(2);
    expect(await setup({}, {}, answers([{ val: "!no-unauthenticated" }]) as never).lists.read(DID)).toEqual({ ok: false, reason: "hidden" });
  });

  it("reads a list once when it is asked for twice at the same time", async () => {
    const { lists, fetch } = setup({ [ADA]: actor, [FOLLOWING]: { orderedItems: [person("bo")] } });
    await Promise.all([lists.read(ADA), lists.read(ADA)]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("is served for one account with the sidecar token, and consent shows accounts when asked", async () => {
    const { lists } = setup({ [ADA]: actor, [FOLLOWING]: { orderedItems: [person("bo")] } });
    const account = { protocol: "ap", actorUri: ADA };
    const consent = { checkActor: async (uri: string) => (uri === ADA ? { ok: true, account } : { ok: false, reason: "not_indexable" }) };
    const app = Fastify();
    registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions: { followLists: lists, consent } as unknown as SuggestionService });
    const post = async (path: string, payload: object, token = "secret") => {
      const response = await app.inject({ method: "POST", url: `/internal/discovery/${path}`, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: response.statusCode, body: response.json() };
    };
    expect((await post("follows", { actorUri: ADA }, "wrong")).status).toBe(401);
    expect((await post("follows", { actorUri: ADA, did: DID })).status).toBe(400);
    expect((await post("follows", { actorUri: ADA })).body).toEqual({ ok: true, follows: [person("bo")] });
    expect((await post("consent", { accounts: [{ actorUri: ADA }, { actorUri: person("no") }], show: true })).body).toEqual({
      results: [{ actorUri: ADA, ok: true, account }, { actorUri: person("no"), ok: false, reason: "not_indexable" }],
    });
    expect((await post("consent", { accounts: [{ actorUri: ADA }] })).body).toEqual({ results: [{ actorUri: ADA, ok: true }] });
    await app.close();
  });
});
