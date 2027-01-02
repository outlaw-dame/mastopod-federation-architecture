import { describe, expect, it, vi } from "vitest";
import type { DiscoveryCache } from "./AccountConsent.js";
import { BLUESKY_POPULAR_HANDLES, BlueskyPopular } from "./BlueskyPopular.js";
import { SuggestionService } from "./SuggestionService.js";

const DAY = 24 * 60 * 60 * 1000;
const did = (name: string) => `did:plc:${name}`;
function memoryCache(): DiscoveryCache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return { store, get: async (key: string) => store.get(key) ?? null, set: async (key: string, value: string) => { store.set(key, value); return "OK"; } } as any;
}
/** Bluesky's getProfiles: only accounts that exist are in the answer. */
const bluesky = (followers: Record<string, number>) => vi.fn(async (_method: string, params: any): Promise<unknown> => ({
  profiles: params.actors.filter((handle: string) => handle in followers).map((handle: string) => ({ did: did(handle), handle, followersCount: followers[handle] })),
}));

describe("well-known Bluesky accounts", () => {
  it("lists each account once, as a handle", () => {
    expect(new Set(BLUESKY_POPULAR_HANDLES).size).toBe(BLUESKY_POPULAR_HANDLES.length);
    for (const handle of BLUESKY_POPULAR_HANDLES) expect(handle).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/u);
  });

  it("goes by Bluesky's own follower counts, leaves out accounts that are gone or small, and asks once a day", async () => {
    const appView = bluesky({ big: 500_000, bigger: 900_000, small: 9_999 });
    const popular = new BlueskyPopular({ cache: memoryCache(), appView, handles: ["big", "small", "gone", "bigger"] });
    expect(await popular.leads(5)).toEqual([did("bigger"), did("big")]);
    await popular.leads(5);
    expect(appView).toHaveBeenCalledTimes(1);
  });

  it("asks for at most 25 at a time and gives everyone a turn", async () => {
    const handles = Array.from({ length: 30 }, (_, index) => `a${index}`);
    const appView = bluesky(Object.fromEntries(handles.map((handle, index) => [handle, 1_000_000 - index])));
    let now = 0;
    const popular = new BlueskyPopular({ cache: memoryCache(), appView, handles, now: () => now });
    const shown = new Set<string>();
    for (let day = 0; day < 6; day++) {
      now = day * DAY;
      (await popular.leads(5)).forEach((id) => shown.add(id));
    }
    expect(appView.mock.calls.map((call) => call[1].actors.length)).toEqual([25, 5]);
    expect(shown.size).toBe(30);
  });

  it("does not keep a list that one page is missing from", async () => {
    const handles = Array.from({ length: 30 }, (_, index) => `a${index}`);
    const answer = bluesky(Object.fromEntries(handles.map((handle) => [handle, 50_000])));
    const appView = vi.fn(async (method: string, params: any) => {
      if (params.actors.length === 25) throw new Error("HTTP 503");
      return answer(method, params);
    });
    const cache = memoryCache();
    expect(await new BlueskyPopular({ cache, appView, handles }).leads(10)).toHaveLength(5);
    expect(cache.store.size).toBe(0);
  });

  it("are suggested beside Bluesky's own suggestions, after the consent check, even when that source fails", async () => {
    const checkDid = vi.fn(async (id: string) => (id === did("private")
      ? { ok: false as const, reason: "not_public" }
      : { ok: true as const, account: { protocol: "at" as const, actorUri: null, did: id, handle: id, displayName: null, avatarUrl: null, summary: null, featuredTags: [] } }));
    const build = (network: () => Promise<string[]>) => new SuggestionService({
      content: { search: vi.fn() }, consent: { checkDid } as any, cache: memoryCache(),
      blueskyPopular: { leads: async () => [did("known"), did("private")] }, network: { leads: network },
    });
    const dids = async (service: SuggestionService) => (await service.suggest([], 10, { popularOnly: true })).map((s) => [s.did, s.reason]);
    expect(await dids(build(async () => [did("suggested"), did("known")]))).toEqual([[did("known"), "popular"], [did("suggested"), "popular"]]);
    expect(await dids(build(async () => { throw new Error("down"); }))).toEqual([[did("known"), "popular"]]);
  });

  it("fill the list from both networks when there is no interest to go on, though Bluesky suggests nobody", async () => {
    const account = (id: string) => ({ ok: true as const, account: {
      protocol: id.startsWith("did:") ? "at" as const : "ap" as const, actorUri: id.startsWith("did:") ? null : id, did: id.startsWith("did:") ? id : null,
      handle: id, displayName: null, avatarUrl: null, summary: null, featuredTags: [],
    } });
    const names = Array.from({ length: 50 }, (_, index) => `p${index}`);
    const service = new SuggestionService({
      content: { search: vi.fn(async () => ({ body: {} })) }, cache: memoryCache(),
      consent: { checkDid: async (id: string) => account(id), checkActor: async (id: string) => account(id) } as any,
      popular: { leads: async () => names.map((name, rank) => ({ rank, acct: `${name}@a.example`, followersCount: 1 })), actorFor: async (lead: any) => `https://a.example/${lead.acct}` } as any,
      blueskyPopular: { leads: async (count) => names.slice(0, count).map(did) }, network: { leads: async () => [] },
    });
    const networks = (list: { protocol: string }[]) => [list.filter((s) => s.protocol === "ap").length, list.filter((s) => s.protocol === "at").length];
    expect(networks(await service.suggest([], 30, { popularOnly: true }))).toEqual([15, 15]);
    expect(networks(await service.suggest(["cats"], 30))).toEqual([10, 10]);
  });
});
