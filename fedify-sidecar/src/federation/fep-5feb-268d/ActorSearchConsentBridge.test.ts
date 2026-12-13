import { describe, expect, it } from "vitest";
import { getDiscoverableValue, withActorSearchConsentProperties } from "./ActorSearchConsentBridge.js";

const served = {
  "@context": ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"],
  id: "https://sidecar.example/users/alice",
  type: "Person",
};

describe("actor discoverable on served actor documents", () => {
  it("carries ActivityPods' discoverable and indexable onto the served actor with Mastodon's terms", () => {
    const out = JSON.parse(withActorSearchConsentProperties(served, { discoverable: true, indexable: true }));
    expect(out.discoverable).toBe(true);
    expect(out.indexable).toBe(true);
    expect(out["@context"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ discoverable: "toot:discoverable" })]),
    );
  });

  it("serves discoverable false and indexable false when the owner turned Discoverable off", () => {
    const out = JSON.parse(withActorSearchConsentProperties(served, { discoverable: "false", indexable: false }));
    expect(out.discoverable).toBe(false);
    expect(out.indexable).toBe(false);
  });

  it("adds no discoverable when ActivityPods does not state one", () => {
    const out = JSON.parse(withActorSearchConsentProperties(served, {}));
    expect(out).not.toHaveProperty("discoverable");
    expect(out.indexable).toBe(false);
  });

  it("does not add a second context entry when one already defines discoverable", () => {
    const already = { ...served, "@context": [...served["@context"], { discoverable: "toot:discoverable", toot: "http://joinmastodon.org/ns#" }] };
    const out = JSON.parse(withActorSearchConsentProperties(already, { discoverable: true, indexable: true }));
    const entries = (out["@context"] as unknown[]).filter(
      (entry) => typeof entry === "object" && entry !== null && "discoverable" in entry,
    );
    expect(entries).toHaveLength(1);
  });

  it("reads the compact, prefixed and expanded forms", () => {
    expect(getDiscoverableValue({ "toot:discoverable": false })).toBe(false);
    expect(getDiscoverableValue({ "http://joinmastodon.org/ns#discoverable": "true" })).toBe(true);
    expect(getDiscoverableValue({ discoverable: "maybe" })).toBeNull();
  });
});
