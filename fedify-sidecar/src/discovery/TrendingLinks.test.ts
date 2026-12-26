import { describe, expect, it, vi } from "vitest";
import type { DiscoveryCache } from "./AccountConsent.js";
import { FediverseTrends, parseTrendLinks } from "./FediverseTrends.js";
import { TrendingLinks } from "./TrendingLinks.js";

const NOW = Date.parse("2026-12-23T18:00:00Z");
const day = (ago: number, accounts: number) => ({ day: String(Math.floor(NOW / 86_400_000) * 86_400 - ago * 86_400), accounts: String(accounts), uses: "999" });
const card = (extra: Record<string, unknown> = {}) => ({
  url: "https://news.example/tides", title: "What the  tide tables leave out", description: "", image: "https://files.example/k.jpg", language: "en-GB",
  history: [day(0, 30), day(1, 20), day(2, 500)], ...extra,
});

function setup(answers: Record<string, unknown>, blocked: string[] = []) {
  const store = new Map<string, string>();
  const cache: DiscoveryCache = { get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); return "OK"; } };
  const getJson = vi.fn(async (url: string) => {
    const answer = answers[new URL(url).host];
    if (!answer) throw new Error("HTTP 401");
    return answer;
  });
  const fediverse = new FediverseTrends({ servers: Object.keys(answers), getJson, now: () => NOW });
  return { store, getJson, links: new TrendingLinks({ fediverse, cache, screen: { isDomainBlocked: async (host) => blocked.includes(host) }, now: () => NOW }) };
}

describe("trending links", () => {
  it("are pages with a title that people shared in the last day", () => {
    expect(parseTrendLinks([card()], NOW)).toEqual([{
      url: "https://news.example/tides", title: "What the tide tables leave out", description: "", image: "https://files.example/k.jpg", people: 35, language: "en",
    }]);
    expect(parseTrendLinks([card({ title: " " }), card({ url: "http://news.example/" }), card({ url: "javascript:alert(1)" }), card({ history: [day(3, 90)] }), null], NOW)).toEqual([]);
    expect(parseTrendLinks({ error: "no" }, NOW)).toEqual([]);
    expect(parseTrendLinks([card({ image: "http://files.example/k.jpg" })], NOW)[0]!.image).toBeNull();
  });

  it("list each page once with the largest count, best first, without a server that fails", async () => {
    const other = card({ url: "https://news.example/other", history: [day(0, 60)] });
    const { links, getJson } = setup({ "small.example": [card()], "big.example": [card({ history: [day(0, 300)] }), other], "down.example": null });
    expect((await links.list(10)).map(({ url, people }) => [url, people])).toEqual([["https://news.example/tides", 300], ["https://news.example/other", 60]]);
    await links.list(1);
    expect(getJson).toHaveBeenCalledTimes(3);
  });

  it("leave out blocked sites, and put the reader's languages first", async () => {
    const { links } = setup({
      "a.example": [card({ url: "https://bad.example/1", history: [day(0, 900)] }), card({ url: "https://de.example/1", language: "de", history: [day(0, 500)] }), card()],
    }, ["bad.example"]);
    expect((await links.list(10, null, ["en"])).map(({ url }) => new URL(url).host)).toEqual(["news.example", "de.example"]);
  });

  it("don't keep an empty answer, nor ask the servers again at once for the next reader", async () => {
    const { links, store, getJson } = setup({ "down.example": null });
    expect(await links.list(10)).toEqual([]);
    expect(await links.list(10)).toEqual([]);
    expect(getJson).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });
});
