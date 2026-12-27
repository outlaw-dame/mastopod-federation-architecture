import { z } from "zod";
import type { ModuleRegistration } from "../types.js";
import { rejectUnknownKeys } from "../common.js";

export interface KeywordRule {
  /** The literal text to match, or `#tag` to match a whole hashtag. Must not be empty. */
  pattern: string;
  /** Existing operator rules without a scope retain shared spam-signal behavior. */
  protocol?: "ap" | "at";
  /** Matches at word boundaries only. */
  wholeWord: boolean;
  /** Case-sensitive matching. */
  caseSensitive: boolean;
}

export interface KeywordFilterConfig {
  /** Ordered list of keyword rules. First matching rule triggers the action. */
  rules: KeywordRule[];
  /** Minimum content length in chars (HTML-stripped) before any matching. 0 = check all. */
  minContentLength: number;
  action: "label" | "filter" | "reject";
  traceReasons: boolean;
}

/** Rules could once match by meaning (`semantic: true`), through a small language model that ran on
 * every post. That model is retired. */
export const RETIRED_SEMANTIC_RULE_MESSAGE =
  "Rules that match by meaning (semantic: true) are retired. Use an exact phrase or a #hashtag rule.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A stored rule that only ever matched by meaning. A hashtag rule always matched exactly, whatever its flag. */
function isRetiredSemanticRule(rule: unknown): boolean {
  return isRecord(rule) && rule["semantic"] === true &&
    !(typeof rule["pattern"] === "string" && rule["pattern"].startsWith("#"));
}

/** Read a config stored by an earlier version: leave out the rules that matched by meaning, and the
 * settings only they used. Such a rule never becomes an exact rule, which would change what it catches. */
export function withoutRetiredKeywordSettings<T extends Record<string, unknown>>(
  stored: T,
): { config: T; retiredRules: number } {
  const { matchStrategy: _matchStrategy, ...config } = stored;
  if (!Array.isArray(config["rules"])) return { config: config as T, retiredRules: 0 };
  const all: unknown[] = config["rules"];
  const rules = all.filter((rule) => !isRetiredSemanticRule(rule)).map((rule) => {
    if (!isRecord(rule)) return rule;
    const { semantic: _semantic, similarityThreshold: _similarityThreshold, ...kept } = rule;
    return kept;
  });
  return { config: { ...config, rules } as unknown as T, retiredRules: all.length - rules.length };
}

const keywordRuleSchema = z
  .object({
    pattern: z.string().min(1).max(500),
    protocol: z.enum(["ap", "at"]).optional(),
    wholeWord: z.boolean().default(false),
    caseSensitive: z.boolean().default(false),
    // Still accepted from clients that send every field, and not kept.
    semantic: z.literal(false, { errorMap: () => ({ message: RETIRED_SEMANTIC_RULE_MESSAGE }) }).optional(),
    similarityThreshold: z.number().min(0).max(1).optional(),
  })
  .strict();

const fullSchema = z
  .object({
    rules: z.array(keywordRuleSchema).max(1_000),
    minContentLength: z.number().int().min(0).max(10_000),
    action: z.enum(["label", "filter", "reject"]),
    traceReasons: z.boolean(),
  })
  .strict();

const patchSchema = fullSchema.partial().strict();

const defaultConfig: KeywordFilterConfig = {
  rules: [],
  minContentLength: 0,
  action: "filter",
  traceReasons: true,
};

function normalizeRule(r: Partial<KeywordRule> & Pick<KeywordRule, "pattern">): KeywordRule {
  return {
    pattern: r.pattern,
    ...(r.protocol ? { protocol: r.protocol } : {}),
    wholeWord: r.wholeWord ?? false,
    caseSensitive: r.caseSensitive ?? false,
  };
}

function normalizeConfig(
  raw: Partial<KeywordFilterConfig>,
  existing?: KeywordFilterConfig,
): KeywordFilterConfig {
  const baseline = existing ? withoutRetiredKeywordSettings(existing as KeywordFilterConfig & Record<string, unknown>).config : defaultConfig;
  const rawRules = raw.rules ?? baseline.rules;
  return {
    rules: rawRules.map(normalizeRule),
    minContentLength: Math.max(0, Math.min(10_000, raw.minContentLength ?? baseline.minContentLength)),
    action: raw.action ?? baseline.action,
    traceReasons: raw.traceReasons ?? baseline.traceReasons,
  };
}

export const keywordFilterRegistration: ModuleRegistration<KeywordFilterConfig> = {
  manifest: {
    id: "keyword-filter",
    name: "Keyword Filter",
    version: "3.0.0",
    kind: "wasm",
    description:
      "Matches inbound activity content against an administrator-configured keyword list. Each rule matches an exact phrase (substring, whole-word, case-sensitive) or a whole hashtag. Applied to both ActivityPub and ATProto content.",
    allowedActions: ["label", "filter", "reject"],
    defaultMode: "dry-run",
    defaultPriority: 13,
    configSchemaVersion: 3,
  },

  getDefaultConfig() {
    return { ...defaultConfig, rules: [] };
  },

  validateAndNormalizeConfig(raw, opts = {}) {
    rejectUnknownKeys(raw, Object.keys(defaultConfig));
    const parsed = opts.partial ? patchSchema.parse(raw) : fullSchema.parse(raw);
    return { config: normalizeConfig(parsed as Partial<KeywordFilterConfig>, opts.existingConfig) };
  },

  validateMode(_mode, _config) {
    // No additional guardrails — the keyword list is the safety boundary.
  },

  getUIHints() {
    return {
      category: "spam",
      shortDescription:
        "Blocks or labels content matching administrator-configured phrases and hashtags.",
      docsUrl: "/docs/mrf/keyword-filter",
      supportsSimulator: true,
      supportsDryRun: true,
      supportsEnforce: true,
      supportsStopOnMatch: false,
      warnings: [
        "Rules with common short words can produce many false positives — use whole-word matching and review dry-run traces before enforcing.",
        "Keyword rules are instance-level moderation, not per-user filtering. All inbound content is evaluated against all active rules.",
        "Hashtag rules beginning with # match whole normalized tags.",
      ],
      invariants: [],
      safety: {
        requireSimulatorBeforeEnforce: true,
        enforceGuardrails: [],
      },
    };
  },

  getUIFields() {
    return [
      {
        key: "rules",
        label: "Keyword rules",
        description:
          "Ordered list of rules. Each specifies a phrase or #hashtag, and per-rule options. First matching rule wins.",
        type: "json",
        required: true,
        defaultValue: [],
        examples: [
          [{ pattern: "buy now", wholeWord: false, caseSensitive: false }],
          [{ pattern: "#cryptogiveaway", wholeWord: true, caseSensitive: false }],
        ],
      },
      {
        key: "minContentLength",
        label: "Minimum content length (chars)",
        description:
          "Activities with content shorter than this after HTML stripping are skipped. Set to 0 to evaluate all content.",
        type: "integer",
        required: true,
        min: 0,
        max: 10000,
        step: 1,
        defaultValue: 0,
      },
      {
        key: "action",
        label: "Decision action",
        description: "Action applied when content matches any rule.",
        type: "enum",
        required: true,
        defaultValue: "filter",
        options: [
          { value: "label", label: "Label" },
          { value: "filter", label: "Filter" },
          { value: "reject", label: "Reject" },
        ],
      },
      {
        key: "traceReasons",
        label: "Trace matched pattern",
        description: "Include the matched keyword pattern in moderation traces.",
        type: "boolean",
        required: true,
        defaultValue: true,
      },
    ];
  },
};
