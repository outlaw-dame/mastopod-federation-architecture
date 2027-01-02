import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error A plain module of the topic model's own package.
import { suspicion } from "../../topic-model/classifier.mjs";
import { DefaultAtWriteGateway } from "../at-adapter/writes/DefaultAtWriteGateway.js";
import { DefaultAtWriteNormalizer } from "../at-adapter/writes/DefaultAtWriteNormalizer.js";
import { SpamEvaluator } from "../mrf/SpamEvaluator.js";
import { isPublicPost } from "../utils/searchConsent.js";
import { AuthorChoice } from "./AuthorChoice.js";
import { ContentTermFilter } from "./ContentTermFilter.js";
import { ContentTermScreen } from "./ContentTermScreen.js";
import { ensureDefaultModuleConfigs } from "../admin/mrf/bootstrap.js";
import { InMemoryMRFAdminStore } from "../admin/mrf/store.memory.js";
import { InMemoryDomainReputationStore } from "../delivery/DomainReputationStore.js";
import { buildEnvelopeFromAT } from "../mrf/MRFActivityEnvelope.js";
import { HarmCheck, harmText } from "./HarmCheck.js";
import { type HarmScores, ModerationError, OpenAiModeration } from "./OpenAiModeration.js";

const NONE: HarmScores = { hate: 0, threat: 0, "self-harm": 0, rude: 0 };
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

function setup(options: { suspect?: (text: string) => unknown; score?: (text: string) => Promise<HarmScores>; allows?: boolean | null } = {}) {
  let now = 0;
  const ask = vi.fn(async ({ texts }: { texts: string[] }) => ({ answers: [(options.suspect ?? (() => ({ suspect: true })))(texts[0]!)] }));
  const score = vi.fn(options.score ?? (async () => NONE));
  const allows = vi.fn(async (_author: string, _own?: boolean | null) => (options.allows === undefined ? true : options.allows));
  const logger = { warn: vi.fn() };
  const stored = new Map<string, number>();
  const redis = {
    hincrby: async (_key: string, field: string, by: number) => { stored.set(field, (stored.get(field) ?? 0) + by); return 1; },
    hgetall: async () => Object.fromEntries([...stored].map(([field, count]) => [field, String(count)])),
  };
  const check = new HarmCheck({ moderation: { score }, choice: { allows }, process: { ask }, redis: redis as never, now: () => now, logger });
  return { check, ask, score, allows, logger, stored, pass: (ms: number) => { now += ms; } };
}
const ANN = { id: "https://example.org/users/ann", type: "Person", inbox: "https://example.org/users/ann/inbox" };
const post = (text: string, extra: object = {}) => ({ source: "ap" as const, author: "https://example.org/users/ann", texts: [text], ...extra });

describe("harmText", () => {
  it("is the post's words, hashtags as words, without links, names and mail addresses", () => {
    expect(harmText({ texts: ["@bob@example.org @ann.bsky.social write to ann@example.org or https://example.org/ann #DeathThreat"], hashtags: ["FinalFantasy"] }))
      .toBe("write to or Death Threat Final Fantasy");
    expect(harmText({ texts: [`${"word ".repeat(197)}john.doe@example.com`] })).not.toContain("john");
    // A post that brings its text twice is read once.
    expect(harmText({ texts: ["hello there", "hello there"] })).toBe("hello there");
  });
});

describe("the harm check", () => {
  it("sends only what the model here suspects, once, and counts by kind", async () => {
    const { check, ask, score, stored } = setup({
      suspect: (text) => ({ suspect: text.startsWith("bad") }),
      score: async (text) => (text === "bad one" ? { ...NONE, hate: 1, rude: 1 } : NONE),
    });
    for (const text of ["good morning", "bad one", "bad one", "bad but fine"]) check.note(post(text));
    await check.idle();
    expect(ask.mock.calls.map(([request]) => request)).toEqual(["good morning", "bad one", "bad but fine"].map((text) => ({ texts: [text], about: "harm" })));
    expect(score.mock.calls).toEqual([["bad one"], ["bad but fine"]]);
    expect(await check.report()).toEqual({ ap: { read: 3, suspect: 2, asked: 2, harmful: 1, hate: 1, rude: 1 } });
    await check.stop();
    expect(stored.get("ap|harmful")).toBe(1);
    check.note(post("another"));
    await check.idle();
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("asks the model about one post at a time", async () => {
    let open = 0;
    let most = 0;
    const { check, ask } = setup();
    ask.mockImplementation(async () => { most = Math.max(most, ++open); await Promise.resolve(); open -= 1; return { answers: [{ suspect: false }] }; });
    for (let i = 0; i < 20; i += 1) check.note(post(`post number ${i}`));
    await check.idle();
    expect([most, ask.mock.calls.length]).toEqual([1, 20]);
  });

  it("never sends the post of someone who keeps their posts from AI, or whose choice can't be read", async () => {
    for (const [options, extra] of [
      [{ allows: false }, {}],
      [{ allows: null }, {}],
      [{}, { author: null }],
      [{}, { actor: { ...ANN, summary: "<p>Painter. <a>#<span>NoAI</span></a></p>" } }],
      [{}, { hashtags: ["NoAI"] }],
      [{}, { texts: ["bad words #nobots"] }],
    ] as const) {
      const { check, score } = setup(options);
      check.note(post("bad words", extra));
      await check.idle();
      expect(score, JSON.stringify([options, extra])).not.toHaveBeenCalled();
      expect(await check.report()).toEqual({ ap: { read: 1, suspect: 1, "left-out": 1 } });
    }
    const { check, score, allows } = setup();
    check.note(post("bad words", { actor: { ...ANN, summary: "Painter", indexable: false } }));
    await check.idle();
    expect(score).toHaveBeenCalledTimes(1);
    expect(allows).toHaveBeenLastCalledWith(ANN.id, true);
    // The part of a profile that some servers give out for its key, and someone else's: the author's own is read.
    check.note(post("bad words again", { actor: { id: ANN.id, publicKey: {} } }));
    check.note(post("more bad words", { actor: { ...ANN, id: "https://example.org/users/bob" } }));
    await check.idle();
    expect(score).toHaveBeenCalledTimes(3);
    expect(allows).toHaveBeenLastCalledWith(ANN.id, null);
  });

  it("leaves the model and the service alone for a while when they fail", async () => {
    const { check, ask, score, logger, pass } = setup({ score: async () => { throw new ModerationError("HTTP 500"); } });
    const say = async (text: string) => { check.note(post(text)); await check.idle(); };
    await say("one"); await say("two");
    expect(score).toHaveBeenCalledTimes(1);
    pass(3 * 60_000);
    score.mockRejectedValue(new ModerationError("HTTP 401 invalid_api_key", "account"));
    await say("three"); pass(30 * 60_000); await say("four");
    expect(score).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    ask.mockRejectedValue(new Error("ended with SIGKILL"));
    await say("five"); await say("six");
    expect(ask).toHaveBeenCalledTimes(5);
    expect(await check.report()).toEqual({ ap: { read: 4, suspect: 4, unanswered: 4, unread: 2 } });
  });

  it("counts the post it is reading when it is stopped, and doesn't wait long for it", async () => {
    let answer = (_scores: HarmScores) => {};
    const { check, stored, score } = setup({ score: () => new Promise((resolve) => { answer = resolve; }) });
    check.note(post("one"));
    check.note(post("two"));
    await vi.waitFor(() => expect(score).toHaveBeenCalledTimes(1));
    const stopping = check.stop();
    answer({ ...NONE, hate: 1 });
    await stopping;
    expect(Object.fromEntries(stored)).toEqual({ "ap|read": 1, "ap|suspect": 1, "ap|asked": 1, "ap|harmful": 1, "ap|hate": 1 });

    const hanging = setup({ score: () => new Promise(() => {}) });
    hanging.check.note(post("one"));
    await vi.waitFor(() => expect(hanging.score).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    try {
      const stopped = hanging.check.stop();
      await vi.advanceTimersByTimeAsync(3000);
      await stopped;
    } finally { vi.useRealTimers(); }
    expect(hanging.stored.get("ap|suspect")).toBe(1);
  });

  it("goes on when only one post was refused", async () => {
    const { check, score } = setup({ score: async (text) => { if (text === "one") throw new ModerationError("HTTP 400", "post"); return NONE; } });
    for (const text of ["one", "two", "three"]) check.note(post(text));
    await check.idle();
    expect(score).toHaveBeenCalledTimes(3);
    expect(await check.report()).toEqual({ ap: { read: 3, suspect: 3, asked: 2, unanswered: 1 } });
  });

  it("never throws at the post it was given", async () => {
    const { check, logger } = setup();
    expect(() => check.note({ source: "ap", author: null, texts: null as never })).not.toThrow();
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("takes a huge post without holding anything up or keeping it", () => {
    const began = performance.now();
    for (const text of ["<".repeat(1_000_000), "word ".repeat(200_000), "a".repeat(1_000_000), "#".repeat(1_000_000), "@a".repeat(500_000), `#${"·".repeat(1_000_000)}a`]) setup().check.note(post(text));
    expect(performance.now() - began).toBeLessThan(1500);
    expect(harmText({ texts: ["word ".repeat(200_000)] }).length).toBeLessThanOrEqual(1000);
  });

  it("skips posts when too many wait", async () => {
    const { check } = setup({ suspect: () => ({ suspect: false }) });
    for (let i = 0; i < 600; i += 1) check.note(post(`post number ${i}`));
    await check.idle();
    const { ap } = await check.report();
    expect(ap!.read! + ap!.skipped!).toBe(600);
    expect(ap!.skipped).toBeGreaterThan(90);
  });
});

describe("OpenAI's moderation tool", () => {
  const scores = { hate: 0.1, "hate/threatening": 0.7, "harassment/threatening": 0.2, violence: 0.3, "self-harm": 0, "self-harm/intent": 0.4, "self-harm/instructions": 0, harassment: 0.5, sexual: 1 };
  const reply = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

  it("gets the words and nothing else", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => reply({ results: [{ category_scores: scores }] }));
    expect(await new OpenAiModeration("key", { fetch: fetch as never }).score("some words")).toEqual({ hate: 0.7, threat: 0.3, "self-harm": 0.4, rude: 0.5 });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/moderations");
    expect(JSON.parse(String(init.body))).toEqual({ model: "omni-moderation-latest", input: "some words" });
  });

  it("tries again when it is busy, as long as it says, and not when the key is refused", async () => {
    const pauses: number[] = [];
    const pause = async (ms: number) => { pauses.push(ms); };
    const busy = vi.fn().mockResolvedValueOnce(reply({}, 429, { "retry-after": "7" })).mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(reply({ results: [{ category_scores: scores }] }));
    expect((await new OpenAiModeration("key", { fetch: busy, pause }).score("x")).hate).toBe(0.7);
    expect(pauses).toEqual([7000, 4000]);
    for (const [status, code] of [[401, "invalid_api_key"], [429, "insufficient_quota"]] as const) {
      const refused = vi.fn(async () => reply({ error: { code, message: "You wrote: some words" } }, status));
      const failure = await new OpenAiModeration("key", { fetch: refused as never, pause }).score("some words").catch((error: unknown) => error);
      expect(failure).toMatchObject({ message: `HTTP ${status} ${code}`, about: "account" });
      expect(refused).toHaveBeenCalledTimes(1);
    }
  });

  it("takes no answer of another form", async () => {
    for (const body of [{}, { results: [] }, { results: [{ category_scores: { ...scores, harassment: "high" } }] }]) {
      await expect(new OpenAiModeration("key", { fetch: (async () => reply(body)) as never }).score("x")).rejects.toThrow("another form");
    }
  });
});

describe("what authors allow", () => {
  const read = (actor: unknown, profile: unknown = null) => {
    const ap = { fetch: vi.fn(async ({ url }: { url: string }) => (actor ? { ok: true as const, body: actor, finalUrl: url } : { ok: false as const, status: 500, reason: "x" })) };
    const appView = vi.fn(async () => profile);
    return { ap, appView, choice: new AuthorChoice({ ap, appView }) };
  };

  it("reads an ActivityPub profile once a day", async () => {
    const id = "https://example.org/users/ann";
    const inbox = `${id}/inbox`;
    const { choice, ap } = read({ id, inbox, type: "Person", summary: "hello" });
    expect([await choice.allows(id), await choice.allows(id)]).toEqual([true, true]);
    expect(ap.fetch).toHaveBeenCalledTimes(1);
    expect(await read({ id, inbox, summary: "#NoAI" }).choice.allows(id)).toBe(false);
    expect(await read({ id, inbox, noindex: true }).choice.allows(id)).toBe(false);
    expect(await read({ id: "https://example.org/users/bob", inbox }).choice.allows(id)).toBeNull();
    expect(await read(null).choice.allows(id)).toBeNull();
  });

  it("reads an ATProto profile", async () => {
    const did = "did:plc:ann";
    expect(await read(null, { did, description: "hello" }).choice.allows(did)).toBe(true);
    expect(await read(null, { did, description: "art, #noai" }).choice.allows(did)).toBe(false);
    expect(await read(null, { did, description: "I <3 cats. #NoAI -> commissions open" }).choice.allows(did)).toBe(false);
    expect(await read(null, { did, labels: [{ val: "!no-unauthenticated" }] }).choice.allows(did)).toBe(false);
    expect(await read(null, {}).choice.allows(did)).toBeNull();
  });
});

describe("one of our own users", () => {
  it("is asked nothing about unless both their profiles allow it", async () => {
    const uri = "https://pod/ann";
    const did = "did:plc:ann";
    const both = (summary: string, description: string, alsoKnownAs = async () => [uri, did]) => new AuthorChoice({
      ap: { fetch: async ({ url }) => ({ ok: true, body: { id: url, inbox: "https://pod/ann/inbox", summary }, finalUrl: url }) },
      appView: async () => ({ did, description }), alsoKnownAs,
    });
    expect([await both("", "").allows(uri), await both("", "").allows(did)]).toEqual([true, true]);
    expect([await both("#NoAI", "").allows(did), await both("", "#NoAI").allows(uri)]).toEqual([false, false]);
    // What came with the post says yes; the other profile still has its say.
    expect([await both("", "#NoAI").allows(uri, true), await both("", "").allows(uri, true)]).toEqual([false, true]);
    expect(await both("", "", async () => { throw new Error("down"); }).allows(uri)).toBeNull();
  });
});

describe("which posts reach the harm check", () => {
  const screenWith = () => {
    const note = vi.fn();
    const harm = { note, flush: async () => undefined, stop: async () => undefined, report: async () => ({}) } as unknown as HarmCheck;
    return { note, screen: new ContentTermScreen(new ContentTermFilter({ mode: "report", terms: [], alwaysReject: ["blockedword"] }), null, null, harm) };
  };
  const create = (audience: object, activity: object = {}, content = "hello there") => ({ type: "Create", ...activity, object: { type: "Note", content, ...audience } });

  it("takes public posts, unlisted ones included", () => {
    expect(isPublicPost(create({ to: [PUBLIC] }))).toBe(true);
    expect(isPublicPost(create({ to: ["https://x/followers"], cc: "as:Public" }))).toBe(true);
    expect(isPublicPost(create({}, { to: [PUBLIC] }))).toBe(true);
    for (const [object, activity] of [[{}, {}], [{ to: ["https://x/followers"] }, {}], [{ to: ["https://x/bob"] }, { to: [PUBLIC] }], [{ to: [PUBLIC] }, { to: ["https://x/bob"] }]] as const) {
      expect(isPublicPost(create(object, activity)), JSON.stringify([object, activity])).toBe(false);
    }
  });

  it("gets public ActivityPub posts from their author, and none that is private, someone else's or kept out", async () => {
    const { note, screen } = screenWith();
    const evaluator = new SpamEvaluator(() => null, null, null, screen);
    const receive = (activity: Record<string, unknown>) => evaluator.evaluateAp({ activityId: "https://x/1", actorUri: "https://x/ann", actorDocument: { id: "https://x/ann" }, activity });
    await receive(create({ to: ["https://x/followers"] }));
    await receive(create({ to: ["https://x/bob"] }));
    await receive(create({ to: [PUBLIC] }, { type: "Announce" }));
    await receive(create({ to: [PUBLIC] }, {}, "a blockedword"));
    await receive(create({ to: [PUBLIC], attributedTo: "https://x/bob" }));
    expect(note).not.toHaveBeenCalled();
    await receive(create({ to: [PUBLIC], attributedTo: "https://x/ann" }));
    expect(note).toHaveBeenCalledWith(expect.objectContaining({ source: "ap", author: "https://x/ann", actor: { id: "https://x/ann" }, texts: ["hello there"] }));
    // The post's own wish, here in HTML alone: counted as left out.
    await receive(create({ to: [PUBLIC], content: '<a href="https://x.com/">https://x.com/</a><a href="https://x/tags/noai">#<span>NoAI</span></a>' }));
    expect(note).toHaveBeenLastCalledWith(expect.objectContaining({ source: "ap", author: null }));
    note.mockClear();
    await screen.screenLocal(create({ to: ["https://x/bob"] }), "2", "https://pod/ann");
    expect(note).not.toHaveBeenCalled();
    await screen.screenLocal(create({ to: [PUBLIC] }), "3", "https://pod/ann");
    expect(note).toHaveBeenLastCalledWith(expect.objectContaining({ source: "local", author: "https://pod/ann" }));
  });

  it("gets nothing that a later rule refuses, on either network", async () => {
    const { note, screen } = screenWith();
    const store = new InMemoryMRFAdminStore(() => "2026-12-27T00:00:00.000Z");
    await ensureDefaultModuleConfigs(store, () => "2026-12-27T00:00:00.000Z");
    const links = new InMemoryDomainReputationStore();
    await links.addDomain("spam.example", false);
    const module = (await store.getModuleConfig("domain-reputation"))!;
    await store.setModuleConfig("domain-reputation", { ...module, enabled: true, mode: "enforce", config: { ...module.config, action: "filter" } });
    const evaluator = new SpamEvaluator(() => store, null, links, screen);
    const words = (host: string) => create({ to: [PUBLIC] }, {}, `<p>look <a href="https://${host}/buy">here</a></p>`);
    const ap = (host: string) => evaluator.evaluateAp({ activityId: `https://x/${host}`, actorUri: "https://x/ann", actorDocument: null, activity: words(host) });
    const at = (host: string) => {
      const uri = `https://${host}/buy`;
      const record = { $type: "app.bsky.feed.post", text: "look here", createdAt: "2026-12-27T00:00:00Z", facets: [{ index: { byteStart: 5, byteEnd: 9 }, features: [{ $type: "app.bsky.richtext.facet#link", uri }] }] };
      return evaluator.evaluateAt(buildEnvelopeFromAT({ did: "did:plc:x", collection: "app.bsky.feed.post", rkey: "1", record })!, { record });
    };
    expect(await ap("spam.example")).toMatchObject({ moduleId: "domain-reputation" });
    expect(await at("spam.example")).toMatchObject({ moduleId: "domain-reputation" });
    expect(note).not.toHaveBeenCalled();
    expect([await ap("fine.example"), await at("fine.example")]).toEqual([null, null]);
    expect(note.mock.calls.map(([post]) => post.source)).toEqual(["ap", "at"]);
  });

  it("gets ATProto posts of public repos, and never a space's records", async () => {
    const { note, screen } = screenWith();
    await screen.screenLocalAtproto({ text: "for members" }, null, [], "at://did:plc:me/space/1");
    expect(note).not.toHaveBeenCalled();
    const evaluator = new SpamEvaluator(() => null, null, null, screen);
    const receive = (record: Record<string, unknown>, edit = false) => {
      const envelope = buildEnvelopeFromAT({ did: "did:plc:x", collection: "app.bsky.feed.post", rkey: "1", record: { $type: "app.bsky.feed.post", createdAt: "2026-12-27T00:00:00Z", ...record } })!;
      return edit ? evaluator.screenAtContentTerms(envelope, record) : evaluator.evaluateAt(envelope, { record });
    };
    await receive({ text: "hello", labels: { values: [{ val: "!no-unauthenticated" }] } });
    await receive({ text: "a blockedword" });
    await receive({ text: "a blockedword" }, true);
    expect(note).not.toHaveBeenCalled();
    await receive({ text: "hello, edited" }, true);
    expect(note).toHaveBeenCalledTimes(1);
    note.mockClear();
    await receive({ text: "hello" });
    expect(note).toHaveBeenLastCalledWith(expect.objectContaining({ source: "at", author: "did:plc:x" }));
    let result: object | null = null;
    const gateway = new DefaultAtWriteGateway({
      normalizer: new DefaultAtWriteNormalizer(), policyGate: { evaluate: async () => ({ decision: "ACCEPT" }) } as never,
      writeService: { applyClientMutation: async () => undefined } as never,
      resultStore: { waitForResult: async () => result } as never, contentTerms: () => screen,
    });
    // Addressed by handle, as clients may.
    const write = () => gateway.createRecord({ repo: "me.example", collection: "app.bsky.feed.post", record: { $type: "app.bsky.feed.post", text: "mine", createdAt: "2026-12-27T00:00:00Z" } }, { canonicalAccountId: "acct", did: "did:plc:me", handle: "me.example" } as never);
    await expect(write()).rejects.toThrow();
    expect(note).toHaveBeenCalledTimes(1);
    result = { uri: "at://did:plc:me/app.bsky.feed.post/1", cid: "c" };
    await write();
    expect(note).toHaveBeenLastCalledWith(expect.objectContaining({ source: "local", author: "did:plc:me" }));
  });
});

describe("switching it on", () => {
  const choice = new AuthorChoice({ ap: { fetch: async () => ({ ok: false, status: 0, reason: "" }) }, appView: async () => null });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("takes a key, and can be switched off", async () => {
    const on = async (env: Record<string, string>, reads: AuthorChoice | null = choice) => await ContentTermScreen.fromEnv(null, env, reads).harmReport() !== null;
    expect(await on({ OPENAI_API_KEY: "key" })).toBe(true);
    expect(await on({})).toBe(false);
    expect(await on({ OPENAI_API_KEY: "key", CONTENT_HARM_MODE: "off" })).toBe(false);
    expect(await on({ OPENAI_API_KEY: "key" }, null)).toBe(false);
  });
});

describe("the harm classifier", () => {
  it("finds a post suspect from one question's line, at any length of its vector", () => {
    const row = (values: number[], cut: number) => ({ cut, scale: 0.001, weights: Buffer.from(Int16Array.from(values).buffer).toString("base64") });
    const suspect = suspicion({ dims: 2, questions: { hate: row([1000, 0, 0], 0.9), rude: row([0, 1000, 500], 1.4) } });
    expect([[5, 0], [0, 0.1], [3, 3]].map((vector) => suspect(vector).suspect)).toEqual([true, true, false]);
    expect(() => suspicion({ dims: 3, questions: { hate: row([1], 0) } })).toThrow("don't fit");
    expect(suspicion()(Array.from({ length: 768 }, () => 1))).toEqual({ suspect: expect.any(Boolean) });
    expect(() => suspicion()([1])).toThrow("Expected 768");
  });
});
