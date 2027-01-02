import { describe, expect, it } from "vitest";
import { FakePackRedis } from "./PackIndex.fake.js";
import {
  MAX_PER_TERM,
  PackIndex,
  packChangeFromActivity,
  packChangeFromAtCommit,
  packChangeFromDocument,
  packKey,
  packTerms,
  termKey,
} from "./PackIndex.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const curator = "https://pods.example/alice";
const packId = "https://pods.example/alice/data/starter-packs/ai";

function collectionActivity(overrides: Record<string, unknown> = {}, type = "Create") {
  return {
    type,
    actor: curator,
    object: {
      id: packId,
      type: "FeaturedCollection",
      attributedTo: curator,
      name: "Artificial Intelligence researchers",
      summary: "<p>People who write about <b>#MachineLearning</b> &amp; robots</p>",
      topic: { type: "Hashtag", name: "#AI" },
      totalItems: 12,
      to: [PUBLIC],
      ...overrides,
    },
  };
}

describe("pack terms", () => {
  it("weighs the topic over hashtags over words, joins neighbouring words, and drops filler words", () => {
    const terms = packTerms({ name: "Artificial Intelligence researchers", description: "Some #MachineLearning people", topic: "AI" });
    expect(terms["ai"]).toBe(3);
    expect(terms["machinelearning"]).toBe(2);
    expect(terms["artificialintelligence"]).toBe(1);
    expect(terms["researchers"]).toBe(1);
    expect(terms["people"]).toBeUndefined();
    expect(terms["some"]).toBeUndefined();
  });
});

describe("reading packs from activities and records", () => {
  it("takes a public FeaturedCollection from its own curator", () => {
    const change = packChangeFromActivity(collectionActivity(), 1000);
    expect(change).toMatchObject({ kind: "upsert", pack: { uri: packId, protocol: "ap", curator, members: 12 } });
    if (change?.kind !== "upsert") throw new Error("expected an upsert");
    expect(change.pack.description).toBe("People who write about #MachineLearning & robots");
    expect(change.pack.terms["ai"]).toBe(3);
  });

  it("ignores a collection someone else sends, or one on another server than its curator", () => {
    expect(packChangeFromActivity({ ...collectionActivity(), actor: "https://pods.example/mallory" }, 1)).toBeNull();
    expect(packChangeFromActivity(collectionActivity({ id: "https://elsewhere.example/packs/ai" }), 1)).toBeNull();
    expect(packChangeFromActivity({ type: "Create", actor: curator, object: { type: "Note", id: packId, attributedTo: curator } }, 1)).toBeNull();
  });

  it("takes out a pack that goes private or undiscoverable, and one that is deleted", () => {
    expect(packChangeFromActivity(collectionActivity({ to: [] }, "Update"), 1)).toEqual({ kind: "remove", uri: packId, by: curator });
    expect(packChangeFromActivity(collectionActivity({ discoverable: false }, "Update"), 1)).toMatchObject({ kind: "remove" });
    expect(packChangeFromActivity(collectionActivity({ sensitive: true }), 1)).toMatchObject({ kind: "upsert", pack: { sensitive: true } });
    expect(packChangeFromActivity({ type: "Delete", actor: curator, object: packId }, 1)).toEqual({ kind: "remove", uri: packId, by: curator });
    expect(packChangeFromActivity({ type: "Delete", actor: "https://other.example/bob", object: packId }, 1)).toBeNull();
  });

  it("takes a kit announced as Pixelfed does (Add, Public on the activity only), and drops it on Remove", () => {
    const owner = "https://pixelfed.example/users/ana";
    const kit = "https://pixelfed.example/kits/7";
    const target = `${owner}/featured_collections`;
    const add = {
      type: "Add", actor: owner, to: [PUBLIC], target,
      object: { id: kit, type: "FeaturedCollection", attributedTo: owner, name: "Film photographers", topic: { type: "Hashtag", name: "#FilmPhotography" }, sensitive: false, discoverable: true, totalItems: 4, orderedItems: [] },
    };
    expect(packChangeFromActivity(add, 1)).toMatchObject({ kind: "upsert", pack: { uri: kit, curator: owner, members: 4, terms: { filmphotography: 3 } } });
    expect(packChangeFromActivity({ type: "Remove", actor: owner, to: [PUBLIC], target, object: kit }, 1)).toEqual({ kind: "remove", uri: kit, by: owner });
    // One member added to a kit is not a kit.
    expect(packChangeFromActivity({ ...add, target: kit, object: { id: `${kit}/items/1`, type: "FeaturedItem", featuredObject: owner } }, 1)).toBeNull();
  });

  it("reads a kit from its own server without an audience, and every hashtag Loops lists", () => {
    const owner = "https://loops.example/ap/users/5";
    const kit = { id: "https://loops.example/ap/kit/9", type: "FeaturedCollection", attributedTo: owner, name: "Dancers", discoverable: true, topic: { type: "Hashtag", name: "#dance" }, hashtags: ["dance", "ballet", 3] };
    expect(packChangeFromDocument(kit, owner, 1)).toMatchObject({ kind: "upsert", pack: { terms: { dance: 3, ballet: 2 } } });
    expect(packChangeFromDocument({ ...kit, discoverable: false }, owner, 1)).toMatchObject({ kind: "remove" });
    expect(packChangeFromDocument({ ...kit, discoverable: undefined }, owner, 1)).toMatchObject({ kind: "remove" });
    expect(packChangeFromDocument({ ...kit, to: [`${owner}/followers`] }, owner, 1)).toMatchObject({ kind: "remove" });
    expect(packChangeFromDocument(null, owner, 1)).toBeNull();
  });

  it("reads a starterpack record write and delete", () => {
    const did = "did:plc:abc123";
    const change = packChangeFromAtCommit(
      { did, operation: "create", collection: "app.bsky.graph.starterpack", rkey: "3mpack", record: { name: "Bird watchers", description: "#birding folks" } },
      5,
    );
    expect(change).toMatchObject({ kind: "upsert", pack: { uri: `at://${did}/app.bsky.graph.starterpack/3mpack`, protocol: "at", curator: did, members: null } });
    expect(packChangeFromAtCommit({ did, operation: "delete", collection: "app.bsky.graph.starterpack", rkey: "3mpack" }, 5))
      .toEqual({ kind: "remove", uri: `at://${did}/app.bsky.graph.starterpack/3mpack`, by: did });
    expect(packChangeFromAtCommit({ did, operation: "create", collection: "app.bsky.feed.post", rkey: "p", record: { text: "x" } }, 5)).toBeNull();
    expect(packChangeFromAtCommit({ did, operation: "create", collection: "app.bsky.graph.starterpack", rkey: "p", record: { name: "" } }, 5)).toBeNull();
  });
});

describe("the index", () => {
  it("finds a pack by its words, moves it when its words change, and forgets it on removal", async () => {
    const redis = new FakePackRedis();
    const index = new PackIndex(redis);
    const first = packChangeFromActivity(collectionActivity(), 1000)!;
    await index.apply(first);
    expect((await index.candidates(["ai"], 10, 10)).map((p) => p.uri)).toEqual([packId]);

    await index.apply(packChangeFromActivity(collectionActivity({ topic: { type: "Hashtag", name: "#Robots" }, name: "Robot builders", summary: "" }, "Update"), 2000)!);
    expect(await index.candidates(["ai"], 10, 10)).toEqual([]);
    expect((await index.candidates(["robots"], 10, 10)).map((p) => p.uri)).toEqual([packId]);

    await index.apply({ kind: "remove", uri: packId, by: curator });
    expect(await index.candidates(["robots"], 10, 10)).toEqual([]);
    expect(redis.strings.has(packKey(packId))).toBe(false);
  });

  it("lets only the pack's own curator replace or remove it", async () => {
    const redis = new FakePackRedis();
    const index = new PackIndex(redis);
    await index.apply(packChangeFromActivity(collectionActivity(), 1000)!);
    await index.apply({ kind: "remove", uri: packId, by: "https://pods.example/mallory" });
    await index.upsert({ uri: packId, protocol: "ap", curator: "https://pods.example/mallory", name: "x", description: "", terms: { spam: 3 }, members: 1, updatedAt: 5 });
    expect((await index.candidates(["ai"], 10, 10)).map((p) => p.curator)).toEqual([curator]);
    expect(await index.candidates(["spam"], 10, 10)).toEqual([]);
  });

  it("keeps at most MAX_PER_TERM packs per word, the newest", async () => {
    const redis = new FakePackRedis();
    const index = new PackIndex(redis);
    for (let i = 0; i <= MAX_PER_TERM; i++) {
      await index.upsert({ uri: `https://pods.example/u${i}/pack`, protocol: "ap", curator: `https://pods.example/u${i}`, name: "AI", description: "", terms: { ai: 3 }, members: 5, updatedAt: i });
    }
    expect(redis.zsets.get(termKey("ai"))?.size).toBe(MAX_PER_TERM);
    expect(redis.zsets.get(termKey("ai"))?.has(packKey("https://pods.example/u0/pack"))).toBe(false);
  });
});
