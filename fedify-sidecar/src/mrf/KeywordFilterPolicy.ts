import { randomUUID } from "node:crypto";
import type { MRFAdminStore } from "../admin/mrf/store.js";
import type { MRFMode } from "../admin/mrf/types.js";
import { unmask } from "../content-terms/Disguise.js";
import {
  keywordFilterRegistration,
  withoutRetiredKeywordSettings,
  type KeywordFilterConfig,
  type KeywordRule,
} from "../admin/mrf/registry/modules/keyword-filter.js";

export interface KeywordFilterInput {
  activityId: string;
  actorUri: string;
  protocol?: "ap" | "at";
  /** Plain text (HTML stripped). Null when the activity carries no content body. */
  text: string | null;
  hashtags?: readonly string[];
  originHost?: string;
  visibility?: "public" | "unlisted" | "followers" | "direct" | "unknown";
}

export interface KeywordFilterDecision {
  moduleId: "keyword-filter";
  traceId: string;
  mode: MRFMode;
  desiredAction: "label" | "filter" | "reject";
  appliedAction: "accept" | "label" | "filter" | "reject";
  matchedPattern: string;
  matchedField?: "text" | "hashtag";
  reason?: string;
}

// ---------------------------------------------------------------------------
// Literal matching
// ---------------------------------------------------------------------------

const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;

function buildRuleRegex(rule: KeywordRule): RegExp {
  const escaped = rule.pattern.replace(ESCAPE_RE, "\\$&");
  const body = rule.wholeWord ? `(?<![\\\p{L}\\\p{M}\\\p{N}_])${escaped}(?![\\\p{L}\\\p{M}\\\p{N}_])` : escaped;
  return new RegExp(body, rule.caseSensitive ? "u" : "iu");
}

interface MatchResult {
  pattern: string;
  field: "text" | "hashtag";
}

const MAX_TEXT = 32_768;
const MAX_TAGS = 64;
const TAG = /^[\p{L}\p{M}\p{N}_]+$/u;
function tagsFor(text: string, supplied: readonly string[] = []): string[] {
  const tags = new Set<string>();
  const addTag = (raw: string) => {
    if (typeof raw !== "string" || raw.length > 129 || tags.size >= MAX_TAGS) return;
    const tag = raw.replace(/^#/u, "").normalize("NFKC");
    if (TAG.test(tag)) tags.add(tag);
  };
  for (const raw of supplied.slice(0, MAX_TAGS)) addTag(raw);
  for (const match of text.matchAll(/(?<![\p{L}\p{M}\p{N}_/#])#([\p{L}\p{M}\p{N}_]{1,128})(?![\p{L}\p{M}\p{N}_])/gu)) {
    addTag(match[1]!);
    if (tags.size >= MAX_TAGS) break;
  }
  return [...tags];
}

/** The texts a rule that ignores case is looked for in when the post disguises its words (see Disguise.ts). */
const undisguised = (text: string, post: string = text) =>
  unmask(text, (character) => character.normalize("NFKC").toLowerCase(), post).map((version) => version.text);

/** `others`: the text with its disguises undone; a case-sensitive rule asks for exact letters, so it reads only the text itself. */
function literalMatch(
  rule: KeywordRule, text: string, tags: readonly string[], others: readonly string[], otherTags: readonly string[],
): MatchResult | null {
  if (rule.pattern.startsWith("#")) {
    const pattern = rule.pattern.slice(1).normalize("NFKC");
    const found = rule.caseSensitive
      ? tags.includes(pattern)
      : [...tags, ...otherTags].some(tag => tag.toLowerCase() === pattern.toLowerCase());
    return found ? { pattern: rule.pattern, field: "hashtag" } : null;
  }
  try {
    const wanted = buildRuleRegex(rule);
    const found = wanted.test(text) || (!rule.caseSensitive && others.some((other) => wanted.test(other)));
    return found ? { pattern: rule.pattern, field: "text" } : null;
  }
  catch { return null; }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function evaluateKeywordFilter(
  mrfStore: MRFAdminStore | null,
  input: KeywordFilterInput,
  options?: { now?: () => string; requestId?: string },
): Promise<KeywordFilterDecision | null> {
  if (!mrfStore) return null;
  const text = (input.text ?? "").slice(0, MAX_TEXT).normalize("NFC");
  const others = undisguised(text);
  const tags = tagsFor(text, input.hashtags);
  const otherTags = [...new Set([...others.flatMap((other) => tagsFor(other)),
    ...tagsFor("", (input.hashtags ?? []).flatMap((tag) => undisguised(tag, [text, ...(input.hashtags ?? [])].join("\n"))))])];
  if (!text && !tags.length) return null;

  const moduleConfig = await mrfStore.getModuleConfig("keyword-filter");
  if (!moduleConfig || !moduleConfig.enabled) return null;

  const parsed = keywordFilterRegistration.validateAndNormalizeConfig(withoutRetiredKeywordSettings(moduleConfig.config).config, {
    existingConfig: keywordFilterRegistration.getDefaultConfig(),
    partial: true,
  });
  const config = parsed.config as KeywordFilterConfig;

  if (config.rules.length === 0) return null;
  if (text.length < config.minContentLength && !tags.length) return null;

  const rules = config.rules.filter(rule => !rule.protocol || rule.protocol === (input.protocol ?? "ap"));
  let match: MatchResult | null = null;
  for (const rule of rules) {
    match = literalMatch(rule, text, tags, others, otherTags);
    if (match) break;
  }
  if (!match) return null;

  const nowFn = options?.now ?? (() => new Date().toISOString());
  const timestamp = nowFn();
  const requestId = options?.requestId ?? randomUUID();
  const traceId = randomUUID();
  const desiredAction = config.action;
  const appliedAction = moduleConfig.mode === "enforce" ? desiredAction : "accept";

  let reason: string | undefined;
  if (config.traceReasons) {
    reason = match.field === "hashtag" ? `Keyword filter: hashtag matched configured pattern "${match.pattern}"`
      : `Keyword filter: content matched pattern "${match.pattern}"`;
  }

  await mrfStore.appendTrace({
    traceId,
    requestId,
    activityId: input.activityId,
    actorId: input.actorUri,
    originHost: input.originHost,
    visibility: input.visibility,
    moduleId: "keyword-filter",
    mode: moduleConfig.mode,
    action: desiredAction,
    reason,
    createdAt: timestamp,
    redacted: false,
  });

  return {
    moduleId: "keyword-filter",
    traceId,
    mode: moduleConfig.mode,
    desiredAction,
    appliedAction,
    matchedPattern: match.pattern,
    matchedField: match.field,
    reason,
  };
}
