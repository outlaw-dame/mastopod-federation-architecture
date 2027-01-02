import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanonicalActorRef } from "../canonical/CanonicalActorRef.js";
import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { CanonicalIntent, CanonicalPostCreateIntent } from "../canonical/CanonicalIntent.js";
import type { ProjectionContext, TranslationContext } from "../ports/ProtocolBridgePorts.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { AtprotoToCanonicalTranslator } from "../atproto/AtprotoToCanonicalTranslator.js";
import { buildCanonicalIntentId } from "../idempotency/CanonicalIntentIdBuilder.js";
import { CanonicalToActivityPubProjector } from "../projectors/CanonicalToActivityPubProjector.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import {
  ACTIVITYPODS_CONTENT_WARNING_FIELD,
  ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_BYTES,
  ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_LENGTH,
  AT_CONTENT_WARNING_MAX_BYTES,
  AT_RETAINED_SELF_LABEL_VALUES,
  AT_SELF_LABELS_MAX,
  BSKY_SELF_LABEL_VALUES,
  apSummaryFromSafety,
  atSelfLabelsField,
  boundAtContentWarningField,
  chooseAtSelfLabels,
  liftAtContentWarning,
  prependAtContentWarning,
} from "../canonical/CanonicalContentSafety.js";
import { GLOBAL_LABEL_DEFINITIONS } from "../../admin/moderation/app-labeler-definitions.js";

const translationContext: TranslationContext = {
  now: () => new Date("2026-12-22T10:00:00.000Z"),
  fetchLinkPreviews: false,
  resolveActorRef: async (ref: CanonicalActorRef) => ({
    canonicalAccountId: ref.canonicalAccountId ?? "acct:alice",
    did: ref.did ?? "did:plc:alice",
    activityPubActorUri: ref.activityPubActorUri ?? "https://example.com/users/alice",
    handle: ref.handle ?? "alice.example.com",
    webId: ref.webId ?? "https://example.com/alice/profile/card#me",
  }),
  resolveObjectRef: async (ref: CanonicalObjectRef) => ({
    canonicalObjectId: ref.canonicalObjectId,
    atUri: ref.atUri ?? null,
    cid: ref.cid ?? null,
    activityPubObjectId: ref.activityPubObjectId ?? null,
    canonicalUrl: ref.canonicalUrl ?? null,
  }),
};
const projectionContext: ProjectionContext = { ...translationContext, buildIntentId: buildCanonicalIntentId };

const BLOB_CID = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

function apCreate(object: Record<string, unknown>) {
  return {
    id: "https://example.com/activities/1",
    type: "Create",
    actor: "https://example.com/users/alice",
    to: ["https://www.w3.org/ns/activitystreams#Public"],
    object: {
      id: "https://example.com/notes/1",
      type: "Note",
      attributedTo: "https://example.com/users/alice",
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      content: "<p>Spoilers for the finale</p>",
      ...object,
    },
  };
}

function atCommit(record: Record<string, unknown>) {
  return {
    seq: 1,
    eventType: "#commit",
    did: "did:plc:bob",
    commit: {
      operation: "create",
      collection: "app.bsky.feed.post",
      rkey: "3kcw",
      cid: "bafy-post",
      record: { $type: "app.bsky.feed.post", createdAt: "2026-12-22T09:00:00.000Z", ...record },
    },
  };
}

async function translateAp(input: unknown): Promise<CanonicalPostCreateIntent> {
  const intent = await new ActivityPubToCanonicalTranslator().translate(input, translationContext);
  if (!intent || intent.kind !== "PostCreate") throw Error("expected PostCreate");
  return intent;
}

async function translateAt(input: unknown): Promise<CanonicalPostCreateIntent> {
  const intent = await new AtprotoToCanonicalTranslator().translate(input, translationContext);
  if (!intent || intent.kind !== "PostCreate") throw Error("expected PostCreate");
  return intent;
}

async function projectAt(intent: CanonicalIntent) {
  const projected = await new CanonicalToAtprotoProjector().project(intent, projectionContext);
  if (projected.kind !== "success") throw Error(`AT projection failed: ${JSON.stringify(projected)}`);
  const post = projected.commands.find((command) => command.collection === "app.bsky.feed.post");
  return { post: post!.record as Record<string, unknown>, projected };
}

async function projectAp(intent: CanonicalIntent) {
  const projected = await new CanonicalToActivityPubProjector().project(intent, projectionContext);
  if (projected.kind !== "success") throw Error(`AP projection failed: ${JSON.stringify(projected)}`);
  const command = projected.commands[0] as unknown as Record<string, unknown>;
  const activity = (command["activity"] ?? command["payload"] ?? command) as Record<string, unknown>;
  return { activity, object: activity["object"] as Record<string, unknown> };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("ActivityPub -> canonical content safety", () => {
  it("reads sensitive and a Note's summary as the content warning", async () => {
    const intent = await translateAp(apCreate({ sensitive: true, summary: "Finale <b>spoilers</b> &amp; more" }));
    expect(intent.content.contentSafety).toEqual({
      sensitive: true,
      contentWarning: "Finale spoilers & more",
      selfLabels: [],
    });
  });

  it("reads the Misskey/Pleroma nsfw alias", async () => {
    const intent = await translateAp(apCreate({ nsfw: true }));
    expect(intent.content.contentSafety).toEqual({ sensitive: true, contentWarning: null, selfLabels: [] });
  });

  it("keeps an Article's summary as its teaser, not a warning", async () => {
    const intent = await translateAp(apCreate({
      type: "Article", name: "Essay", summary: "An abstract", id: "https://example.com/articles/1",
    }));
    expect(intent.content.kind).toBe("article");
    expect(intent.content.summary).toBe("An abstract");
    expect(intent.content.contentSafety).toBeUndefined();
  });

  it("adds nothing for an ordinary note, so its intent id does not change", async () => {
    const intent = await translateAp(apCreate({}));
    expect(intent.content.contentSafety).toBeUndefined();
    expect("contentSafety" in intent.content).toBe(false);
  });

  it("is off with SIDECAR_CONTENT_SAFETY_TRANSLATION=off", async () => {
    vi.stubEnv("SIDECAR_CONTENT_SAFETY_TRANSLATION", "off");
    const intent = await translateAp(apCreate({ sensitive: true, summary: "cw" }));
    expect(intent.content.contentSafety).toBeUndefined();
  });
});

describe("ATProto -> canonical content safety", () => {
  it("reads self-labels and marks adult/graphic ones sensitive", async () => {
    const intent = await translateAt(atCommit({
      text: "A photo",
      labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "nudity" }] },
    }));
    expect(intent.content.contentSafety).toEqual({ sensitive: true, contentWarning: null, selfLabels: ["nudity"] });
  });

  it("lifts our fixed CW prefix and moves facets back", async () => {
    const text = "CW: spiders 🕷\n\nLook at #arachnids";
    const tagStart = Buffer.byteLength("CW: spiders 🕷\n\nLook at ", "utf8");
    const intent = await translateAt(atCommit({
      text,
      facets: [{
        index: { byteStart: tagStart, byteEnd: tagStart + "#arachnids".length },
        features: [{ $type: "app.bsky.richtext.facet#tag", tag: "arachnids" }],
      }],
    }));
    expect(intent.content.plaintext).toBe("Look at #arachnids");
    expect(intent.content.contentSafety?.contentWarning).toBe("spiders 🕷");
    const tag = intent.content.facets.find((facet) => facet.type === "tag");
    expect(tag && intent.content.plaintext.slice(tag.start, tag.end)).toBe("#arachnids");
  });

  it("does not guess a warning from other text", async () => {
    const intent = await translateAt(atCommit({ text: "My CW: none today\n\nreally" }));
    expect(intent.content.plaintext).toBe("My CW: none today\n\nreally");
    expect(intent.content.contentSafety).toBeUndefined();
    expect(liftAtContentWarning("CW: no blank line\nbody")).toBeNull();
    expect(liftAtContentWarning("CW: only a warning\n\n")).toBeNull();
  });

  it("refuses a prefix that does not match our own warning field", () => {
    expect(liftAtContentWarning("CW: one\n\nbody", "two")).toBeNull();
    expect(liftAtContentWarning("CW: one\n\nbody", "one")?.contentWarning).toBe("one");
  });
});

describe("canonical -> ATProto content safety", () => {
  it("prepends the warning, shifts facets by the prefix's UTF-8 length and keeps the field", async () => {
    const intent = await translateAp(apCreate({
      sensitive: true,
      summary: "Café spoilers",
      content: "<p>Ending #Finale</p>",
      tag: [{ type: "Hashtag", name: "#Finale" }],
    }));
    const { post } = await projectAt(intent);
    expect(post["text"]).toBe("CW: Café spoilers\n\nEnding #Finale");
    expect(post[ACTIVITYPODS_CONTENT_WARNING_FIELD]).toBe("Café spoilers");
    const facets = post["facets"] as Array<{ index: { byteStart: number; byteEnd: number } }>;
    const bytes = Buffer.from(post["text"] as string, "utf8");
    const tag = facets[0]!;
    expect(bytes.subarray(tag.index.byteStart, tag.index.byteEnd).toString("utf8")).toBe("#Finale");
    // Sensitive text with no media: the warning is the fold, no label.
    expect(post["labels"]).toBeUndefined();
  });

  it("labels sensitive media graphic-media when no better hint exists", async () => {
    const intent = await translateAp(apCreate({
      sensitive: true,
      attachment: [{ type: "Image", mediaType: "image/jpeg", url: "https://example.com/a.jpg" }],
    }));
    intent.content.attachments = intent.content.attachments.map((attachment) => ({
      ...attachment, blobCid: BLOB_CID, byteSize: 1000,
    }));
    const { post } = await projectAt(intent);
    expect(post["embed"]).toBeTruthy();
    expect(post["labels"]).toEqual({
      $type: "com.atproto.label.defs#selfLabels",
      values: [{ val: "graphic-media" }],
    });
  });

  it("labels media the gateway attaches later (no blob yet) the same way", async () => {
    const intent = await translateAp(apCreate({
      sensitive: true,
      attachment: [{ type: "Image", mediaType: "image/jpeg", url: "https://example.com/b.jpg" }],
    }));
    const { post } = await projectAt(intent);
    expect(post["labels"]).toEqual({ $type: "com.atproto.label.defs#selfLabels", values: [{ val: "graphic-media" }] });
  });

  it("writes explicit self-labels as they are", () => {
    expect(chooseAtSelfLabels({ sensitive: true, contentWarning: null, selfLabels: ["nudity"] }, true)).toEqual(["nudity"]);
    expect(chooseAtSelfLabels({ sensitive: true, contentWarning: "cw", selfLabels: [] }, false)).toEqual([]);
    expect(chooseAtSelfLabels({ sensitive: false, contentWarning: "cw", selfLabels: [] }, true)).toEqual([]);
  });

  it("keeps the whole text within 300 graphemes, cutting the post and dropping facets past the cut", () => {
    const body = `${"é".repeat(310)} #late`;
    const late = Buffer.byteLength("é".repeat(310) + " ", "utf8");
    const early = { index: { byteStart: 0, byteEnd: Buffer.byteLength("éé", "utf8") }, features: [{ $type: "x", tag: "a" }] };
    const lateFacet = { index: { byteStart: late, byteEnd: late + 5 }, features: [{ $type: "x", tag: "late" }] };
    const result = prependAtContentWarning(body, [early, lateFacet], "long");
    const segments = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(result.text));
    expect(segments.length).toBe(300);
    expect(result.text.startsWith("CW: long\n\n")).toBe(true);
    expect(result.text.endsWith("…")).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.facets).toHaveLength(1);
    const prefixBytes = Buffer.byteLength("CW: long\n\n", "utf8");
    expect(result.facets[0]!.index).toEqual({ byteStart: prefixBytes, byteEnd: prefixBytes + early.index.byteEnd });
  });

  it("caps a very long warning at 100 graphemes in the text", () => {
    const result = prependAtContentWarning("body", [], "w".repeat(500));
    expect(result.text).toBe(`CW: ${"w".repeat(100)}\n\nbody`);
  });

  it("caps the warning by bytes too, so wide graphemes still leave a post within 3000 bytes", () => {
    // A skin-toned family emoji is one grapheme of 35 bytes: 100 of them are 3500 bytes.
    const family = "\u{1F468}\u{1F3FD}\u200D\u{1F469}\u{1F3FD}\u200D\u{1F467}\u{1F3FD}\u200D\u{1F466}\u{1F3FD}";
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    expect(Array.from(segmenter.segment(family))).toHaveLength(1);
    const warning = family.repeat(100);
    const body = `${"b".repeat(2900)} #tag`;
    const tagStart = Buffer.byteLength("b".repeat(2900) + " ", "utf8");
    const early = { index: { byteStart: 0, byteEnd: 3 }, features: [{ $type: "x", tag: "b" }] };
    const late = { index: { byteStart: tagStart, byteEnd: tagStart + 4 }, features: [{ $type: "x", tag: "tag" }] };
    const result = prependAtContentWarning(body, [early, late], warning);
    const lift = liftAtContentWarning(result.text, warning);
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(3000);
    expect(Array.from(segmenter.segment(result.text)).length).toBeLessThanOrEqual(300);
    expect(result.truncated).toBe(true);
    expect(result.text.endsWith("…")).toBe(true);
    const prefix = result.text.slice(0, result.text.indexOf("\n\n") + 2);
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    expect(prefixBytes - Buffer.byteLength("CW: \n\n", "utf8")).toBeLessThanOrEqual(AT_CONTENT_WARNING_MAX_BYTES);
    expect(prefix.startsWith(`CW: ${family}`)).toBe(true);
    // The early facet still points at the same words; the late one fell past the cut.
    expect(result.facets).toEqual([{ ...early, index: { byteStart: prefixBytes, byteEnd: prefixBytes + 3 } }]);
    expect(Buffer.from(result.text, "utf8").subarray(prefixBytes, prefixBytes + 3).toString("utf8")).toBe("bbb");
    // The byte-capped line still matches our own warning field, so it lifts back whole.
    expect(lift?.contentWarning).toBe(warning);
    expect(lift?.removedBytes).toBe(prefixBytes);
  });

  it("leaves an article's teaser text alone", async () => {
    const intent = await translateAp(apCreate({
      type: "Article", id: "https://example.com/articles/2", name: "Essay", summary: "Teaser",
      sensitive: true, url: "https://example.com/articles/2",
    }));
    const { post } = await projectAt(intent);
    expect(String(post["text"]).startsWith("CW:")).toBe(false);
  });
});

describe("canonical -> ActivityPub content safety", () => {
  it("sets sensitive and a summary naming the self-labels when there is no warning", async () => {
    const intent = await translateAt(atCommit({
      text: "A photo",
      labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "nudity" }, { val: "graphic-media" }] },
    }));
    const { activity, object } = await projectAp(intent);
    expect(object["sensitive"]).toBe(true);
    expect(object["summary"]).toBe("Adult content (nudity); Graphic media");
    expect(JSON.stringify(activity["@context"])).toContain("as:sensitive");
  });

  it("names single labels in short form", () => {
    expect(apSummaryFromSafety({ sensitive: true, contentWarning: null, selfLabels: ["graphic-media"] })).toBe("Graphic media");
    expect(apSummaryFromSafety({ sensitive: true, contentWarning: null, selfLabels: ["porn"] })).toBe("Adult content (porn)");
  });

  it("round-trips a content warning AP -> AT -> AP", async () => {
    const apIntent = await translateAp(apCreate({ sensitive: true, summary: "Finale spoilers", content: "<p>It was a dream</p>" }));
    const { post } = await projectAt(apIntent);
    const atIntent = await translateAt(atCommit(post));
    expect(atIntent.content.plaintext).toBe("It was a dream");
    expect(atIntent.content.contentSafety?.contentWarning).toBe("Finale spoilers");
    const { object } = await projectAp(atIntent);
    expect(object["summary"]).toBe("Finale spoilers");
    expect(String(object["content"])).not.toContain("CW:");
    expect(String(object["content"])).toContain("It was a dream");
  });

  it("does not mark an ordinary post", async () => {
    const intent = await translateAt(atCommit({ text: "hello" }));
    const { activity, object } = await projectAp(intent);
    expect(object["sensitive"]).toBeUndefined();
    expect(object["summary"]).toBeUndefined();
    expect(JSON.stringify(activity["@context"])).not.toContain("as:sensitive");
  });
});

describe("ATProto record bounds for content-safety fields", () => {
  // A skin-toned family emoji: one grapheme, 19 UTF-16 units, 35 UTF-8 bytes.
  const family = "\u{1F468}\u{1F3FD}\u200D\u{1F469}\u{1F3FD}\u200D\u{1F467}\u{1F3FD}\u200D\u{1F466}\u{1F3FD}";
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

  it("caps our warning field by UTF-16 length and bytes on a grapheme boundary", () => {
    const bounded = boundAtContentWarningField(family.repeat(300))!;
    expect(bounded.length).toBeLessThanOrEqual(ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_LENGTH);
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_BYTES);
    expect(Array.from(segmenter.segment(bounded)).every((part) => part.segment === family)).toBe(true);
    const bytesBound = boundAtContentWarningField("€".repeat(4000))!; // 3 bytes, 1 unit each
    expect(Buffer.byteLength(bytesBound, "utf8")).toBeLessThanOrEqual(ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_BYTES);
    expect(boundAtContentWarningField("short")).toBe("short");
    expect(boundAtContentWarningField("   ")).toBeNull();
    expect(boundAtContentWarningField(42)).toBeNull();
  });

  it("emits a long multi-codepoint warning that our own translator reads back", async () => {
    const warning = family.repeat(300); // 300 graphemes, 5700 UTF-16 units
    const intent = await translateAp(apCreate({ sensitive: true, summary: warning }));
    expect(intent.content.contentSafety?.contentWarning).toBe(warning);
    const { post } = await projectAt(intent);
    const field = post[ACTIVITYPODS_CONTENT_WARNING_FIELD] as string;
    expect(field.length).toBeLessThanOrEqual(ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_LENGTH);
    expect(Buffer.byteLength(field, "utf8")).toBeLessThanOrEqual(ACTIVITYPODS_CONTENT_WARNING_FIELD_MAX_BYTES);
    expect(warning.startsWith(field)).toBe(true);
    const back = await translateAt(atCommit(post));
    expect(back.content.plaintext).toBe("Spoilers for the finale");
    expect(back.content.contentSafety?.contentWarning).toBe(field);
  });

  it("reads a post whose warning field from another server is oversized or not a string", async () => {
    // The text line is the field's first 100 graphemes, as our projector writes it.
    const huge = await translateAt(atCommit({
      text: `CW: big ${"x".repeat(96)}\n\nbody`,
      [ACTIVITYPODS_CONTENT_WARNING_FIELD]: `big ${"x".repeat(20000)}`,
    }));
    expect(huge.content.plaintext).toBe("body");
    expect(huge.content.contentSafety?.contentWarning?.startsWith("big xxx")).toBe(true);
    const odd = await translateAt(atCommit({ text: "CW: odd\n\nbody", [ACTIVITYPODS_CONTENT_WARNING_FIELD]: { not: "a string" } }));
    expect(odd.content.plaintext).toBe("body");
    expect(odd.content.contentSafety?.contentWarning).toBe("odd");
  });

  it("retains every self-applicable global label, as the global definitions list them", () => {
    const selfApplicable = GLOBAL_LABEL_DEFINITIONS.filter((d) => d.selfApplicable).map((d) => d.identifier);
    expect([...AT_RETAINED_SELF_LABEL_VALUES].sort()).toEqual([...selfApplicable].sort());
    expect(AT_RETAINED_SELF_LABEL_VALUES).toContain("!no-unauthenticated");
    for (const value of BSKY_SELF_LABEL_VALUES) expect(AT_RETAINED_SELF_LABEL_VALUES).toContain(value);
    expect(AT_RETAINED_SELF_LABEL_VALUES).not.toContain("!hide");
    expect(AT_RETAINED_SELF_LABEL_VALUES).not.toContain("!warn");
  });

  it("writes at most 10 self-labels, the ones Bluesky honours first", async () => {
    const custom = Array.from({ length: 12 }, (_, i) => `custom-${i}`);
    const field = atSelfLabelsField([...custom, "nudity"]) as { values: Array<{ val: string }> };
    expect(field.values).toHaveLength(AT_SELF_LABELS_MAX);
    expect(field.values[0]).toEqual({ val: "nudity" });
    expect(chooseAtSelfLabels({ sensitive: true, contentWarning: null, selfLabels: [...custom, "porn"] }, true))
      .toHaveLength(AT_SELF_LABELS_MAX);
    // The logged-out restriction is never the one cut for a custom value.
    const restricted = atSelfLabelsField([...custom, "!no-unauthenticated"]) as { values: Array<{ val: string }> };
    expect(restricted.values).toHaveLength(AT_SELF_LABELS_MAX);
    expect(restricted.values[0]).toEqual({ val: "!no-unauthenticated" });
    expect(chooseAtSelfLabels({ sensitive: true, contentWarning: null, selfLabels: [...custom, "!no-unauthenticated", "porn"] }, true)
      .slice(0, 2)).toEqual(["!no-unauthenticated", "porn"]);
    // A record from elsewhere with more than 10 is still read, not rejected.
    const many = await translateAt(atCommit({
      text: "labelled",
      labels: { $type: "com.atproto.label.defs#selfLabels", values: [...custom, "nudity"].map((val) => ({ val })) },
    }));
    expect(many.content.contentSafety?.selfLabels).toContain("nudity");
    expect(many.content.contentSafety?.sensitive).toBe(true);
  });
});

describe("content warnings are plain text, read as HTML only from an ActivityPub summary", () => {
  const plainWarnings = ["<spoiler>", "&lt;b&gt;", "a < b > c"];

  it.each(plainWarnings)("keeps %s lifted from ATProto text, and AT -> AP -> AT gives it back", async (warning) => {
    const atIntent = await translateAt(atCommit({ text: `CW: ${warning}\n\nsecret ending` }));
    expect(atIntent.content.plaintext).toBe("secret ending");
    expect(atIntent.content.contentSafety?.contentWarning).toBe(warning);

    const { object } = await projectAp(atIntent);
    expect(object["sensitive"]).toBe(true);
    expect(typeof object["summary"]).toBe("string");
    expect(String(object["content"])).not.toContain("CW:");

    const apIntent = await translateAp(apCreate({
      sensitive: object["sensitive"],
      summary: object["summary"],
      content: "<p>secret ending</p>",
    }));
    expect(apIntent.content.contentSafety?.contentWarning).toBe(warning);
    const { post } = await projectAt(apIntent);
    expect(post["text"]).toBe(`CW: ${warning}\n\nsecret ending`);
    expect(post[ACTIVITYPODS_CONTENT_WARNING_FIELD]).toBe(warning);
  });

  it("keeps the warning from our own field as plain text", async () => {
    const intent = await translateAt(atCommit({
      text: "CW: <spoiler>\n\nsecret ending",
      [ACTIVITYPODS_CONTENT_WARNING_FIELD]: "<spoiler>",
    }));
    expect(intent.content.contentSafety?.contentWarning).toBe("<spoiler>");
  });

  it("escapes only what an HTML reader would take as markup in the AP summary", () => {
    const summary = (contentWarning: string) => apSummaryFromSafety({ sensitive: false, contentWarning, selfLabels: [] });
    expect(summary("<spoiler>")).toBe("&lt;spoiler>");
    expect(summary("&lt;b&gt;")).toBe("&amp;lt;b&amp;gt;");
    expect(summary("a < b > c")).toBe("a < b > c");
    expect(summary("Tom & Jerry")).toBe("Tom & Jerry");
  });

  it.each([
    ["<spoiler>", "<spoiler>"],
    ["&lt;b&gt;", "<b>"],
    ["a < b > c", "a < b > c"],
    ["a &lt; b &gt; c", "a < b > c"],
    ["<p>Finale <b>spoilers</b></p>", "Finale spoilers"],
  ])("reads the AP summary %s as the plain text %s, then writes that to ATProto", async (summary, warning) => {
    const apIntent = await translateAp(apCreate({ summary, content: "<p>secret ending</p>" }));
    expect(apIntent.content.contentSafety?.contentWarning).toBe(warning);
    const { post } = await projectAt(apIntent);
    expect(post["text"]).toBe(`CW: ${warning}\n\nsecret ending`);
    const back = await translateAt(atCommit(post));
    expect(back.content.contentSafety?.contentWarning).toBe(warning);
  });

  it("still folds the post when a stated warning normalises to nothing", async () => {
    const fromAt = await translateAt(atCommit({ text: "CW: \u202E\n\nsecret ending" }));
    expect(fromAt.content.contentSafety).toEqual({ sensitive: true, contentWarning: null, selfLabels: [] });
    const { object } = await projectAp(fromAt);
    expect(object["sensitive"]).toBe(true);

    const fromAp = await translateAp(apCreate({ summary: "<p>\u202E</p>" }));
    expect(fromAp.content.contentSafety?.sensitive).toBe(true);
    expect(fromAp.content.contentSafety?.contentWarning).toBeNull();
  });

  it("adds nothing for an empty summary", async () => {
    const intent = await translateAp(apCreate({ summary: "<p></p>" }));
    expect(intent.content.contentSafety).toBeUndefined();
  });
});

describe("every mix of files, alt text, a sensitive mark and a content warning", () => {
  const file = (type: string, mediaType: string, url: string) => ({ type, mediaType, url });
  const picture = file("Image", "image/png", "https://pod.example/1.png");
  const video = file("Video", "video/mp4", "https://pod.example/1.mp4");
  const sound = file("Audio", "audio/ogg", "https://pod.example/1.ogg");
  const gif = file("Image", "image/gif", "https://static.klipy.com/ii/1/cat.gif");
  /** What Bluesky gets: which files the write gateway attaches, or the link to the GIF. */
  const mixes: Array<[string, ReturnType<typeof file>[], string[] | "gif"]> = [
    ["a picture", [picture], ["image/png"]],
    ["ten pictures", Array.from({ length: 10 }, (_, index) => ({ ...picture, url: `https://pod.example/${index}.png` })), Array(10).fill("image/png")],
    ["a video", [video], ["video/mp4"]],
    ["pictures, videos and sound", [picture, video, sound, { ...video, url: "https://pod.example/2.mp4" }], ["video/mp4"]],
    ["GIFs from the library", [gif, { ...gif, url: "https://static.klipy.com/ii/2/dog.gif" }], "gif"],
    ["a GIF beside pictures", [picture, gif], "gif"],
    ["sound", [sound], []],
  ];
  const cases = mixes.flatMap(([name, files, expected]) => [true, false].flatMap((alt) => [true, false].flatMap((sensitive) => [true, false].map((warned) =>
    ({ name, files, expected, alt, sensitive, warned })))));

  it.each(cases)("$name: alt $alt, sensitive $sensitive, warning $warned", async ({ files, expected, alt, sensitive, warned }) => {
    const intent = await translateAp(apCreate({
      sensitive, ...(warned ? { summary: "Loud" } : {}),
      attachment: files.map((entry, index) => ({ ...entry, ...(alt ? { name: `File ${index + 1}` } : {}) })),
    }));
    const { post, projected } = await projectAt(intent);
    const hints = projected.commands[0]!.attachmentMediaHints ?? [];
    if (expected === "gif") {
      const place = files.findIndex((entry) => entry.mediaType === "image/gif") + 1;
      expect(hints).toEqual([]);
      expect(post["embed"]).toEqual({ $type: "app.bsky.embed.external", external: { uri: files[place - 1]!.url, title: alt ? `File ${place}` : "GIF", description: alt ? `Alt: File ${place}` : "" } });
    } else {
      expect(hints.map((hint) => hint.mediaType)).toEqual(expected);
      expect(hints.every((hint) => alt ? /^File \d+$/.test(hint.alt ?? "") : !hint.alt)).toBe(true);
    }
    expect(String(post["text"]).startsWith("CW: Loud\n\n")).toBe(warned);
    // Bluesky has no sound, so there is nothing to blur in a post with only that.
    const blurred = sensitive && expected.length > 0;
    expect(post["labels"]).toEqual(blurred ? { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "graphic-media" }] } : undefined);
  });
});
