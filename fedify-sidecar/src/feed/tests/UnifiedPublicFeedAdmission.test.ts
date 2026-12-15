import { describe, expect, it, vi } from "vitest";
import { buildActivityEnvelope, buildCanonicalEnvelope } from "../FeedStreamKafkaConsumer.js";
import { decodeBrokerObservationPosition, encodeBrokerObservationPosition } from "../BrokerObservationPosition.js";
import { Fep3ab2TopicRouter } from "../../fep3ab2/Fep3ab2TopicRouter.js";
import { buildPublicUnifiedEnvelope, translatePublicStream2Envelope } from "../UnifiedFeedBridge.js";
import { ActivityPubToCanonicalTranslator } from "../../protocol-bridge/activitypub/ActivityPubToCanonicalTranslator.js";
import type { TranslationContext } from "../../protocol-bridge/ports/ProtocolBridgePorts.js";

const time = "2026-12-12T00:00:00.000Z";
const actor = "https://remote.example/users/alice";
const objectId = "https://remote.example/posts/1";
const publicAudience = "https://www.w3.org/ns/activitystreams#Public";
const base = {
  canonicalIntentId: "canonical-event", kind: "PostCreate", sourceProtocol: "atproto", sourceEventId: "source-event",
  visibility: "public", actor: { did: "did:plc:abcdefghijklmnopqrstuvwx" },
  object: { atUri: "at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.feed.post/one" },
  createdAt: time, observedAt: time, timestamp: 1797033600000,
};
const context: TranslationContext = {
  fetchLinkPreviews: false,
  resolveActorRef: async ref => ref,
  resolveObjectRef: async ref => ref,
};
function activity(to: string[], cc: string[] = []) {
  return { type: "Create", id: objectId + "/activity", actor, published: time, to, cc,
    object: { type: "Note", id: objectId, attributedTo: actor, content: "public fixture", published: time, to, cc } };
}
describe("unified public feed admission", () => {
  it("admits explicit public canonical AP and AT content and lifecycle events", () => {
    for (const sourceProtocol of ["activitypub", "atproto"]) {
      for (const kind of ["PostCreate", "PostEdit", "PostDelete", "PollCreate", "PollDelete"]) {
        const event = { ...base, sourceProtocol, kind };
        expect(buildPublicUnifiedEnvelope(event, 1, "7")).toMatchObject({
          stream: "unified", eventId: base.canonicalIntentId, schema: "canonical.intent.v1", payload: event,
        });
      }
    }
  });
  it("denies nonpublic or unclassified events and non-content intents even if marked public", () => {
    for (const visibility of ["unlisted", "followers", "direct", "unknown", undefined]) {
      expect(buildPublicUnifiedEnvelope({ ...base, visibility }, 0, "0")).toBeNull();
    }
    for (const kind of ["DirectMessage", "ReportCreate", "PollVoteAdd", "FollowAdd", "AccountState", "FutureKind"]) {
      expect(buildPublicUnifiedEnvelope({ ...base, kind }, 0, "0")).toBeNull();
    }
    for (const input of [null, [], {}, { ...base, createdAt: "invalid" }, { ...base, report: {} }, { ...base, extra: true }]) {
      expect(buildPublicUnifiedEnvelope(input, 0, "0")).toBeNull();
    }
  });
  it("uses the real AP translator and refuses unlisted, private and provider-excluded remote content", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const translate = (event: unknown) => translatePublicStream2Envelope(event, 0, "1", translator, context);
    const accepted = await translate({ activity: activity([publicAudience]), meta: { visibility: "public", isPublicActivity: true } });
    expect(accepted).toMatchObject({ stream: "unified", payload: { kind: "PostCreate", visibility: "public", sourceProtocol: "activitypub" } });
    for (const event of [
      null, { activity: null }, { activity: activity([actor], [publicAudience]) },
      { activity: activity([actor]) }, { activity: activity([publicAudience]), meta: { visibility: "unlisted" } },
      { activity: activity([publicAudience]), meta: { isPublicActivity: false } },
      { activity: activity([publicAudience]), meta: { isPublicIndexable: false } },
    ]) expect(await translate(event)).toBeNull();
  });
});

describe("canonical aggregation client projection", () => {
  it("reuses one admission policy for canonical and unified public observation", () => {
    expect(buildCanonicalEnvelope(0, "1", base)).toMatchObject({
      stream: "canonical", eventId: base.canonicalIntentId, payload: base,
    });
    for (const event of [{ ...base, visibility: "direct" }, { ...base, visibility: "followers" },
      { ...base, visibility: "unlisted" }, { ...base, visibility: undefined },
      { ...base, kind: "ReportCreate" }, { ...base, kind: "DirectMessage" },
      { ...base, sourceProtocol: "unknown" }, null, []]) {
      expect(buildCanonicalEnvelope(0, "1", event)).toBeNull();
      expect(buildPublicUnifiedEnvelope(event, 0, "1")).toBeNull();
    }
  });

  it("preserves public canonical aliases and prevents restricted events at the public router boundary", () => {
    const publish = vi.fn();
    const router = new Fep3ab2TopicRouter({ publish });
    const publicEvent = { ...base, sourceProtocol: "activitypub",
      actor: { apUri: actor }, object: { apUri: objectId } };
    const envelope = buildCanonicalEnvelope(0, "1", publicEvent)!;
    router.handleStreamEnvelope(envelope);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ topic: "feeds/public/canonical" }));
    publish.mockClear();
    for (const stream of ["canonical", "unified"] as const) {
      for (const payload of [{ ...publicEvent, visibility: "followers" },
        { ...publicEvent, visibility: "direct" }, { ...publicEvent, kind: "ReportCreate" },
        { ...publicEvent, canonicalIntentId: "wrong-event" }]) {
        router.handleStreamEnvelope({ ...envelope, stream, payload });
      }
    }
    expect(publish).not.toHaveBeenCalled();
    const unified = buildPublicUnifiedEnvelope(publicEvent, 0, "2")!;
    router.handleStreamEnvelope(unified);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ topic: "feeds/public/unified" }));
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ topic: "feeds/global" }));
  });
});


describe("unified observation source positions", () => {
  it("preserves source provenance at identical partition and offset", async () => {
    const translator = new ActivityPubToCanonicalTranslator();
    const canonical = buildPublicUnifiedEnvelope(base, 1, "42")!;
    const stream2 = await translatePublicStream2Envelope(
      { activity: activity([publicAudience]), meta: { visibility: "public", isPublicActivity: true } },
      1, "42", translator, context);
    expect(stream2).not.toBeNull();
    expect(canonical.cursor).not.toBe(stream2!.cursor);
    const decode = (cursor: string) => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    expect(decode(canonical.cursor)).toEqual({ v: 2, s: "canonical", p: 1, o: "42" });
    expect(decode(stream2!.cursor)).toEqual({ v: 2, s: "stream2", p: 1, o: "42" });
    expect(buildPublicUnifiedEnvelope(base, 1, "42")?.cursor).toBe(canonical.cursor);
    expect(buildPublicUnifiedEnvelope(base, 1, "9223372036854775807")).not.toBeNull();
  });
  it("rejects invalid position metadata before remote translation", async () => {
    const translator = { translate: vi.fn() };
    for (const [partition, offset] of [[-1, "0"], [0.5, "0"], [0, "-1"], [0, "01"], [0, "9223372036854775808"], [0, "invalid"]] as const) {
      expect(buildPublicUnifiedEnvelope(base, partition, offset)).toBeNull();
      expect(await translatePublicStream2Envelope({ activity: activity([publicAudience]) }, partition, offset, translator, context)).toBeNull();
    }
    expect(translator.translate).not.toHaveBeenCalled();
  });
});

describe("shared unified relay observation", () => {
  const relay = "https://relay.example/actor";
  const post = activity([publicAudience]).object;
  const transport = { type: "Announce", id: "https://relay.example/activities/1",
    actor: relay, object: post, to: [publicAudience] };
  const evidence = { relayActorUri: relay, objectId, authorUri: actor, hydratedAt: Date.parse(time) };
  const frame = { activity: transport, actorUri: relay,
    meta: { visibility: "public", isPublicActivity: true, relayHydration: evidence } };
  const translate = (event: unknown) => translatePublicStream2Envelope(event, 0, "1",
    new ActivityPubToCanonicalTranslator(), context);

  it("observes the verified author post instead of counting relay transport as a share", async () => {
    const result = await translate(frame);
    expect(result).toMatchObject({ stream: "unified", schema: "canonical.intent.v1",
      payload: { kind: "PostCreate", sourceProtocol: "activitypub", visibility: "public",
        actor: { activityPubActorUri: actor }, object: { activityPubObjectId: objectId },
        content: { plaintext: "public fixture" } } });
    expect(transport.type).toBe("Announce");
    const secondRelay = "https://another-relay.example/actor";
    const duplicate = await translate({ ...frame, actorUri: secondRelay,
      activity: { ...transport, id: "https://another-relay.example/activities/2", actor: secondRelay },
      meta: { ...frame.meta, relayHydration: { ...evidence, relayActorUri: secondRelay } } });
    expect(duplicate?.eventId).toBe(result?.eventId);
  });

  it("observes native Article and Page subjects as long-form without mutating relay input", async () => {
    for (const type of ["Article", "Page", ["Document", "Article"]]) {
      const body = { ...post, type, name: "Long-form fixture" };
      const result = await translate({ ...frame, activity: { ...transport, actor: { id: relay }, object: body } });
      expect(result).toMatchObject({ payload: { kind: "PostCreate", content: { kind: "article", title: "Long-form fixture" } } });
      expect(body.type).toEqual(type);
    }
  });

  it("keeps a genuine public user Announce on the native share path", async () => {
    const booster = "https://remote.example/users/bob";
    const result = await translate({ activity: { ...transport, actor: booster, object: objectId },
      actorUri: booster, meta: { visibility: "public", isPublicActivity: true } });
    expect(result).toMatchObject({ payload: { kind: "ShareAdd", actor: { activityPubActorUri: booster } } });
  });

  it("rejects inconsistent relay evidence and nonpublic subjects without a fallback share", async () => {
    for (const event of [
      { ...frame, actorUri: actor },
      { ...frame, meta: { ...frame.meta, relayHydration: { ...evidence, authorUri: relay } } },
      { ...frame, meta: { ...frame.meta, relayHydration: { ...evidence, objectId: objectId + "/other" } } },
      { ...frame, activity: { ...transport, object: { ...post, to: [actor], cc: [] } } },
      { ...frame, activity: { ...transport, object: { ...post, to: [actor], cc: [publicAudience] } } },
      { ...frame, meta: { ...frame.meta, relayHydration: null } },
    ]) expect(await translate(event)).toBeNull();
  });
});

describe("shared broker observation positions", () => {
  it("uses identical source-qualified positions in both bridge paths", () => {
    const canonical = buildCanonicalEnvelope(1, "9223372036854775807", base)!;
    const unified = buildPublicUnifiedEnvelope(base, 1, "9223372036854775807")!;
    expect(canonical.cursor).toBe(unified.cursor);
    expect(decodeBrokerObservationPosition(canonical.cursor)).toEqual({
      v: 2, s: "canonical", p: 1, o: "9223372036854775807",
    });
    const ap = buildActivityEnvelope("stream2", 1, "9223372036854775807",
      { activity: activity([publicAudience]), receivedAt: Date.parse(time) })!;
    expect(decodeBrokerObservationPosition(ap.cursor)).toEqual({ v: 2, s: "stream2", p: 1, o: "9223372036854775807" });
    expect(ap.cursor).not.toBe(canonical.cursor);
  });

  it("rejects malformed, legacy and noncanonical observation positions", () => {
    const valid = encodeBrokerObservationPosition("stream1", 0, "0")!;
    for (const raw of [valid + "=", "", "not-json", Buffer.from(JSON.stringify({p:0,o:"0"})).toString("base64url"),
      Buffer.from(JSON.stringify({v:2,s:"stream1",p:0,o:"0",extra:true})).toString("base64url")]) {
      expect(decodeBrokerObservationPosition(raw)).toBeNull();
    }
    expect(buildCanonicalEnvelope(0, "9223372036854775808", base)).toBeNull();
  });

  it("does not create observations with invented timestamps or malformed upstream data", () => {
    const valid = { activity: activity([publicAudience]), receivedAt: Date.parse(time) };
    expect(buildActivityEnvelope("stream1", 0, "1", valid)?.occurredAt).toBe(time);
    for (const raw of [null, [], {}, { activity: null }, { activity: { id: objectId } },
      { ...valid, streamTimestamp: Infinity }, { ...valid, streamTimestamp: "invalid" },
      { ...valid, activity: { id: "" } }]) {
      expect(buildActivityEnvelope("stream1", 0, "1", raw)).toBeNull();
    }
  });
});
