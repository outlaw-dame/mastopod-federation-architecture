import { describe, expect, it } from "vitest";
import { localActorOriginsFromEnv, localSignerForDelivery } from "../inbound-worker.js";

const config = {
  domain: "sidecar.example",
  activityPodsUrl: "http://pod-backend.internal:3000",
  localActorOrigins: ["https://pods.example"],
};

describe("localSignerForDelivery", () => {
  it("uses the recipient named by a /users/x inbox path", () => {
    expect(localSignerForDelivery({ path: "/users/alice/inbox" }, config)).toBe("https://sidecar.example/users/alice");
  });

  it("maps a Pod-style /<username>/inbox path to the Pod actor", () => {
    expect(localSignerForDelivery({ path: "/alice/inbox" }, config)).toBe("https://pods.example/alice");
  });

  it("picks a local Pod actor the shared-inbox activity is addressed to", () => {
    const body = JSON.stringify({
      type: "Create",
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      cc: ["https://remote.example/users/bob/followers", "https://pods.example/carol"],
      object: { type: "Note" },
    });
    expect(localSignerForDelivery({ path: "/inbox", body }, config)).toBe("https://pods.example/carol");
  });

  it("maps a local followers collection to its owner", () => {
    const body = { type: "Create", to: [], object: { cc: ["https://pods.example/dave/followers"] } };
    expect(localSignerForDelivery({ path: "/inbox", body }, config)).toBe("https://pods.example/dave");
  });

  it("returns null when nothing local is addressed", () => {
    const body = { type: "Create", to: ["https://remote.example/users/bob"], cc: ["https://pods.example.evil/x"] };
    expect(localSignerForDelivery({ path: "/inbox", body }, config)).toBeNull();
    expect(localSignerForDelivery({ path: "/inbox", body: "not json" }, config)).toBeNull();
    expect(localSignerForDelivery({ path: "/inbox", body }, { ...config, localActorOrigins: [] })).toBeNull();
  });

  it("ignores deeper paths and query strings", () => {
    const body = { to: ["https://pods.example/alice/data/1", "https://pods.example/alice?x=1"] };
    expect(localSignerForDelivery({ path: "/inbox", body }, config)).toBeNull();
  });
});

describe("localActorOriginsFromEnv", () => {
  it("splits and trims the list", () => {
    expect(localActorOriginsFromEnv({ REMOTE_FETCH_LOCAL_ACTOR_ORIGINS: " https://a.example , ,https://b.example" })).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(localActorOriginsFromEnv({})).toEqual([]);
  });
});
