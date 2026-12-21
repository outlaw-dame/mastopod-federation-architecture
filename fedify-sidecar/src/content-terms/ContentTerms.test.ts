import { describe, expect, it } from "vitest";
import { ContentTermFilter, activityPubTermFields, atprotoTermFields, resolveContentTermConfig } from "./ContentTermFilter.js";
import { CONTENT_TERM_HITS_KEY, ContentTermScreen } from "./ContentTermScreen.js";
import { SpamEvaluator } from "../mrf/SpamEvaluator.js";

const report = () => new ContentTermFilter(resolveContentTermConfig({}));
const enforce = () => new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS_MODE: "enforce" }));
const hit = (filter: ContentTermFilter, text: string, hashtags: string[] = []) => filter.match({ texts: [text], hashtags });

describe("content terms", () => {
  it("matches each term as words, joined words and hashtags, case-insensitively", () => {
    const filter = enforce();
    for (const text of ["Gay sex here", "GAY-SEX", "gay_sex", "gaysex", "see #GaySex"]) {
      expect(hit(filter, text)?.term.key, text).toBe("gaysex");
    }
    expect(hit(filter, "nothing", ["GaySex"])?.field).toBe("hashtag");
    expect(hit(filter, "nothing", ["#Gay_Sex"])?.term.key).toBe("gaysex");
    expect(hit(filter, "two of them: fem boys")?.term.key).toBe("femboys");
    expect(hit(filter, "a #FurrySex tag")?.term.key).toBe("furrysex");
    expect(hit(filter, "furry sex")?.term.key).toBe("furrysex");
  });

  it("matches whole words only", () => {
    const filter = enforce();
    for (const text of ["the document", "Hancock", "a cucumber", "scattered showers", "Scunthorpe", "cockpit", "futamaki roll"]) {
      expect(hit(filter, text), text).toBeNull();
    }
  });

  it("folds accents, fullwidth letters and digit stand-ins", () => {
    const filter = enforce();
    expect(hit(filter, "CÖCK")?.term.key).toBe("cock");
    expect(hit(filter, "ｃｕｍ")?.term.key).toBe("cum");
    expect(hit(filter, "c0ck")?.term.key).toBe("cock");
    expect(hit(filter, "in 2026 we")).toBeNull();
  });

  it("enforces child-safety terms in report mode, the rest only when enforcing", () => {
    expect(hit(report(), "lolicon art")).toMatchObject({ enforced: true, term: { tier: "child-safety" } });
    expect(hit(report(), "", ["shota"])).toMatchObject({ enforced: true });
    expect(hit(report(), "cock")).toMatchObject({ enforced: false, term: { tier: "general" } });
    expect(hit(enforce(), "cock")).toMatchObject({ enforced: true });
    // An enforced match wins over a report-only one in the same post.
    expect(hit(report(), "cock and lolicon")?.term.key).toBe("lolicon");
    expect(new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS_MODE: "off" })).match({ texts: ["lolicon"] })).toBeNull();
  });

  it("drops and adds terms from the environment", () => {
    const filter = new ContentTermFilter(resolveContentTermConfig({
      CONTENT_TERMS_MODE: "enforce", CONTENT_TERMS_REMOVE: "#Furry, cock", CONTENT_TERMS_ADD: "spam phrase",
    }));
    expect(hit(filter, "furry friends")).toBeNull();
    expect(hit(filter, "a cock crows")).toBeNull();
    expect(hit(filter, "SPAM PHRASE")?.term.key).toBe("spamphrase");
  });

  it("reads ActivityPub text, content warning, alt text and hashtags, and skips reports and removals", () => {
    const fields = activityPubTermFields({
      type: "Create",
      object: {
        type: "Note",
        content: "<p>hello</p>",
        summary: "CW: pegging",
        attachment: [{ type: "Image", name: "alt: creampie" }],
        tag: [{ type: "Hashtag", name: "#Gooner" }],
      },
    });
    expect(fields.texts.join(" ")).toContain("pegging");
    expect(fields.texts.join(" ")).toContain("creampie");
    expect(fields.hashtags).toEqual(["#Gooner"]);
    expect(activityPubTermFields({ type: "Flag", content: "they wrote lolicon", object: ["https://a.example/1"] }).texts).toEqual([]);
    expect(activityPubTermFields({ type: "Delete", object: { type: "Tombstone" } }).texts).toEqual([]);
    expect(activityPubTermFields({ type: "Note", content: "bare note" }).texts).toEqual(["bare note"]);
    // A profile update isn't a post.
    expect(activityPubTermFields({ type: "Update", object: { type: "Person", name: "Shota" } }).texts).toEqual([]);
  });

  it("reads HTML as rendered: entities decoded, inline tags inside a word kept together", () => {
    const filter = report();
    for (const content of ["<p>lo&#108;icon</p>", "<p>loli<strong>con</strong></p>", "<p>lo&#x6C;icon</p>", "<p>lolicon&nbsp;art</p>"]) {
      expect(filter.match(activityPubTermFields({ type: "Create", object: { type: "Note", content } }))?.term.key, content).toBe("lolicon");
    }
    // A block break still separates words.
    expect(enforce().match(activityPubTermFields({ type: "Create", object: { type: "Note", content: "<p>Han</p><p>cock</p>" } }))?.term.key).toBe("cock");
    expect(enforce().match(activityPubTermFields({ type: "Create", object: { type: "Note", content: "<p>Han<b>cock</b></p>" } }))).toBeNull();
  });

  it("reads ATProto alt text and link cards", () => {
    const fields = atprotoTermFields(
      { embed: { images: [{ alt: "lolicon" }], external: { title: "x", description: "y" } }, tags: ["incest"] },
      "post text",
      ["tagged"],
    );
    expect(fields.texts).toEqual(expect.arrayContaining(["post text", "lolicon", "x", "y"]));
    expect(fields.hashtags).toEqual(["tagged", "incest"]);
  });

  it("counts matches per term and rejects through the spam evaluator, even without the MRF store", async () => {
    const stored = new Map<string, number>();
    const redis = {
      hincrby: async (_key: string, field: string, by: number) => {
        stored.set(field, (stored.get(field) ?? 0) + by);
        return stored.get(field)!;
      },
      hgetall: async (key: string) => (key === CONTENT_TERM_HITS_KEY ? Object.fromEntries([...stored].map(([k, v]) => [k, String(v)])) : {}),
    };
    const screen = new ContentTermScreen(report(), redis as never);
    const evaluator = new SpamEvaluator(() => null, null, null, screen);
    const rejected = await evaluator.evaluateAp({
      activityId: "https://bad.example/1",
      actorUri: "https://bad.example/users/a",
      actorDocument: null,
      activity: { type: "Create", object: { type: "Note", content: "shotacon" } },
    });
    expect(rejected).toMatchObject({ moduleId: "content-terms", appliedAction: "reject" });
    const passed = await evaluator.evaluateAp({
      activityId: "https://ok.example/1",
      actorUri: "https://ok.example/users/a",
      actorDocument: null,
      activity: { type: "Create", object: { type: "Note", content: "my cat is a pussy cat" } },
    });
    expect(passed).toBeNull();
    const atRejected = await evaluator.evaluateAt(
      { activityId: "at://did:plc:x/app.bsky.feed.post/1", actorId: "did:plc:x", originHost: null, protocol: "at", visibility: "public",
        content: { text: "hi", urls: [], domains: [], hashtags: [], mentionCount: 0 },
        actor: { publishedAtMs: null, followerCount: null, hasAvatar: false, hasBio: false }, requestId: "r" } as never,
      { record: { embed: { images: [{ alt: "toddlerfell" }] } } },
    );
    expect(atRejected).toMatchObject({ moduleId: "content-terms", appliedAction: "reject" });
    await screen.flush();
    const result = await screen.report();
    expect(result.hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ term: "shotacon", outcome: "rejected", protocol: "ap", count: 1 }),
      expect.objectContaining({ term: "pussy", outcome: "would-reject", protocol: "ap", count: 1 }),
      expect.objectContaining({ term: "toddlerfell", outcome: "rejected", protocol: "at", count: 1 }),
    ]));
  });
});
