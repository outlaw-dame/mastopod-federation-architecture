import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import type { CanonicalFacet } from "../canonical/CanonicalContent.js";
import { ActivityPubToCanonicalTranslator } from "../activitypub/ActivityPubToCanonicalTranslator.js";
import { buildCanonicalIntentId } from "../idempotency/CanonicalIntentIdBuilder.js";
import type { ProjectionContext } from "../ports/ProtocolBridgePorts.js";
import { buildArticleTeaser, fitAtPostText } from "../projectors/atproto/post-shared.js";
import { CanonicalToAtprotoProjector } from "../projectors/CanonicalToAtprotoProjector.js";
import { canonicalFacetsToAtFacets } from "../text/CanonicalTextToAtFacets.js";

const graphemes = (text: string) => [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)].length;
const link = (text: string, url: string): CanonicalFacet => ({ type: "link", url, start: text.indexOf(url), end: text.indexOf(url) + url.length });

describe("fitAtPostText", () => {
  it("leaves a post of 300 graphemes alone, however many units they take", () => {
    const text = "👨‍👩‍👧‍👦".repeat(100) + "a".repeat(200);
    const warnings: never[] = [];
    expect(fitAtPostText(text, [], warnings)).toEqual({ text, facets: [] });
    expect(warnings).toEqual([]);
  });

  it("shortens a longer one between two words and says so", () => {
    const warnings: Array<{ code: string }> = [];
    const { text } = fitAtPostText("word ".repeat(90), [], warnings as never);
    expect(graphemes(text)).toBeLessThanOrEqual(300);
    expect(text.endsWith("word…")).toBe(true);
    expect(warnings.map(({ code }) => code)).toEqual(["AT_TEXT_TRUNCATED"]);
  });

  it("keeps whole links and leaves out one the cut runs through", () => {
    const first = "https://example.org/first";
    const second = `https://example.org/${"x".repeat(60)}`;
    const typed = `See ${first} ${"word ".repeat(48)}${second} more words after it`;
    const { text, facets } = fitAtPostText(typed, [link(typed, first), link(typed, second)], []);
    expect(facets).toEqual([link(typed, first)]);
    expect(text).not.toContain("example.org/x");
  });

  it("stays within 3000 bytes", () => {
    expect(Buffer.byteLength(fitAtPostText("👨‍👩‍👧‍👦".repeat(290), [], []).text, "utf8")).toBeLessThanOrEqual(3000);
  });
});

it("leaves an article's address whole within 300 graphemes", () => {
  const uri = `https://example.org/${"a".repeat(90)}`;
  const teaser = buildArticleTeaser({ content: { title: "T".repeat(400), plaintext: "", linkPreview: { uri } }, object: {} } as never);
  expect(teaser.endsWith(uri)).toBe(true);
  expect(graphemes(teaser)).toBeLessThanOrEqual(300);
});

it("mentions someone who is only on Bluesky, and leaves other links to profiles alone", () => {
  const text = "Hi @carol.bsky.social, see her page";
  const url = "https://bsky.app/profile/did:plc:carol";
  const facets = canonicalFacetsToAtFacets(text, [{ type: "link", url, start: 3, end: 21 }, { type: "link", url, start: 31, end: 35 }]);
  expect(facets.map(({ features }) => features[0])).toEqual([
    { $type: "app.bsky.richtext.facet#mention", did: "did:plc:carol" },
    { $type: "app.bsky.richtext.facet#link", uri: url },
  ]);
});

it("a long note with a warning, as the Pod publishes it, fits a Bluesky post", async () => {
  const context = {
    now: () => new Date("2026-12-25T06:00:00.000Z"),
    fetchLinkPreviews: false,
    resolveActorRef: async (ref: object) => ({ ...ref, did: "did:plc:fay" }),
    resolveObjectRef: async (ref: object) => ref,
    buildIntentId: buildCanonicalIntentId,
  } as unknown as ProjectionContext;
  const actor = "https://pods.example/fay";
  const intent = await new ActivityPubToCanonicalTranslator().translate({
    id: `${actor}/data/1#create`, type: "Create", actor, to: ["https://www.w3.org/ns/activitystreams#Public"],
    object: {
      id: `${actor}/data/1`, type: "Note", attributedTo: actor, to: ["https://www.w3.org/ns/activitystreams#Public"],
      published: "2026-12-25T06:00:00.000Z", summary: "Long", sensitive: true,
      content: `<p>First &lt;line&gt;</p><p>${"word ".repeat(80)}</p>`,
    },
  }, context);
  const result = await new CanonicalToAtprotoProjector().project(intent!, context);
  if (result.kind !== "success") throw new Error(result.kind);
  const { record } = result.commands[0] as unknown as { record: { text: string } };
  expect(record.text.startsWith("CW: Long\n\nFirst <line>\n\nword")).toBe(true);
  expect(graphemes(record.text)).toBeLessThanOrEqual(300);
});
