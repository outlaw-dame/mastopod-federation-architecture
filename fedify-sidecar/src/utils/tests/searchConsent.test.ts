import { describe, expect, it } from "vitest";
import {
  AS_PUBLIC,
  audienceIncludesPublic,
  getSearchableBy,
  hasPublicSearchOptOut,
  isPublicSearchIndexable,
  normalizePublicSearchConsent,
  carriesPrivatePost,
  postMadePrivate,
  resolvePublicSearchConsent,
} from "../searchConsent.js";

describe("searchConsent", () => {
  it("treats empty searchableBy arrays as semantically undefined", () => {
    expect(getSearchableBy({ searchableBy: [] })).toEqual([]);
  });

  it("gives object searchableBy precedence over actor-level indexable", () => {
    const consent = resolvePublicSearchConsent(
      {
        type: "Note",
        to: [AS_PUBLIC],
        searchableBy: "https://example.com/users/alice",
      },
      {
        attributedToActor: {
          id: "https://example.com/users/bob",
          indexable: true,
        },
      },
    );

    expect(consent.source).toBe("object_searchableBy");
    expect(consent.isPublic).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC] }, { consent })).toBe(false);
  });

  it("inherits actor searchableBy when the object omits the property", () => {
    const consent = resolvePublicSearchConsent(
      { type: "Note", to: [AS_PUBLIC] },
      {
        attributedToActor: {
          id: "https://example.com/users/bob",
          searchableBy: AS_PUBLIC,
        },
      },
    );

    expect(consent.source).toBe("actor_searchableBy");
    expect(consent.isPublic).toBe(true);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC] }, { consent })).toBe(true);
  });

  it("falls back to actor indexable when searchableBy is absent", () => {
    const consent = resolvePublicSearchConsent(
      { type: "Note", to: [AS_PUBLIC] },
      {
        attributedToActor: {
          id: "https://example.com/users/bob",
          indexable: true,
        },
      },
    );

    expect(consent.source).toBe("actor_indexable");
    expect(consent.isPublic).toBe(true);
  });

  it("fails closed for public indexing when no consent signal is present", () => {
    const consent = resolvePublicSearchConsent({ type: "Note", to: [AS_PUBLIC] });

    expect(consent.source).toBe("none");
    expect(consent.isPublic).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC] }, { consent })).toBe(false);
  });

  it("normalizes legacy metadata payloads from the firehose", () => {
    const consent = normalizePublicSearchConsent({
      raw: [],
      isPublic: true,
      explicitlySet: true,
      actorIndexable: true,
      actorIndexableExplicit: true,
      source: "actor_indexable",
    });

    expect(consent).toMatchObject({
      isPublic: true,
      explicitlySet: true,
      source: "actor_indexable",
      actorIndexable: true,
    });
  });
  it("honours profile opt-out tags even with public object consent", () => {
    for (const actor of [
      { indexable: true, summary: "<p>Writer #NoIndex</p>" },
      { indexable: true, tag: [{ type: "Hashtag", name: "#NoBots" }] },
      { indexable: true, summary: "#NoSearch" },
      { indexable: true, summary: "#NoScrape" },
      { indexable: false, summary: "#NoAI" },
      { indexable: true, noindex: true },
    ]) {
      const object = { to: [AS_PUBLIC], searchableBy: AS_PUBLIC };
      const consent = resolvePublicSearchConsent(object, { attributedToActor: actor });
      expect(consent).toMatchObject({ isPublic: false, policyOptOut: true });
      expect(normalizePublicSearchConsent({ ...consent, isPublic: true })?.isPublic).toBe(false);
      expect(isPublicSearchIndexable(object, { consent })).toBe(false);
    }
  });

  it("lets a post's own searchableBy go before its author's indexable (FEP-268d)", () => {
    const post = { to: [AS_PUBLIC], searchableBy: AS_PUBLIC };
    const attributedToActor = { indexable: false };
    const consent = resolvePublicSearchConsent(post, { attributedToActor });
    expect(consent).toMatchObject({ isPublic: true, source: "object_searchableBy", actorIndexable: false });
    expect(consent.policyOptOut).toBeUndefined();
    expect(normalizePublicSearchConsent(JSON.parse(JSON.stringify(consent)))?.isPublic).toBe(true);
    expect(isPublicSearchIndexable(post, { attributedToActor })).toBe(true);
    for (const other of [
      { to: [AS_PUBLIC] },
      { ...post, searchableBy: "https://a.example/users/alice" },
      { ...post, content: "#NoIndex" },
      { ...post, to: [], cc: [AS_PUBLIC] },
      { ...post, to: ["https://a.example/users/alice/followers"] },
    ]) expect(isPublicSearchIndexable(other, { attributedToActor })).toBe(false);
  });

  it("excludes unlisted content, unknown consent and exact post-level opt-out tags", () => {
    const actor = { indexable: true };
    expect(isPublicSearchIndexable({ cc: [AS_PUBLIC] }, { attributedToActor: actor })).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC] })).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC], content: "#NoIndex" }, { attributedToActor: actor })).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC], content: "#NoIndexingExample" }, { attributedToActor: actor })).toBe(true);
  });

  it("marks consent unknown, not refused, when the profile could not be read", () => {
    const post = { type: "Note", to: [AS_PUBLIC] };
    const unknown = resolvePublicSearchConsent(post, { actorUnavailable: true });
    expect(unknown).toMatchObject({ isPublic: false, explicitlySet: false, unresolved: true });
    expect(normalizePublicSearchConsent(JSON.parse(JSON.stringify(unknown)))?.unresolved).toBe(true);
    // The post's own answer needs no profile.
    const own = resolvePublicSearchConsent({ ...post, searchableBy: AS_PUBLIC }, { actorUnavailable: true });
    expect(own.isPublic).toBe(true);
    expect(own.unresolved).toBeUndefined();
    expect(resolvePublicSearchConsent(post).unresolved).toBeUndefined();
  });

  it("recognises every valid spelling of Public", () => {
    for (const value of [AS_PUBLIC, "as:Public", "Public", [AS_PUBLIC], { id: AS_PUBLIC }, [{ "@id": "as:Public" }]]) {
      expect(audienceIncludesPublic(value)).toBe(true);
    }
    for (const value of [undefined, null, [], "https://a.example/followers", { id: "https://a.example/followers" }]) {
      expect(audienceIncludesPublic(value)).toBe(false);
    }
  });

  it("takes a post's own audience over that of the activity that brings it", () => {
    const followers = "https://a.example/users/alice/followers";
    const note = (audience: object) => ({ type: "Note", id: "https://a.example/notes/1", ...audience });
    const create = (object: unknown, type: unknown = "Create") => ({ type, to: [AS_PUBLIC], object });
    for (const hidden of [
      create(note({ to: followers })),
      create(note({ to: [followers], cc: ["https://b.example/users/bob"] }), "Update"),
      create(note({ to: ["https://b.example/users/bob"] }), ["Delete"]),
      create([note({ to: [AS_PUBLIC] }), note({ to: followers })]),
      create(create(note({ to: followers })), "Announce"),
    ]) expect(carriesPrivatePost(hidden), JSON.stringify(hidden)).toBe(true);
    for (const shown of [
      create(note({ to: [AS_PUBLIC] })),
      create(note({ to: followers, cc: "as:Public" })),
      create(note({})),
      create(note({ to: [], cc: [] })),
      create("https://a.example/notes/1", "Announce"),
      create({ type: "Create", object: note({ to: [AS_PUBLIC] }) }, "Announce"),
      create({ type: "Like", to: "https://b.example/users/bob" }, "Undo"),
      null,
    ]) expect(carriesPrivatePost(shown), JSON.stringify(shown)).toBe(false);
  });

  it("reports a post as made private only on its own author's clear word", () => {
    const alice = "https://a.example/users/alice";
    const followers = [`${alice}/followers`];
    const post = { id: "https://a.example/notes/1", type: "Note", attributedTo: alice, to: followers };
    const update = { type: "Update", actor: alice, to: followers, object: post };
    expect(postMadePrivate(update, alice)).toBe(post.id);
    expect(postMadePrivate({ ...update, object: { ...post, attributedTo: undefined } }, alice)).toBe(post.id);
    // The post's own audience decides, not the Update's.
    expect(postMadePrivate({ ...update, cc: "as:Public" }, alice)).toBe(post.id);
    for (const other of [
      { ...update, type: "Create" },
      { ...update, object: { ...post, cc: ["Public"] } }, // unlisted is handled by the search projector
      { ...update, object: { ...post, to: undefined } },
      { ...update, object: { ...post, type: "Person" } },
      { ...update, object: { ...post, attributedTo: "https://a.example/users/bob" } },
      { ...update, object: { ...post, id: "https://b.example/notes/1" } },
    ]) expect(postMadePrivate(other, alice)).toBeNull();
  });

  it("refuses contradictory metadata and preserves discovery preference", () => {
    expect(normalizePublicSearchConsent({ source: "actor_indexable", actorIndexable: false, isPublic: true })?.isPublic).toBe(false);
    expect(normalizePublicSearchConsent({ source: "none", isPublic: true })?.isPublic).toBe(false);
    expect(normalizePublicSearchConsent({ source: "actor_indexable", actorIndexable: true, isPublic: true, actorDiscoverable: false })?.actorDiscoverable).toBe(false);
  });

  it("finds an opt-out hashtag as Mastodon links it, and none across two paragraphs", () => {
    expect(hasPublicSearchOptOut({ summary: '<p>Painter <a href="https://x/tags/noai" class="mention hashtag" rel="tag">#<span>NoAI</span></a></p>' })).toBe(true);
    expect(hasPublicSearchOptOut({ summary: '#<a href="https://x/noai"><b>NoAI</b></a>' })).toBe(true);
    expect(hasPublicSearchOptOut({ summary: "&#35;NoAI" })).toBe(true);
    expect(hasPublicSearchOptOut({ summary: "I <3 cats. #NoAI -> commissions open" })).toBe(true);
    for (const other of ['<a href="/wiki/Robots#noindex">docs</a>', '<a href="#noindex">x</a>', '<img alt="#noai" title="#noai">', "<!-- #noai -->", "it&#39;s #fff"]) {
      expect(hasPublicSearchOptOut({ summary: `<p>${other}</p>` }), other).toBe(false);
    }
    expect(hasPublicSearchOptOut({ summary: "<p>I am #</p><p>nobots are here</p>" })).toBe(false);
  });
});
