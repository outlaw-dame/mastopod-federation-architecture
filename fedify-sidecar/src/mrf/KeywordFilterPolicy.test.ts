import { describe, expect, it } from "vitest";
import { ensureDefaultModuleConfigs } from "../admin/mrf/bootstrap.js";
import { InMemoryMRFAdminStore } from "../admin/mrf/store.memory.js";
import { keywordFilterRegistration, type KeywordFilterConfig, type KeywordRule } from "../admin/mrf/registry/modules/keyword-filter.js";
import { evaluateKeywordFilter } from "./KeywordFilterPolicy.js";

const NOW = () => "2026-04-28T12:00:00.000Z";

function rule(opts: Partial<KeywordRule> & { pattern: string }): KeywordRule {
  return {
    wholeWord: false,
    caseSensitive: false,
    ...opts,
  };
}

async function makeStore(
  overrides: Partial<KeywordFilterConfig> | Record<string, unknown> = {},
  mode: "dry-run" | "enforce" = "enforce",
) {
  const mrf = new InMemoryMRFAdminStore(NOW);
  await ensureDefaultModuleConfigs(mrf, NOW);
  const current = await mrf.getModuleConfig("keyword-filter");
  if (!current) throw new Error("keyword-filter module missing from registry");
  await mrf.setModuleConfig("keyword-filter", {
    ...current,
    enabled: true,
    mode,
    config: { ...current.config, ...overrides },
  });
  return mrf;
}

const BASE_INPUT = {
  activityId: "https://remote.example/activities/1",
  actorUri: "https://remote.example/users/alice",
};

// ---------------------------------------------------------------------------
// Null / disabled guards
// ---------------------------------------------------------------------------

describe("evaluateKeywordFilter — null / disabled guards", () => {
  it("returns null when mrfStore is null", async () => {
    const result = await evaluateKeywordFilter(null, { ...BASE_INPUT, text: "buy now at spam.example" });
    expect(result).toBeNull();
  });

  it("returns null when text is null", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: null })).toBeNull();
  });

  it("returns null when text is empty string", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "" })).toBeNull();
  });

  it("returns null when module is disabled", async () => {
    const mrf = new InMemoryMRFAdminStore(NOW);
    await ensureDefaultModuleConfigs(mrf, NOW);
    const current = await mrf.getModuleConfig("keyword-filter");
    if (!current) throw new Error("missing");
    await mrf.setModuleConfig("keyword-filter", {
      ...current,
      enabled: false,
      config: { ...current.config, rules: [rule({ pattern: "spam" })] },
    });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "this is spam" })).toBeNull();
  });

  it("returns null when rules list is empty", async () => {
    const mrf = await makeStore({ rules: [] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "this is spam" })).toBeNull();
  });

  it("returns null when text is shorter than minContentLength", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })], minContentLength: 100 });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "spam" })).toBeNull();
  });

  it("returns null when no rule matches", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "crypto" }), rule({ pattern: "buy now" })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "just a normal post" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Literal matching
// ---------------------------------------------------------------------------

describe("evaluateKeywordFilter — literal matching", () => {
  it("matches a simple substring case-insensitively by default", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "buy now" })] });
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "BUY NOW while stocks last!" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.matchedPattern).toBe("buy now");
  });

  it("does NOT match when caseSensitive=true and case differs", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "Spam", caseSensitive: true })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "this is spam content" }, { now: NOW })).toBeNull();
  });

  it("matches when caseSensitive=true and case is exact", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "Spam", caseSensitive: true })] });
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "This is Spam" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.matchedPattern).toBe("Spam");
  });

  it("does NOT match when wholeWord=true and pattern is mid-word", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "cat", wholeWord: true })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "concatenation is a concept" }, { now: NOW })).toBeNull();
  });

  it("matches when wholeWord=true and word is isolated", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "cat", wholeWord: true })] });
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "My cat sat on the mat" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.matchedPattern).toBe("cat");
  });

  it("treats regex metacharacters as literals (escapes pattern)", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "buy.now" })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "buyXnow is not a thing" }, { now: NOW })).toBeNull();
    const match = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, activityId: "h://r/2", text: "please buy.now immediately" }, { now: NOW });
    expect(match).not.toBeNull();
    expect(match!.matchedPattern).toBe("buy.now");
  });

  it("returns the first matching rule (first-rule-wins ordering)", async () => {
    const mrf = await makeStore({
      rules: [rule({ pattern: "safe" }), rule({ pattern: "spam" }), rule({ pattern: "buy now" })],
    });
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "this is spam and you should buy now" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.matchedPattern).toBe("spam");
  });
});

// ---------------------------------------------------------------------------
// Rules stored by earlier versions, which could also match by meaning
// ---------------------------------------------------------------------------

describe("evaluateKeywordFilter — stored rules from earlier versions", () => {
  const old = (pattern: string, semantic: boolean) =>
    ({ pattern, semantic, similarityThreshold: 0.75, wholeWord: false, caseSensitive: false });

  it("keeps exact and hashtag rules working and leaves out the ones that matched by meaning", async () => {
    const mrf = await makeStore({
      matchStrategy: "best",
      rules: [old("financial scam", true), old("buy now", false), old("#deepfake", true)],
      action: "label",
    });
    const evaluate = (text: string) => evaluateKeywordFilter(mrf, { ...BASE_INPUT, text }, { now: NOW });
    expect(await evaluate("buy now, exclusive")).toMatchObject({ matchedPattern: "buy now", appliedAction: "label" });
    expect(await evaluate("another #Deepfake")).toMatchObject({ matchedPattern: "#deepfake", matchedField: "hashtag" });
    // The retired rule doesn't turn into an exact one.
    expect(await evaluate("that was a financial scam")).toBeNull();
  });

  it("refuses a new rule that matches by meaning, and says what to use instead", () => {
    const patch = (rules: unknown[]) => keywordFilterRegistration.validateAndNormalizeConfig({ rules }, {
      partial: true, existingConfig: keywordFilterRegistration.getDefaultConfig(),
    }).config;
    expect(() => patch([old("financial scam", true)])).toThrow(/retired.*exact phrase or a #hashtag/);
    expect(patch([old("financial scam", false)]).rules)
      .toEqual([{ pattern: "financial scam", wholeWord: false, caseSensitive: false }]);
  });

  it("leaves retired rules out when another setting of an old config is edited", () => {
    const existingConfig = { ...keywordFilterRegistration.getDefaultConfig(), rules: [old("a", true), old("b", false)] };
    const { config } = keywordFilterRegistration.validateAndNormalizeConfig({ action: "label" }, {
      partial: true, existingConfig: existingConfig as unknown as KeywordFilterConfig,
    });
    expect(config).toMatchObject({ action: "label", rules: [{ pattern: "b" }] });
    expect(config.rules).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Enforce vs dry-run mode
// ---------------------------------------------------------------------------

describe("evaluateKeywordFilter — mode handling", () => {
  it("applies configured action in enforce mode", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })], action: "filter" }, "enforce");
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "this is spam" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.appliedAction).toBe("filter");
    expect(result!.desiredAction).toBe("filter");
  });

  it("applies accept in dry-run mode regardless of configured action", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })], action: "reject" }, "dry-run");
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "this is spam" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.desiredAction).toBe("reject");
    expect(result!.appliedAction).toBe("accept");
  });
});

// ---------------------------------------------------------------------------
// Trace
// ---------------------------------------------------------------------------

describe("evaluateKeywordFilter — trace", () => {
  it("writes a trace entry on a literal match", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })] });
    await evaluateKeywordFilter(
      mrf,
      { ...BASE_INPUT, activityId: "https://remote.example/activities/trace-test", text: "this is spam" },
      { now: NOW, requestId: "req-kw-trace" },
    );
    const traces = await mrf.listTraces({ limit: 10 });
    const trace = traces.items.find((t) => t.moduleId === "keyword-filter");
    expect(trace).toBeDefined();
    expect(trace!.activityId).toBe("https://remote.example/activities/trace-test");
  });

  it("omits reason when traceReasons=false", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })], traceReasons: false });
    const result = await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "spam content" }, { now: NOW });
    expect(result).not.toBeNull();
    expect(result!.reason).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// minContentLength boundary
// ---------------------------------------------------------------------------

describe("evaluateKeywordFilter — minContentLength", () => {
  it("evaluates content exactly at minContentLength", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })], minContentLength: 4 });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "spam" }, { now: NOW })).not.toBeNull();
  });

  it("skips content one char below minContentLength", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "spam" })], minContentLength: 5 });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "spam" }, { now: NOW })).toBeNull();
  });
});

describe("structured hashtags", () => {
  it("matches explicit metadata tags even without body text; never matches a longer tag", async () => {
    const store = await makeStore({ rules: [rule({ pattern: "#misogynoir" })], action: "label" });
    expect(await evaluateKeywordFilter(store, { ...BASE_INPUT, text: null, hashtags: ["#MISOGYNOIR"] })).toMatchObject({ matchedField: "hashtag" });
    expect(await evaluateKeywordFilter(store, { ...BASE_INPUT, text: "#misogynoirawareness" })).toBeNull();
    expect(await evaluateKeywordFilter(store, { ...BASE_INPUT, text: "#misogynoir" })).toMatchObject({ matchedField: "hashtag" });
  });
  it("matches Unicode word boundaries without matching a substring of a word", async () => {
    const store = await makeStore({ rules: [rule({ pattern: "猫", wholeWord: true })] });
    expect(await evaluateKeywordFilter(store, { ...BASE_INPUT, text: "猫" })).not.toBeNull();
    expect(await evaluateKeywordFilter(store, { ...BASE_INPUT, text: "小猫咪" })).toBeNull();
  });
});

describe("evaluateKeywordFilter — disguised words", () => {
  it("matches a phrase or hashtag written with hidden characters, look-alike letters or letters set apart", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "casino", wholeWord: true }), rule({ pattern: "#casino" })] });
    for (const text of ["best cas\u200bino", "best c\u0430sin\u043e", "best c a s i n o", "best \u1d04\u1d00\ua731\u026a\u0274\u1d0f"]) {
      expect((await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text }))?.matchedPattern, text).toBe("casino");
    }
    expect((await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: null, hashtags: ["c\u0430sino"] }))?.matchedField).toBe("hashtag");
  });

  it("reads a case-sensitive rule exactly as written", async () => {
    const mrf = await makeStore({ rules: [rule({ pattern: "casino", caseSensitive: true })] });
    expect(await evaluateKeywordFilter(mrf, { ...BASE_INPUT, text: "cas\u200bino" })).toBeNull();
    // A hashtag too, whatever else is hidden in the post.
    const tags = await makeStore({ rules: [rule({ pattern: "#tag", caseSensitive: true })] });
    expect(await evaluateKeywordFilter(tags, { ...BASE_INPUT, text: "#TAG hello\u200b" })).toBeNull();
    expect(await evaluateKeywordFilter(tags, { ...BASE_INPUT, text: "#tag hello\u200b" })).not.toBeNull();
  });
});
