import { describe, expect, it } from "vitest";
import { parseStreamSelection, toPublicRecord } from "../catalog.js";
import { compareEntryIds, decodeCursor, encodeCursor } from "../cursor.js";
import { looksLikeToken } from "../PublicStreamGrantStore.js";
import { decodeRecord, encodeRecord } from "../PublicStreamBuffer.js";

const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

function firehose(overrides: Record<string, unknown> = {}, activity: Record<string, unknown> = {}) {
  return {
    activity: { id: "https://a.example/act/1", type: "Create", actor: "https://a.example/u/a", to: [PUBLIC], object: { id: "https://a.example/n/1", type: "Note", content: "hi" }, ...activity },
    actorUri: "https://a.example/u/a",
    origin: "remote",
    receivedAt: 1_766_000_000_000,
    streamTimestamp: 1_766_000_000_000,
    path: "/users/a/inbox",
    outboxIntentId: "intent-1",
    delivery: { forwarding: "attempted", recipientCount: 3, localRecipientCount: 1 },
    meta: { visibility: "public", hashtags: ["fediverse"], relayHydration: { relayActorUri: "x" } },
    ...overrides,
  };
}

describe("public stream records", () => {
  it("keeps the public part of a firehose activity and drops internals", () => {
    const out = toPublicRecord("ap.firehose", firehose());
    expect(out?.eventId).toBe("https://a.example/act/1");
    expect(out?.payload).toEqual({
      activity: firehose().activity,
      actor: "https://a.example/u/a",
      origin: "remote",
      hashtags: ["fediverse"],
    });
    expect(JSON.stringify(out)).not.toMatch(/intent-1|inbox|recipientCount|relayHydration/);
  });

  it("lets a post out only when it is addressed to Public", () => {
    const followersOnly = { to: ["https://a.example/u/a/followers"], cc: [], object: { id: "https://a.example/n/1", type: "Note", to: ["https://a.example/u/a/followers"] } };
    expect(toPublicRecord("ap.firehose", firehose({ meta: {} }, followersOnly))).toBeNull();
    // A Like carries no audience and still leaves.
    expect(toPublicRecord("ap.firehose", firehose({ meta: {} }, { type: "Like", to: undefined, object: "https://b.example/n/9" }))?.eventId).toBe("https://a.example/act/1");
  });

  it("strips blind-copy recipients", () => {
    const out = toPublicRecord("ap.firehose", firehose({}, { bcc: ["https://b.example/u/secret"], object: { id: "https://a.example/n/1", type: "Note", bto: ["https://b.example/u/hidden"] } }));
    expect(JSON.stringify(out)).not.toMatch(/secret|hidden/);
  });

  it("never lets an unlisted, followers-only or direct activity out", () => {
    for (const visibility of ["unlisted", "followers", "direct"]) {
      expect(toPublicRecord("ap.firehose", firehose({ meta: { visibility } }))).toBeNull();
    }
    // Unlisted judged by addressing when the producer gave no visibility.
    expect(toPublicRecord("ap.firehose", firehose({ meta: {} }, { to: ["https://a.example/u/a/followers"], cc: [PUBLIC] }))).toBeNull();
  });

  it("keeps a tombstone's ids and drops its outbox intent", () => {
    const out = toPublicRecord("ap.tombstones", { activityId: "https://a.example/d/1", objectId: "https://a.example/n/1", actorUri: "https://a.example/u/a", deletedAt: 1_766_000_000_000, outboxIntentId: "i" });
    expect(out?.payload).toEqual({ activityId: "https://a.example/d/1", objectId: "https://a.example/n/1", actor: "https://a.example/u/a", deletedAt: new Date(1_766_000_000_000).toISOString() });
    expect(toPublicRecord("ap.tombstones", { activityId: "x" })).toBeNull();
  });

  it("drops this provider's internal ids from an ATProto commit", () => {
    const out = toPublicRecord("at.commit", {
      did: "did:plc:abc", canonicalAccountId: "acct-secret", rev: "3abc", commitCid: "bafy", prevCommitCid: null, repoVersion: 3,
      emittedAt: "2026-12-22T00:00:00.000Z",
      ops: [
        { action: "create", collection: "app.bsky.feed.post", rkey: "r1", uri: "at://did:plc:abc/app.bsky.feed.post/r1", cid: "bafyr", record: { text: "hi" }, canonicalRefId: "ref-secret" },
        { action: "delete", collection: "app.bsky.feed.post", rkey: "r0", record: { text: "old" } },
      ],
    });
    expect(out?.eventId).toBe("did:plc:abc/3abc");
    expect(JSON.stringify(out)).not.toMatch(/acct-secret|ref-secret|old/);
    expect(toPublicRecord("at.commit", { did: "nope", rev: "1", emittedAt: 1, ops: [] })).toBeNull();
  });

  it("keeps only the public fields of a verified ATProto event", () => {
    const out = toPublicRecord("at.ingress", {
      seq: 7, did: "did:plc:x", eventType: "#commit", verifiedAt: "2026-12-22T00:00:00.000Z", source: "relay-internal-name", admission: "followed_tag",
      commit: { rev: "r", operation: "update", collection: "app.bsky.feed.post", rkey: "k", cid: "c", record: { text: "edited" }, signatureValid: true },
    });
    expect(out?.payload).toMatchObject({ did: "did:plc:x", eventType: "#commit", seq: 7, commit: { rev: "r", operation: "update", collection: "app.bsky.feed.post", rkey: "k", cid: "c", record: { text: "edited" } } });
    expect(JSON.stringify(out)).not.toMatch(/relay-internal-name|followed_tag|signatureValid|"action"/);
    const identity = toPublicRecord("at.ingress", { did: "did:plc:x", eventType: "#identity", verifiedAt: 1_766_000_000_000, identity: { handle: "x.example", didDocument: { secretish: 1 } } });
    expect(identity?.payload["identity"]).toEqual({ handle: "x.example" });
  });

  it("admits only public canonical events", () => {
    const event = {
      canonicalIntentId: "ci-1", kind: "PostCreate", sourceProtocol: "activitypub", sourceEventId: "https://a.example/act/1",
      visibility: "public", actor: { id: "https://a.example/u/a" }, object: {}, createdAt: "2026-12-22T00:00:00.000Z", observedAt: "2026-12-22T00:00:00.000Z",
    };
    expect(toPublicRecord("canonical", event)?.eventId).toBe("ci-1");
    expect(toPublicRecord("canonical", { ...event, visibility: "followers" })).toBeNull();
    expect(toPublicRecord("canonical", { ...event, internal: true })).toBeNull();
  });
});

describe("stream selection", () => {
  it("expands profiles and refuses unknown names", () => {
    expect(parseStreamSelection({ profile: "activitypub" })).toEqual(["ap.firehose", "ap.tombstones"]);
    expect(parseStreamSelection({ streams: "at.commit, canonical" })).toEqual(["at.commit", "canonical"]);
    expect(() => parseStreamSelection({ streams: "ap.delivery.plans.v1" })).toThrow(/Unknown stream/);
    expect(() => parseStreamSelection({ profile: "everything" })).toThrow(/Unknown profile/);
  });
});

describe("cursors and tokens", () => {
  it("round-trips positions and refuses anything else", () => {
    const cursor = encodeCursor({ "ap.firehose": "1766000000000-3", canonical: "1766000000001-0" });
    expect(decodeCursor(cursor)).toEqual({ "ap.firehose": "1766000000000-3", canonical: "1766000000001-0" });
    expect(decodeCursor("not a cursor")).toBeNull();
    expect(decodeCursor(Buffer.from(JSON.stringify({ v: 1, p: { "ap.secret": "1-0" } })).toString("base64url"))).toBeNull();
    expect(decodeCursor(Buffer.from(JSON.stringify({ v: 1, p: { "ap.firehose": "1-0 OR 1" } })).toString("base64url"))).toBeNull();
    expect(compareEntryIds("10-2", "9-9")).toBe(1);
    expect(compareEntryIds("10-2", "10-10")).toBe(-1);
  });

  it("knows a token's shape", () => {
    expect(looksLikeToken("pst_" + "a".repeat(43))).toBe(true);
    expect(looksLikeToken("pst_short")).toBe(false);
    expect(looksLikeToken("Bearer pst_" + "a".repeat(43))).toBe(false);
  });

  it("compresses records and reads them back", () => {
    const record = { eventId: "e", occurredAtMs: 1, schema: "s", payload: { text: "x".repeat(2_000) } };
    const { codec, data } = encodeRecord(record);
    expect(data.length).toBeLessThan(200);
    expect(decodeRecord(codec, data)).toEqual(record);
    expect(decodeRecord("brotli", data)).toBeNull();
  });
});
