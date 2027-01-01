import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { registerDiscoveryRoutes } from "./routes.js";

const ADA = "https://masto.example/users/ada";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

/** Parses JSON as the sidecar's own server does (index.ts): the body reaches the routes as text. */
function setup() {
  const app = Fastify();
  apps.push(app);
  app.addContentTypeParser(["application/json"], { parseAs: "string" }, (_req, body, done) => done(null, body));
  const suggestions = {
    suggest: vi.fn(async () => []),
    consent: { checkActor: vi.fn(async () => ({ ok: false, reason: "not_indexable" })) },
    followLists: { read: vi.fn(async () => ({ ok: true, follows: [] })) },
    profiles: { read: vi.fn(async () => []) },
    people: { search: vi.fn(async () => ({ accounts: [], partial: false })) },
    trending: { list: vi.fn(async () => []), popular: vi.fn(async () => []) },
    popularPosts: { list: vi.fn(async () => []) },
    podcasts: { list: vi.fn(async () => []) },
    trendingLinks: { list: vi.fn(async () => []) },
    sameStory: { group: vi.fn(async () => ({ stories: [], complete: true })) },
    packs: { suggest: vi.fn(async () => []) },
    authorPosts: { featured: vi.fn(async () => ({ pinned: [], tags: [], read: true })) },
    tagPosts: { open: vi.fn(async () => 3), warm: vi.fn(async () => undefined) },
  };
  const followedTags = { setFollowerTags: vi.fn(async () => ({ ok: true })) };
  registerDiscoveryRoutes(app, { sidecarToken: "secret", suggestions, followedTags } as unknown as Parameters<typeof registerDiscoveryRoutes>[1]);
  const send = async (url: string, payload: unknown, method: "POST" | "PUT" = "POST") => (await app.inject({
    method, url, headers: { authorization: "Bearer secret", "content-type": "application/json" },
    payload: typeof payload === "string" ? payload : JSON.stringify(payload),
  })).statusCode;
  return { suggestions, followedTags, send };
}

describe("discovery routes on the sidecar's own server", () => {
  it("reads every JSON body, which arrives as text", async () => {
    const { suggestions, followedTags, send } = setup();
    const at = (path: string) => `/internal/discovery/${path}`;
    expect(await send(at("suggestions"), { tags: [], limit: 30, popularOnly: true })).toBe(200);
    expect(suggestions.suggest).toHaveBeenCalledWith([], 30, { popularOnly: true });
    expect(await send(at("consent"), { accounts: [{ actorUri: ADA }] })).toBe(200);
    expect(suggestions.consent.checkActor).toHaveBeenCalledWith(ADA);
    expect(await send(at("follows"), { actorUri: ADA })).toBe(200);
    expect(suggestions.followLists.read).toHaveBeenCalledWith(ADA);
    expect(await send(at("profiles"), { accounts: [ADA] })).toBe(200);
    expect(suggestions.profiles.read).toHaveBeenCalledWith([ADA]);
    expect(await send(at("search-people"), { q: "ada", limit: 5 })).toBe(200);
    expect(suggestions.people.search).toHaveBeenCalledWith("ada", 5);
    const asked = { limit: 5, category: "science", languages: ["ja"] };
    for (const [path, list] of [
      ["trending", suggestions.trending.list], ["popular-tags", suggestions.trending.popular], ["popular-posts", suggestions.popularPosts.list], ["podcasts", suggestions.podcasts.list],
      ["trending-links", suggestions.trendingLinks.list],
    ] as const) {
      expect(await send(at(path), asked)).toBe(200);
      expect(list).toHaveBeenCalledWith(5, "science", ["ja"]);
    }
    expect(await send(at("pack-suggestions"), { tags: ["art"], limit: 4 })).toBe(200);
    expect(suggestions.packs.suggest).toHaveBeenCalledWith(["art"], 4, false);
    const pages = [{ url: "https://news.example/tides", title: "Tides", language: "en" }];
    expect(await send(at("same-story"), { pages })).toBe(200);
    expect(suggestions.sameStory.group).toHaveBeenCalledWith(pages);
    expect(await send(at("same-story"), { pages: [{ url: "https://news.example/tides" }] })).toBe(400);
    expect(await send(at("same-story"), { pages: [{ ...pages[0], about: [{ item: "Q90", country: false }] }] })).toBe(200);
    expect(await send(at("same-story"), { pages: [{ ...pages[0], about: [{ item: "Paris" }] }] })).toBe(400);
    expect(await send(at("featured"), { actorUri: ADA })).toBe(200);
    expect(suggestions.authorPosts.featured).toHaveBeenCalledWith(ADA);
    expect(await send(at("featured"), { actorUri: "file:///etc" })).toBe(400);
    expect(await send(at("tag-posts"), { tag: "#Tides" })).toBe(200);
    expect(suggestions.tagPosts.open).toHaveBeenCalledWith("tides");
    expect(await send(at("tag-posts"), { tags: ["art", "two words"] })).toBe(200);
    expect(suggestions.tagPosts.warm).toHaveBeenCalledWith(["art"]);
    expect(await send(at("tag-posts"), { tag: "two words" })).toBe(400);
    expect(await send("/internal/followed-tags", { webId: "https://pod.example/ada", tags: ["art"] }, "PUT")).toBe(200);
    expect(followedTags.setFollowerTags).toHaveBeenCalledWith(expect.any(String), ["art"]);
  });

  it("refuses text that isn't a JSON object", async () => {
    const { suggestions, send } = setup();
    for (const body of ["{", "null", "\"tags\"", "[]"]) expect(await send("/internal/discovery/suggestions", body)).toBe(400);
    expect(suggestions.suggest).not.toHaveBeenCalled();
  });
});
