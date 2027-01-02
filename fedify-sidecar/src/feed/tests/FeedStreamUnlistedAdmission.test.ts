import { describe, expect, it } from "vitest";
import { buildActivityEnvelope, isUnlistedStreamEvent } from "../FeedStreamKafkaConsumer.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const ACTOR = "https://remote.example/users/alice";
const FOLLOWERS = `${ACTOR}/followers`;

function event(to: unknown[], cc: unknown[], meta?: Record<string, unknown>) {
  return {
    activity: { id: `${ACTOR}/statuses/1/activity`, type: "Create", actor: ACTOR, to, cc,
      object: { id: `${ACTOR}/statuses/1`, type: "Note", content: "hi", to, cc } },
    actorUri: ACTOR,
    streamTimestamp: 1_797_033_600_000,
    ...(meta ? { meta } : {}),
  };
}

describe("live feed stream admission of unlisted posts", () => {
  it("keeps public posts on stream1 and stream2", () => {
    for (const stream of ["stream1", "stream2"] as const) {
      expect(buildActivityEnvelope(stream, 0, "1", event([PUBLIC], [FOLLOWERS], { visibility: "public" })))
        .toMatchObject({ stream, schema: "ap.activity.v1" });
      expect(buildActivityEnvelope(stream, 0, "1", event([PUBLIC], [FOLLOWERS]))).not.toBeNull();
    }
  });

  it("leaves unlisted posts off the live feed, by producer meta or, without it, by addressing", () => {
    for (const stream of ["stream1", "stream2", "firehose"] as const) {
      expect(buildActivityEnvelope(stream, 0, "1", event([FOLLOWERS], [PUBLIC], { visibility: "unlisted" }))).toBeNull();
      expect(buildActivityEnvelope(stream, 0, "1", event([FOLLOWERS], [PUBLIC]))).toBeNull();
      expect(buildActivityEnvelope(stream, 0, "1", event([FOLLOWERS], ["as:Public"]))).toBeNull();
    }
  });

  it("trusts the producer's classification over the raw addressing", () => {
    const e = event([FOLLOWERS], [PUBLIC], { visibility: "public" });
    expect(isUnlistedStreamEvent(e, e.activity)).toBe(false);
    const u = event([PUBLIC], [], { visibility: "unlisted" });
    expect(isUnlistedStreamEvent(u, u.activity)).toBe(true);
  });

  it("keeps a relay-hydrated Announce that carries no addressing of its own", () => {
    const hydrated = {
      activity: { id: "https://relay.example/a/1", type: "Announce", actor: "https://relay.example/actor",
        object: { id: `${ACTOR}/statuses/2`, type: "Note", to: [PUBLIC] } },
      streamTimestamp: 1_797_033_600_000,
    };
    expect(buildActivityEnvelope("stream2", 0, "2", hydrated)).not.toBeNull();
  });
});
