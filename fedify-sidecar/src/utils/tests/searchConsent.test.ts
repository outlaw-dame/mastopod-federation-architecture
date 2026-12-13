import { describe, expect, it } from "vitest";
import {
  AS_PUBLIC,
  getSearchableBy,
  isPublicSearchIndexable,
  normalizePublicSearchConsent,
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
  it("honours profile opt-out tags and conflicting account flags even with public object consent", () => {
    for (const actor of [
      { indexable: true, summary: "<p>Writer #NoIndex</p>" },
      { indexable: true, tag: [{ type: "Hashtag", name: "#NoBots" }] },
      { indexable: true, summary: "#NoSearch" },
      { indexable: true, summary: "#NoScrape" },
      { indexable: false },
      { indexable: true, "toot:indexable": false },
      { indexable: true, noindex: true },
    ]) {
      const object = { to: [AS_PUBLIC], searchableBy: AS_PUBLIC };
      const consent = resolvePublicSearchConsent(object, { attributedToActor: actor });
      expect(consent).toMatchObject({ isPublic: false, policyOptOut: true });
      expect(normalizePublicSearchConsent({ ...consent, isPublic: true })?.isPublic).toBe(false);
      expect(isPublicSearchIndexable(object, { consent })).toBe(false);
    }
  });

  it("excludes unlisted content, unknown consent and exact post-level opt-out tags", () => {
    const actor = { indexable: true };
    expect(isPublicSearchIndexable({ cc: [AS_PUBLIC] }, { attributedToActor: actor })).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC] })).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC], content: "#NoIndex" }, { attributedToActor: actor })).toBe(false);
    expect(isPublicSearchIndexable({ to: [AS_PUBLIC], content: "#NoIndexingExample" }, { attributedToActor: actor })).toBe(true);
  });

  it("refuses contradictory metadata and preserves discovery preference", () => {
    expect(normalizePublicSearchConsent({ source: "actor_indexable", actorIndexable: false, isPublic: true })?.isPublic).toBe(false);
    expect(normalizePublicSearchConsent({ source: "none", isPublic: true })?.isPublic).toBe(false);
    expect(normalizePublicSearchConsent({ source: "actor_indexable", actorIndexable: true, isPublic: true, actorDiscoverable: false })?.actorDiscoverable).toBe(false);
  });
});
