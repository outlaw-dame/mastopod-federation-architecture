import { describe, expect, it } from "vitest";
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
