import { describe, expect, it, vi } from "vitest";
import { LoopsCreators, membersOf } from "./LoopsCreators.js";

const ORIGIN = "https://loops.video";
const kitUri = (id: number) => `${ORIGIN}/ap/kit/${id}`;
const user = (id: number) => `${ORIGIN}/ap/users/${id}`;
const kit = (id: number, members: string[]) => ({
  id: kitUri(id), type: "FeaturedCollection", orderedItems: members.map((featuredObject) => ({ type: "FeaturedItem", featuredObject })),
});
const actor = (id: number, overrides: object = {}) => ({ id: user(id), type: "Person", inbox: `${user(id)}/inbox`, manuallyApprovesFollowers: false, ...overrides });
const DAY = 24 * 60 * 60 * 1000;

function setup(options: { kits: ReturnType<typeof kit>[]; actors: Record<string, unknown>; max?: number; noList?: boolean }) {
  const kept = new Map<string, string>();
  const clock = { now: 1_000 * DAY };
  const blocked = new Set<string>();
  const documents: Record<string, unknown> = { ...options.actors, ...Object.fromEntries(options.kits.map((one) => [one.id, one])) };
  const fetch = vi.fn(async ({ url }: { url: string }) => {
    const body = documents[url];
    if (body === "down") return { ok: false, status: 503, reason: "http-503" };
    return body ? { ok: true, status: 200, body, finalUrl: url } : { ok: false, status: 404, reason: "http-404" };
  });
  const cache = {
    get: vi.fn(async (key: string) => kept.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => { kept.set(key, value); return "OK"; }),
  };
  const creators = new LoopsCreators({
    kits: options.noList ? null : { list: async () => options.kits.map(({ id }) => ({ uri: id })) as never },
    ap: { fetch } as never,
    cache: cache as never,
    screen: { isDomainBlocked: async () => false, isSubjectRefused: async ({ actorUri }: { actorUri: string }) => blocked.has(actorUri) } as never,
    now: () => clock.now,
    ...(options.max === undefined ? {} : { max: options.max }),
  });
  return { creators, kept, documents, clock, blocked, fetch, cache, uris: async () => (await creators.list()).map(({ uri }) => uri) };
}

const people = (...ids: number[]) => Object.fromEntries(ids.map((id) => [user(id), actor(id)]));

describe("Loops creators to follow", () => {
  it("reads only a kit's own members", () => {
    expect(membersOf(kit(1, [user(1), "https://other.example/users/2", "not a url"]), kitUri(1))).toEqual([user(1)]);
    expect(membersOf(kit(1, [user(1)]), kitUri(2))).toEqual([]);
  });

  it("keeps who it has, and looks for nobody new, when Loops' list isn't to be read", async () => {
    const { uris, kept, fetch, clock } = setup({ kits: [kit(1, [user(1), user(2)])], actors: people(1, 2), noList: true });
    expect(await uris()).toEqual([]);
    kept.set("discovery:loops-creators:v1", JSON.stringify({ at: 0, accounts: [{ uri: user(1), inbox: `${user(1)}/inbox` }] }));
    clock.now += DAY;
    expect(await uris()).toEqual([user(1)]);
    expect(fetch.mock.calls.map(([{ url }]) => url)).toEqual([user(1)]);
  });

  it("takes those in most kits first, up to the limit", async () => {
    const { creators } = setup({ kits: [kit(1, [user(1), user(2)]), kit(2, [user(2), user(3)])], actors: people(1, 2, 3), max: 2 });
    expect(await creators.list()).toEqual([2, 1].map((id) => ({ uri: user(id), inbox: `${user(id)}/inbox` })));
  });

  it("leaves out who approves followers, opted out, moved, is blocked or answers from elsewhere", async () => {
    const { uris, blocked } = setup({
      kits: [kit(1, [1, 2, 3, 4, 5, 6].map(user))],
      actors: {
        [user(1)]: actor(1, { manuallyApprovesFollowers: true }),
        [user(2)]: actor(2, { summary: "<p>dancer #NoBots</p>" }),
        [user(3)]: actor(3, { movedTo: "https://other.example/users/3" }),
        [user(4)]: actor(4, { inbox: "https://other.example/inbox" }),
        ...people(5, 6),
      },
    });
    blocked.add(user(5));
    expect(await uris()).toEqual([user(6)]);
  });

  it("keeps the same people from day to day and fills only free places", async () => {
    const { uris, documents, clock, blocked, fetch } = setup({ kits: [kit(1, [user(1), user(2)])], actors: people(1, 2, 3, 4), max: 2 });
    expect(await uris()).toEqual([user(1), user(2)]);
    const reads = fetch.mock.calls.length;
    await uris();
    expect(fetch.mock.calls.length).toBe(reads);

    documents[kitUri(1)] = kit(1, [user(3), user(4)]);
    clock.now += DAY;
    expect(await uris()).toEqual([user(1), user(2)]);

    documents[user(1)] = "down";
    documents[user(2)] = actor(2, { summary: "#NoBots" });
    clock.now += DAY;
    expect(await uris()).toEqual([user(1), user(3)]);

    blocked.add(user(3));
    expect(await uris()).toEqual([user(1)]);
  });

  it("gives the place of one that moderation refuses to someone else", async () => {
    const { uris, clock, blocked } = setup({ kits: [kit(1, [user(1), user(2)])], actors: people(1, 2), max: 1 });
    expect(await uris()).toEqual([user(1)]);
    blocked.add(user(1));
    clock.now += DAY;
    expect(await uris()).toEqual([user(2)]);
  });

  it("gets past any number of accounts that aren't to be followed, and looks at them again a month later", async () => {
    const closed = Array.from({ length: 25 }, (_, index) => index + 1);
    const { uris, clock, documents } = setup({
      kits: [kit(1, [...closed, 26].map(user))],
      actors: { ...Object.fromEntries(closed.map((id) => [user(id), actor(id, { manuallyApprovesFollowers: true })])), ...people(26) },
      max: 2,
    });
    expect(await uris()).toEqual([]);
    clock.now += DAY;
    expect(await uris()).toEqual([user(26)]);
    documents[user(1)] = actor(1);
    clock.now += DAY;
    expect(await uris()).toEqual([user(26)]);
    clock.now += 30 * DAY;
    expect(await uris()).toEqual([user(26), user(1)]);
  });

  it("fails rather than answer an empty list when the kept one can't be read", async () => {
    const { creators, cache } = setup({ kits: [], actors: {} });
    cache.get.mockRejectedValueOnce(new Error("Valkey is down"));
    await expect(creators.list()).rejects.toThrow("Valkey is down");
  });
});
