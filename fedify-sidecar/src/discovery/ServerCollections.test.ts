import { describe, expect, it, vi } from "vitest";
import { collectionServers, mostlyActive, ServerCollections } from "./ServerCollections.js";

const NOW = Date.parse("2027-01-01T12:00:00Z");
const day = (ago: number) => new Date(NOW - ago * 86_400_000).toISOString().slice(0, 10);
const person = (id: string, ago: number, more: object = {}) => ({ id, uri: `https://masto.example/users/${id}`, last_status_at: day(ago), ...more });
const collection = (id: string, more: object = {}) => ({
  id, uri: `https://masto.example/ap/collections/${id}`, url: `https://masto.example/collections/${id}`, local: true, discoverable: true, item_count: 4, ...more,
});

/** A server by address: an answer, or the status it refuses with. */
function setup(answers: Record<string, unknown>, servers = ["masto.example"], blocked: string[] = []) {
  const kept = new Map<string, string>();
  const getJson = vi.fn(async (url: string) => {
    const { host, pathname } = new URL(url);
    const answer = answers[`${host}${pathname}`] ?? 404;
    if (typeof answer === "number") throw new Error(`HTTP ${answer} from ${host}`);
    return answer;
  });
  const offer = vi.fn();
  const remove = vi.fn(async () => undefined);
  const info = vi.fn();
  const found = new ServerCollections({
    servers, getJson, offer, remove, now: () => NOW, logger: { warn: vi.fn(), info },
    cache: { get: async (key) => kept.get(key) ?? null, set: async (key, value) => kept.set(key, value) },
    isDomainBlocked: async (host) => blocked.includes(host),
  });
  return { found, getJson, offer, remove, info, kept };
}
const directory = "masto.example/api/v1/directory";
const of = (id: string) => `masto.example/api/v1/accounts/${id}/collections`;
const one = (id: string) => `masto.example/api/v1/collections/${id}`;

describe("ServerCollections", () => {
  it("offers a discoverable collection of people who still post, and takes out one gone quiet", async () => {
    const { found, offer, remove, info } = setup({
      [directory]: [person("1", 0), person("2", 3), person("3", 4, { noindex: true })],
      [of("1")]: { collections: [collection("10"), collection("11", { discoverable: false }), collection("12", { item_count: 2 }), collection("13", { url: "https://other.example/collections/13" })] },
      [of("2")]: { collections: [collection("20")] },
      [of("3")]: { collections: [collection("30")] },
      [one("10")]: { accounts: [person("1", 0), person("5", 1), person("6", 45), person("7", 20), person("8", 200)] },
      [one("20")]: { accounts: [person("2", 3), person("5", 1), person("6", 46), person("7", 90), person("8", 200)] },
    });
    await found.round();
    expect(offer.mock.calls).toEqual([["https://masto.example/collections/10"]]);
    // Hidden, too small, and gone quiet.
    expect(remove.mock.calls).toEqual([["11", "1"], ["12", "1"], ["20", "2"]].map(([id, maker]) => [`https://masto.example/ap/collections/${id}`, `https://masto.example/users/${maker}`]));
    found.report();
    expect(info).toHaveBeenCalledWith("discovery: collections on servers", { people: 2, collections: 4, kept: 1, quiet: 1, failed: 0 });
  });

  it("doesn't count the maker, and wants three active members and half of them", () => {
    const members = (...ago: number[]) => [person("maker", 0), ...ago.map((days, n) => person(`m${n}`, days))];
    expect(mostlyActive(members(1, 2, 3), "maker", NOW)).toBe(true);
    expect(mostlyActive(members(1, 2), "maker", NOW)).toBe(false);
    expect(mostlyActive(members(1, 2, 3, 99, 99, 99), "maker", NOW)).toBe(true);
    expect(mostlyActive(members(1, 2, 3, 99, 99, 99, 99), "maker", NOW)).toBe(false);
    expect(mostlyActive([person("maker", 0), person("a", 1), person("b", 1), { id: "c", last_status_at: null }], "maker", NOW)).toBe(false);
    expect(mostlyActive(undefined, "maker", NOW)).toBe(false);
  });

  it("goes on where it stopped, and starts over where people stopped posting", async () => {
    const full = Array.from({ length: 13 }, (_, n) => person(String(n + 1), 0));
    const answers: Record<string, unknown> = { [directory]: full };
    for (const { id } of full) answers[of(id)] = { collections: [] };
    const { found, getJson } = setup(answers);
    const offsets = () => getJson.mock.calls.map(([url]) => new URL(url)).filter((url) => url.pathname.endsWith("/directory")).map((url) => url.searchParams.get("offset"));
    await found.round();
    answers[directory] = [person("1", 1), person("2", 60)];
    await found.round();
    await found.round();
    expect(offsets()).toEqual(["0", "13", "0"]);
  });

  it("leaves a server alone for a day when it has no collections or asks for fewer requests", async () => {
    const people = ["1", "2", "3", "4", "5"].map((id) => person(id, 0));
    for (const [refusal, asked] of [[404, 3], [429, 1]] as const) {
      const { found, getJson } = setup({ [directory]: people, ...Object.fromEntries(people.map(({ id }) => [of(id), refusal])) });
      await found.round();
      await found.round();
      expect(getJson).toHaveBeenCalledTimes(1 + asked);
    }
  });

  it("leaves a server alone when reading one collection is refused for asking too often", async () => {
    const { found, getJson } = setup({
      [directory]: [person("1", 0), person("2", 0)],
      [of("1")]: { collections: [collection("10"), collection("11")] }, [of("2")]: { collections: [] }, [one("10")]: 429,
    });
    await found.round();
    await found.round();
    expect(getJson).toHaveBeenCalledTimes(3);
  });

  it("goes on past someone who just left", async () => {
    const { found, offer } = setup({
      [directory]: [person("1", 0), person("2", 0)], [of("2")]: { collections: [collection("20")] },
      [one("20")]: { accounts: [person("2", 0), person("5", 1), person("6", 1), person("7", 1)] },
    });
    await found.round();
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it("never asks a blocked server, and one that fails doesn't stop the others", async () => {
    const { found, getJson, offer } = setup({
      "down.example/api/v1/directory": 503, [directory]: [person("1", 0)], [of("1")]: { collections: [collection("10")] },
      [one("10")]: { accounts: [person("1", 0), person("5", 1), person("6", 1), person("7", 1)] },
    }, ["bad.example", "down.example", "masto.example"], ["bad.example"]);
    await found.round();
    expect(getJson.mock.calls.some(([url]) => url.includes("bad.example"))).toBe(false);
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it("asks nobody until servers are named", () => {
    expect(collectionServers({})).toEqual([]);
    expect(collectionServers({ DISCOVERY_COLLECTION_SERVERS: Array.from({ length: 41 }, (_, n) => `s${n}.example`).join(",") })).toHaveLength(41);
    expect(() => collectionServers({ DISCOVERY_COLLECTION_SERVERS: "https://a.example/x" })).toThrow();
  });
});
