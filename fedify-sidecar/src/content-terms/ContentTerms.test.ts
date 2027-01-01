import { describe, expect, it, vi } from "vitest";
import { ContentTermFilter, activityPubTermFields, atprotoTermFields, positionOf, resolveContentTermConfig } from "./ContentTermFilter.js";
import { CONTENT_TERM_HITS_KEY, ContentTermScreen } from "./ContentTermScreen.js";
import { SpamEvaluator } from "../mrf/SpamEvaluator.js";
import { DefaultAtWriteGateway } from "../at-adapter/writes/DefaultAtWriteGateway.js";
import { DefaultAtWriteNormalizer } from "../at-adapter/writes/DefaultAtWriteNormalizer.js";

// A sample of an operator's list; the code ships with none.
const TERMS = "Gay sex, #GaySex, Furry, #FurrySex, cock, #cock, cum, #cum, fem boys, #FemBoys, pussy, pegging, creampie, #Gooner, incest";
const ALWAYS = "lolicon, #shota, shotacon\nToddlerfell";
const env = (extra: Record<string, string> = {}) => ({ CONTENT_TERMS: TERMS, CONTENT_TERMS_ALWAYS_REJECT: ALWAYS, ...extra });
const report = () => new ContentTermFilter(resolveContentTermConfig(env()));
const enforce = () => new ContentTermFilter(resolveContentTermConfig(env({ CONTENT_TERMS_MODE: "enforce" })));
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
    // Markdown emphasis inside a word, as an ATProto post's Markdown renders it.
    expect(hit(filter, "loli**con**")?.term.key).toBe("lolicon");
    expect(hit(filter, "c_o_c_k")?.term.key).toBe("cock");
  });

  it("undoes disguises: characters nobody sees, look-alike letters, letters set apart", () => {
    const filter = enforce();
    const disguised = {
      "zero-width space": "c\u200bo\u200bck", "soft hyphen": "co\u00adck", "word joiner": "co\u2060ck", "zero-width joiner": "co\u200dck",
      "variation selector": "co\ufe0fck", "Cyrillic o": "c\u043eck", "Cyrillic throughout": "what a \u0441\u043e\u0441\u043a, look", "Greek o": "c\u03bfck",
      "small capitals": "\u1d04\u1d0f\u1d04\u1d0b", "boxed letters": "\u{1f172}\u{1f17e}\u{1f172}\u{1f17a}", "set apart": "a big c o c k here",
      "dots between": "c.o.c.k", "several at once": "look: \u0441 \u200b0 c \u043a", "beside a word of one letter": "what a c o c k",
      "before one": "c o c k I said", "wide apart": "c     o     c     k",
    };
    for (const [how, text] of Object.entries(disguised)) expect(hit(filter, text)?.term.key, how).toBe("cock");
    expect(hit(filter, "", ["#l\u043elicon"])?.term.key).toBe("lolicon");
    expect(hit(filter, "", ["lol\u200bicon"])?.term.key).toBe("lolicon");
    // A word written in another alphabet, with something hidden in it.
    const russian = new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS: "\u0441\u0443\u043a\u0430", CONTENT_TERMS_MODE: "enforce" }));
    expect(hit(russian, "\u0441\u200b\u0443\u043a\u0430")).not.toBeNull();
    const html = activityPubTermFields({ type: "Create", object: { type: "Note", content: "<p>loli&shy;con and loli&ZeroWidthSpace;con</p>" } });
    expect(filter.match(html)?.term.key).toBe("lolicon");
  });

  it("leaves other languages, spelled-out letters and hidden characters that belong alone", () => {
    const filter = new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS: "cock, cum, pop, coco, con", CONTENT_TERMS_MODE: "enforce" }));
    for (const text of [
      // Real words that look like Latin ones, in posts with other words of their language.
      "\u041c\u043e\u0439 \u0441\u043e\u0441\u043e \u0438 \u0440\u043e\u0440 \u0437\u0434\u0435\u0441\u044c", "\u03c4\u03bf \u03c1\u03bf\u03c1 \u03ba\u03b1\u03b9 \u03b8\u03ac\u03bb\u03b1\u03c3\u03c3\u03b1",
      // Short ones with nothing else to tell by, a mention or an address aside.
      "\u0441\u043e\u0441\u043e", "@anna@mastodon.social \u0440\u043e\u0440 https://example.com/a-doodle-doo", "c\u00f8ck",
      "the U S A and the N B A", "a \u{1f468}\u200d\u{1f469}\u200d\u{1f467} family", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "document\u200bation", "A. B. Cummings",
    ]) expect(hit(filter, text), text).toBeNull();
    // A hashtag is read with its post.
    expect(hit(filter, "\u041c\u043e\u0439 \u0434\u0435\u043d\u044c", ["#\u0440\u043e\u0440"])).toBeNull();
    expect(hit(filter, "look at this", ["#\u0440\u043e\u0440"])).not.toBeNull();
    const numbers = new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS: "ass, hore, boobs", CONTENT_TERMS_MODE: "enforce" }));
    for (const text of ["went for a 5.5 mile run", "I'd give it a 5/5 rating", "control A.5.5 applies", "my Galaxy A55", "at h\u00f8re det"]) {
      expect(hit(numbers, text), text).toBeNull();
    }
    for (const text of ["b00b5", "a s s", "a$$"]) expect(hit(numbers, text), text).not.toBeNull();
  });

  it("finds where a disguised word stands, for the model to read around it", () => {
    const filter = new ContentTermFilter(resolveContentTermConfig(env()));
    const term = filter.terms.find(({ key }) => key === "cock")!;
    const before = "\u200bw\u043erds **here** ";
    expect(positionOf(`${before}c\u200b\u043eck after`, term.pattern)).toBe(before.length);
    expect(positionOf(`${before}c o c k after`, term.pattern)).toBe(before.length);
    expect(positionOf("nothing here\u200b", term.pattern)).toBe(-1);
  });

  it("enforces always-reject terms in report mode, the rest only when enforcing", () => {
    expect(hit(report(), "lolicon art")).toMatchObject({ enforced: true, term: { tier: "always" } });
    expect(hit(report(), "", ["shota"])).toMatchObject({ enforced: true });
    expect(hit(report(), "cock")).toMatchObject({ enforced: false, term: { tier: "general" } });
    expect(hit(enforce(), "cock")).toMatchObject({ enforced: true });
    // An enforced match wins over a report-only one in the same post.
    expect(hit(report(), "cock and lolicon")?.term.key).toBe("lolicon");
    expect(new ContentTermFilter(resolveContentTermConfig(env({ CONTENT_TERMS_MODE: "off" }))).match({ texts: ["lolicon"] })).toBeNull();
  });

  it("screens nothing until the operator sets terms", () => {
    const filter = new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS_MODE: "enforce" }));
    expect(filter.terms).toEqual([]);
    expect(hit(filter, "lolicon cock")).toBeNull();
    const own = new ContentTermFilter(resolveContentTermConfig({ CONTENT_TERMS: "spam phrase", CONTENT_TERMS_MODE: "enforce" }));
    expect(hit(own, "SPAM PHRASE")?.term.key).toBe("spamphrase");
    expect(hit(own, "cock")).toBeNull();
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
    // As a community passes it on, and with its types written the long way.
    const post = { type: ["as:Note", "x"], content: "<p>pegging</p>" };
    for (const activity of [{ type: "Announce", object: { type: "Create", object: post } }, { type: "as:Create", object: [post] }]) {
      expect(activityPubTermFields(activity).texts.join("").trim()).toBe("pegging");
    }
    expect(activityPubTermFields({ type: "Announce", object: { type: "Undo", object: post } }).texts).toEqual([]);
    // Nothing beside or inside a post takes it out of view, and each of several is read.
    for (const activity of [
      { type: "Create", object: { ...post, type: "Note", object: { type: "Person" } } },
      { type: "Create", object: { ...post, type: "Note", object: { type: "Undo" } } },
      { type: "Create", object: { ...post, type: ["Note", "Create"], object: { type: "Delete" } } },
      { type: "Create", object: { ...post, type: ["Note", "Undo"] } },
      { type: "Create", object: [{ type: "Person" }, { type: "Note", content: "fine" }, post] },
      { ...post, type: "Note", object: "https://a.example/2" },
    ]) expect(activityPubTermFields(activity).texts.join(" ")).toContain("pegging");
    // As prefixed and expanded JSON-LD.
    const AS = "https://www.w3.org/ns/activitystreams#";
    for (const written of [
      { type: "as:Note", "as:content": "<p>pegging</p>", "as:tag": { type: "as:Hashtag", "as:name": "#Gooner" } },
      { "@type": [`${AS}Create`], [`${AS}object`]: [{
        "@type": [`${AS}Note`], [`${AS}content`]: [{ "@value": "<p>pegging</p>" }, { "@value": "<p>two</p>", "@language": "en" }],
        [`${AS}tag`]: [{ "@type": [`${AS}Hashtag`], [`${AS}name`]: [{ "@value": "#Gooner" }] }],
      }] },
    ]) {
      const fields = activityPubTermFields(written);
      expect(fields.texts.join(" ")).toContain("pegging");
      expect(fields.hashtags).toEqual(["#Gooner"]);
    }
    expect(fields.texts.join(" ")).toContain("pegging");
    expect(fields.texts.join(" ")).toContain("creampie");
    expect(fields.hashtags).toEqual(["#Gooner"]);
    expect(activityPubTermFields({ type: "Flag", content: "they wrote lolicon", object: ["https://a.example/1"] }).texts).toEqual([]);
    expect(activityPubTermFields({ type: "Delete", object: { type: "Tombstone" } }).texts).toEqual([]);
    expect(activityPubTermFields({ type: "Note", content: "bare note" }).texts).toEqual(["bare note"]);
    // Poll options are part of the post.
    expect(activityPubTermFields({ type: "Create", object: { type: "Question", content: "pick", oneOf: [{ type: "Note", name: "lolicon" }] } }).texts)
      .toContain("lolicon");
    for (const field of ["oneOf", "anyOf"]) {
      expect(activityPubTermFields({ "@id": "https://a.example/poll", type: "Question", [field]: [{ type: "Note", name: "lolicon" }] }).texts).toContain("lolicon");
      expect(activityPubTermFields({ "@type": "as:Question", [`as:${field}`]: [{ "as:name": "one" }, { "as:name": "lolicon" }] }).texts).toContain("lolicon");
    }
    // Each part reads the same alone and in a list, as JSON-LD and RDF have it.
    for (const wrap of [(value: unknown) => value, (value: unknown) => [value]]) {
      for (const part of [
        { source: wrap({ content: wrap("lolicon"), mediaType: wrap("text/plain") }) }, { oneOf: wrap({ name: wrap("lolicon") }) },
        { attachment: wrap({ type: "Image", name: wrap("lolicon") }) }, { content: wrap("lolicon"), mediaType: wrap("text/html") },
        { contentMap: wrap({ en: "lolicon" }) }, { summary: wrap("lolicon") },
      ]) expect(activityPubTermFields({ type: wrap("Note"), ...part }).texts.join(" ")).toContain("lolicon");
      expect(activityPubTermFields({ type: "Note", tag: wrap({ type: wrap("Hashtag"), name: wrap("#lolicon") }) }).hashtags).toEqual(["#lolicon"]);
    }
    // A profile update isn't a post.
    expect(activityPubTermFields({ type: "Update", object: { type: "Person", name: "Shota" } }).texts).toEqual([]);
  });

  it("reads HTML as rendered: entities decoded, inline tags inside a word kept together", () => {
    const filter = report();
    for (const content of ["<p>lo&#108;icon</p>", "<p>loli<strong>con</strong></p>", "<p>lo&#x6C;icon</p>", "<p>lolicon&nbsp;art</p>"]) {
      expect(filter.match(activityPubTermFields({ type: "Create", object: { type: "Note", content } }))?.term.key, content).toBe("lolicon");
    }
    // Inline image alt text, and plain-text content shown as written.
    expect(filter.match(activityPubTermFields({ type: "Create", object: { type: "Article", content: '<p>Clean</p><img src="a.png" alt="lolicon">' } }))?.term.key).toBe("lolicon");
    expect(filter.match(activityPubTermFields({ type: "Create", object: { type: "Article", mediaType: "text/plain", content: "<lolicon>" } }))?.term.key).toBe("lolicon");
    expect(filter.match(activityPubTermFields({ type: "Create", object: { type: "Article", name: "Clean", source: { mediaType: "text/plain", content: "lolicon" } } }))?.term.key).toBe("lolicon");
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
    // A long-form document's image blocks: their alt text is read too.
    const leaflet = { pages: [{ blocks: [{ block: { $type: "pub.leaflet.blocks.image", alt: "shotacon" } }] }] };
    expect(report().match(atprotoTermFields(leaflet, null, []))?.term.key).toBe("shotacon");
    // A long-form document is read whole, past the moderation preview.
    const article = { title: "t", textContent: `${"ordinary words ".repeat(4000)} lolicon` };
    expect(report().match(atprotoTermFields(article, article.textContent.slice(0, 30_000), []))?.term.key).toBe("lolicon");
    expect(report().match({ texts: [`${"x ".repeat(30_000)}lolicon`] })?.term.key).toBe("lolicon");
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
    // Our own user's post, before it federates.
    expect(await screen.screenLocal({ type: "Create", object: { type: "Note", content: "pegging" } }, "https://pod.example/1"))
      .toMatchObject({ appliedAction: "accept" });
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
      expect.objectContaining({ term: "pegging", outcome: "would-reject", protocol: "local", count: 1 }),
    ]));
  });

  it("keeps counts for the next flush when Redis refuses a write", async () => {
    let failing = true;
    const stored = new Map<string, number>();
    const redis = {
      hincrby: async (_key: string, field: string, by: number) => {
        if (failing) throw new Error("down");
        stored.set(field, (stored.get(field) ?? 0) + by);
        return stored.get(field)!;
      },
      hgetall: async () => Object.fromEntries([...stored].map(([k, v]) => [k, String(v)])),
    };
    const screen = new ContentTermScreen(report(), redis as never);
    await screen.screenActivityPub({ type: "Create", object: { type: "Note", content: "cock" } }, "a");
    await screen.flush();
    expect((await screen.report()).hits[0]).toMatchObject({ term: "cock", count: 1 });
    failing = false;
    // Stopping (as on shutdown) writes what is still pending.
    await screen.stop();
    expect([...stored.values()]).toEqual([1]);
    expect((await screen.report()).hits[0]).toMatchObject({ term: "cock", count: 1 });
  });

  it("refuses our user's ATProto post with an enforced term before it is committed", async () => {
    const screen = new ContentTermScreen(report());
    const applyClientMutation = async () => undefined;
    let applied = 0;
    const gateway = new DefaultAtWriteGateway({
      normalizer: new DefaultAtWriteNormalizer(),
      policyGate: { evaluate: async () => ({ decision: "ACCEPT" }) } as never,
      writeService: { applyClientMutation: async () => { applied += 1; return applyClientMutation(); } } as never,
      resultStore: { waitForResult: async () => ({ uri: "at://x/app.bsky.feed.post/1", cid: "c" }) } as never,
      contentTerms: () => screen,
    });
    const auth = { canonicalAccountId: "acct", did: "did:plc:me" } as never;
    const write = (text: string, embed?: unknown) => gateway.createRecord(
      { repo: "did:plc:me", collection: "app.bsky.feed.post", record: { $type: "app.bsky.feed.post", text, createdAt: "2026-12-21T00:00:00Z", ...(embed ? { embed } : {}) } },
      auth,
    );
    await expect(write("hello", { images: [{ alt: "shotacon" }] })).rejects.toThrow("doesn't allow");
    expect(applied).toBe(0);
    // Report-only terms are counted and the post goes through.
    await expect(write("a cock crows")).resolves.toBeTruthy();
    expect(applied).toBe(1);
    expect((await screen.report()).hits).toEqual(expect.arrayContaining([
      expect.objectContaining({ term: "shotacon", protocol: "local", outcome: "rejected" }),
      expect.objectContaining({ term: "cock", protocol: "local", outcome: "would-reject" }),
    ]));
  });

  describe("words judged by their use", () => {
    const note = (content: string, tag: unknown[] = []) => ({ type: "Create", object: { type: "Note", content, tag } });
    const setup = (answer: boolean | null = false, extra: Record<string, string> = {}) => {
      const isSexual = vi.fn(async (_text: string) => answer);
      const filter = new ContentTermFilter(resolveContentTermConfig(env({ CONTENT_TERMS: "incest", CONTENT_TERMS_BY_USE: "furry, #Furry, cock, cum", ...extra })));
      return { isSexual, screen: new ContentTermScreen(filter, null, { isSexual }) };
    };
    const outcomes = async (screen: ContentTermScreen) => (await screen.report()).hits.map(({ term, tier, outcome }) => `${term} ${tier} ${outcome}`);

    it("keeps a post out only when the model says it is sexual, in report mode too", async () => {
      const everyday = setup(false);
      expect(await everyday.screen.screenActivityPub(note("My furry friend"), "a")).toMatchObject({ appliedAction: "accept" });
      expect(await outcomes(everyday.screen)).toEqual(["furry by-use other-use"]);
      const sexual = setup(true);
      expect(await sexual.screen.screenActivityPub(note("the other kind", [{ type: "Hashtag", name: "#Furry" }]), "b")).toMatchObject({ appliedAction: "reject" });
      expect(await outcomes(sexual.screen)).toEqual(["furry by-use rejected"]);
    });

    it("asks nothing about posts without such a word, or that another term keeps out", async () => {
      const { screen, isSexual } = setup(false);
      expect(await screen.screenActivityPub(note("good morning"), "a")).toBeNull();
      expect(await screen.screenActivityPub(note("furry lolicon"), "b")).toMatchObject({ appliedAction: "reject" });
      expect(isSexual).not.toHaveBeenCalled();
    });

    it("lets the post through and counts it when the model can't answer", async () => {
      const { screen } = setup(null);
      expect(await screen.screenAtproto({ text: "a cock crows" }, null, [], "a")).toMatchObject({ appliedAction: "accept" });
      expect(await outcomes(screen)).toEqual(["cock by-use unjudged"]);
    });

    it("reports a model that can't answer while those words are enforced", async () => {
      const problems = (why: string | null, extra: Record<string, string> = {}) => {
        const problem = vi.fn(async () => why);
        const filter = new ContentTermFilter(resolveContentTermConfig(env({ CONTENT_TERMS: "incest", CONTENT_TERMS_BY_USE: "furry, cock", ...extra })));
        return new ContentTermScreen(filter, null, { isSexual: async () => null, problem }).problems();
      };
      expect(await problems(null)).toEqual([]);
      expect((await problems("ended with SIGKILL")).join()).toMatch(/one of 2 words doesn't answer.*ended with SIGKILL/u);
      expect(await problems("ended", { CONTENT_TERMS_BY_USE: "" })).toEqual([]);
      expect(await problems("ended", { CONTENT_TERMS_MODE: "off" })).toEqual([]);
    });

    it("takes the author's own adult label as the answer", async () => {
      const { screen, isSexual } = setup(false);
      const record = { text: "cum", labels: { $type: "com.atproto.label.defs#selfLabels", values: [{ val: "porn" }] } };
      expect(await screen.screenAtproto(record, record.text, [], "a")).toMatchObject({ appliedAction: "reject" });
      expect(isSexual).not.toHaveBeenCalled();
      expect(await screen.screenAtproto({ ...record, labels: { values: [{ val: "nudity" }] } }, record.text, [], "b")).toMatchObject({ appliedAction: "accept" });
    });

    it("still counts the other terms of a post let through, and enforces them when enforcing", async () => {
      const counting = setup(false);
      expect(await counting.screen.screenLocal(note("furry incest"), "a")).toMatchObject({ appliedAction: "accept" });
      expect((await outcomes(counting.screen)).sort()).toEqual(["furry by-use other-use", "incest general would-reject"]);
      const enforcing = setup(false, { CONTENT_TERMS_MODE: "enforce" });
      expect(await enforcing.screen.screenLocal(note("furry incest"), "a")).toMatchObject({ appliedAction: "reject" });
      expect(await enforcing.screen.screenLocal(note("my furry friend"), "b")).toMatchObject({ appliedAction: "accept" });
    });

    it("only counts what the model says with CONTENT_TERMS_BY_USE_MODE=report, and asks nothing when off", async () => {
      const reporting = setup(true, { CONTENT_TERMS_BY_USE_MODE: "report" });
      expect(await reporting.screen.screenActivityPub(note("cock"), "a")).toMatchObject({ appliedAction: "accept" });
      expect(await outcomes(reporting.screen)).toEqual(["cock by-use would-reject"]);
      const off = setup(true, { CONTENT_TERMS_BY_USE_MODE: "off" });
      expect(await off.screen.screenActivityPub(note("cock"), "a")).toMatchObject({ appliedAction: "accept" });
      expect(off.isSexual).not.toHaveBeenCalled();
      const all = setup(true, { CONTENT_TERMS_MODE: "off" });
      expect(await all.screen.screenActivityPub(note("cock"), "a")).toBeNull();
    });
  });
});
