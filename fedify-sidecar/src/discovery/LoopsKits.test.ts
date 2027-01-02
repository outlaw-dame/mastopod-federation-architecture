import { describe, expect, it, vi } from "vitest";
import { kitOf, LoopsKits } from "./LoopsKits.js";

const ORIGIN = "https://loops.video";
/** An entry as Loops' StarterKitResource gives it. */
const row = (id: string, maker: string, overrides: object = {}) => ({
  id, title: `Kit ${id}`, description: "Good  videos", url: `${ORIGIN}/starter-kits/x/kit`, is_local: true, is_discoverable: true, is_sensitive: false,
  creator: { id: maker, name: "Maker", username: `maker${maker}`, avatar: "https://cdn.example/a.jpg" }, uses: 12, total_accounts: 9, approved_accounts: 8,
  icon_url: "https://cdn.example/i.webp", header_url: null, status: 10, hashtags: ["Art", "#music"], ...overrides,
});

function setup(options: { pages?: unknown[]; bios?: Record<string, string>; blocked?: string[]; down?: string[] } = {}) {
  const pages = options.pages ?? [{ data: [row("1", "5"), row("2", "6")], meta: { next_cursor: null } }];
  const kept = new Map<string, string>();
  const getJson = vi.fn(async (_url: string) => {
    const page = pages[getJson.mock.calls.length - 1];
    if (page instanceof Error) throw page;
    return page;
  });
  const fetch = vi.fn(async ({ url }: { url: string }) => options.down?.includes(url)
    ? { ok: false as const, status: 503, reason: "down" }
    : { ok: true as const, finalUrl: url, body: { id: url, type: "Person", summary: options.bios?.[url] ?? "" } });
  const blocked = new Set(options.blocked ?? []);
  const kits = new LoopsKits({
    getJson, ap: { fetch },
    cache: { get: async (key) => kept.get(key) ?? null, set: async (key, value) => kept.set(key, value) },
    screen: { isDomainBlocked: async (host) => blocked.has(host) },
  });
  return { kits, getJson, fetch, kept, blocked };
}

describe("Loops' popular kits", () => {
  it("lists them in Loops' order with an address Paper can open", async () => {
    const { kits, getJson } = setup();
    const list = await kits.list(12);
    expect(list.map((kit) => kit.uri)).toEqual([`${ORIGIN}/ap/kit/1`, `${ORIGIN}/ap/kit/2`]);
    expect(list[0]).toEqual({
      uri: `${ORIGIN}/ap/kit/1`, protocol: "ap", curator: `${ORIGIN}/ap/users/5`, curatorHandle: "maker5@loops.video", name: "Kit 1",
      description: "Good videos", members: 8, joined: 12, tags: ["art", "music"], avatar: "https://cdn.example/i.webp", banner: null,
    });
    expect(getJson.mock.calls[0]![0]).toBe(`${ORIGIN}/api/v1/starter-kits/browse?sort=popular&limit=12`);
    await kits.list(1);
    expect(getJson).toHaveBeenCalledTimes(1);
  });

  it("leaves out what isn't public, active, safe or made there", () => {
    expect(kitOf(row("1", "5"), ORIGIN)).not.toBeNull();
    for (const bad of [{ is_local: false }, { is_discoverable: false }, { is_sensitive: true }, { is_sensitive: undefined }, { status: 1 }, { approved_accounts: 1 }, { creator: [] }, { id: "../x" }, { title: " " }]) {
      expect(kitOf(row("1", "5", bad), ORIGIN)).toBeNull();
    }
    expect(kitOf(row("1", "5", { icon_url: "http://cdn.example/i.webp" }), ORIGIN)?.avatar).toBeNull();
    expect(kitOf(null, ORIGIN)).toBeNull();
  });

  it("leaves out makers who opted out or could not be checked, and follows pages", async () => {
    const { kits, getJson } = setup({
      pages: [{ data: [row("1", "5"), row("2", "6")], meta: { next_cursor: "abc" } }, { data: [row("3", "7")] }],
      bios: { [`${ORIGIN}/ap/users/5`]: "hello #nobots" }, down: [`${ORIGIN}/ap/users/6`],
    });
    expect((await kits.list(12)).map((kit) => kit.uri)).toEqual([`${ORIGIN}/ap/kit/3`]);
    expect(getJson.mock.calls[1]![0]).toContain("cursor=abc");
  });

  it("applies a block made after the list was kept, and asks nothing of a blocked server", async () => {
    const { kits, blocked } = setup();
    await kits.list(12);
    blocked.add("loops.video");
    expect(await kits.list(12)).toEqual([]);
    const never = setup({ blocked: ["loops.video"] });
    expect(await never.kits.list(12)).toEqual([]);
    expect(never.getJson).not.toHaveBeenCalled();
  });

  it("fails when Loops is down and nothing is kept", async () => {
    await expect(setup({ pages: [new Error("HTTP 503")] }).kits.list(12)).rejects.toThrow("503");
  });
});
