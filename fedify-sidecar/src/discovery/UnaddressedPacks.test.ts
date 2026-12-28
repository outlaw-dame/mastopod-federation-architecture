import { describe, expect, it, vi } from "vitest";
import { UnaddressedPacks } from "./UnaddressedPacks.js";

const ACTOR = "https://masto.example/ap/users/1";
const ID = `${ACTOR}/featured_collections/7`;
const doc = (overrides: object = {}) => ({ id: ID, type: "FeaturedCollection", attributedTo: ACTOR, name: "Rust people", discoverable: true, sensitive: false, totalItems: 5, ...overrides });
const add = (overrides: object = {}) => ({ type: "Add", actor: ACTOR, target: `${ACTOR}/collections/featured`, object: doc(), ...overrides });

function setup(document: object | null = doc()) {
  const kept = new Map<string, string>();
  const apply = vi.fn(async () => undefined);
  const fetch = vi.fn(async () => document ? { ok: true as const, body: document, finalUrl: ID } : { ok: false as const, status: 404, reason: "gone" });
  const packs = new UnaddressedPacks({
    ap: { fetch }, index: { apply }, now: () => 1,
    cache: { get: async (key) => kept.get(key) ?? null, set: async (key, value) => kept.set(key, value) },
  });
  return { packs, apply, fetch };
}

describe("collections announced without an audience", () => {
  it("indexes one its own server calls discoverable, read once for many copies", async () => {
    const { packs, apply, fetch } = setup();
    await packs.observe(add(), ACTOR);
    await packs.observe(add(), ACTOR);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "upsert", pack: expect.objectContaining({ uri: ID, curator: ACTOR, members: 5 }) }));
  });

  it("believes the server over the activity, and takes out one that is no longer discoverable", async () => {
    for (const now of [doc({ discoverable: false }), doc({ discoverable: undefined }), doc({ sensitive: true }), doc({ to: [`${ACTOR}/followers`] })]) {
      const { packs, apply } = setup(now);
      await packs.observe(add({ type: "Update" }), ACTOR);
      expect(apply).toHaveBeenCalledWith({ kind: "remove", uri: ID, by: ACTOR });
    }
  });

  it("removes on an unaddressed Remove or Delete", async () => {
    const { packs, apply, fetch } = setup();
    await packs.observe({ type: "Remove", actor: ACTOR, object: ID }, ACTOR);
    expect(apply).toHaveBeenCalledWith({ kind: "remove", uri: ID, by: ACTOR });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves alone what is addressed to someone, not a collection, on another server, or not readable", async () => {
    const { packs, apply, fetch } = setup();
    await packs.observe(add({ to: [`${ACTOR}/followers`] }), ACTOR);
    await packs.observe(add({ object: { id: ID, type: "Note" } }), ACTOR);
    await packs.observe(add({ object: ID }), ACTOR);
    await packs.observe(add({ object: doc({ id: "https://other.example/c/1" }) }), ACTOR);
    expect(fetch).not.toHaveBeenCalled();
    const gone = setup(null);
    await gone.packs.observe(add(), ACTOR);
    const other = setup(doc({ id: "https://masto.example/else" }));
    await other.packs.observe(add(), ACTOR);
    for (const { apply: applied } of [{ apply }, gone, other]) expect(applied).not.toHaveBeenCalled();
  });
});
