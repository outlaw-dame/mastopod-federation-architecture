import { randomUUID } from "node:crypto";
import type { MRFAdminStore } from "../admin/mrf/store.js";
import type { MRFMode } from "../admin/mrf/types.js";
import {
  keywordFilterRegistration,
  type KeywordFilterConfig,
  type KeywordRule,
} from "../admin/mrf/registry/modules/keyword-filter.js";
import { tryEmbed } from "./embedding/EmbeddingModel.js";
import {
  cosineSimilarity,
  getCachedPatternEmbedding,
  setCachedPatternEmbedding,
} from "./embedding/cosineSimilarity.js";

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
  /** Set for semantic matches. */
  similarity?: number;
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

// ---------------------------------------------------------------------------
// Semantic matching helpers
// ---------------------------------------------------------------------------

async function getPatternEmbedding(pattern: string): Promise<Float32Array | null> {
  const cached = getCachedPatternEmbedding(pattern);
  if (cached) return cached;
  const embedding = await tryEmbed(pattern);
  if (embedding) setCachedPatternEmbedding(pattern, embedding);
  return embedding;
}

// ---------------------------------------------------------------------------
// Ordered evaluation — literal and semantic rules interleaved
// ---------------------------------------------------------------------------

interface MatchResult {
  pattern: string;
  similarity?: number;
  field?: "text" | "hashtag";
}

const MAX_TEXT = 32_768;
const MAX_TAGS = 64;
const MAX_WINDOWS = 12;
const MAX_SEMANTIC_RULES = 32;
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

function literalMatch(rule: KeywordRule, text: string, tags: string[]): MatchResult | null {
  if (rule.pattern.startsWith("#")) {
    const pattern = rule.pattern.slice(1).normalize("NFKC");
    const found = tags.some(tag => rule.caseSensitive ? tag === pattern : tag.toLowerCase() === pattern.toLowerCase());
    return found ? { pattern: rule.pattern, field: "hashtag" } : null;
  }
  try { return buildRuleRegex(rule).test(text) ? { pattern: rule.pattern, field: "text" } : null; }
  catch { return null; }
}

/** Bounded sentence-aware windows, with head/tail coverage for long articles.
 * No matching model input exceeds the existing model's 512 character limit.
 * A sampled article is not an exhaustive clean verdict. */
export function semanticWindows(text: string): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  if (normalized.length <= 512) return [normalized];
  const windows: string[] = [];
  for (let start = 0; start < normalized.length;) {
    let end = Math.min(start + 480, normalized.length);
    if (end < normalized.length) {
      const boundary = normalized.slice(start, end).search(/[.!?。！？\n][^.!?。！？\n]{0,95}$/u);
      if (boundary >= 160) end = start + boundary + 1;
    }
    // Avoid dividing a surrogate pair.
    if (end < normalized.length && /[\uD800-\uDBFF]/u.test(normalized[end - 1]!)) end--;
    windows.push(normalized.slice(start, end).trim());
    if (end >= normalized.length) break;
    start = Math.max(start + 1, end - 64);
  }
  if (windows.length <= MAX_WINDOWS) return [...new Set(windows)];
  return [...new Set(Array.from({ length: MAX_WINDOWS }, (_, i) =>
    windows[Math.round(i * (windows.length - 1) / (MAX_WINDOWS - 1))]!))];
}

async function bestSemanticMatch(rules: KeywordRule[], text: string): Promise<MatchResult | null> {
  const semantic = rules.filter(rule => rule.semantic && !rule.pattern.startsWith("#"));
  // Refuse silently partial rule coverage. Configuration validation also bounds this.
  if (!semantic.length || semantic.length > MAX_SEMANTIC_RULES) return null;
  const vectors: Float32Array[] = [];
  for (const window of semanticWindows(text)) {
    const vector = await tryEmbed(window);
    if (!vector) return null;
    vectors.push(vector);
  }
  let best: MatchResult | null = null;
  for (const rule of semantic) {
    const pattern = await getPatternEmbedding(rule.pattern);
    if (!pattern) return null;
    for (const vector of vectors) {
      if (vector.length !== pattern.length) return null;
      const score = cosineSimilarity(pattern, vector);
      if (!Number.isFinite(score)) return null;
      if (score >= rule.similarityThreshold && (best === null || score > best.similarity!))
        best = { pattern: rule.pattern, similarity: score, field: "text" };
    }
  }
  return best;
}

async function findFirstMatch(rules: KeywordRule[], text: string, tags: string[]): Promise<MatchResult | null> {
  // Content embedding is computed at most once per evaluation call, lazily on
  // the first semantic rule encountered. undefined = not yet attempted,
  // null = model unavailable (fail-open for all subsequent semantic rules).
  let contentEmb: Float32Array | null | undefined;

  for (const rule of rules) {
    if (!rule.semantic || rule.pattern.startsWith("#")) {
      const literal = literalMatch(rule, text, tags);
      if (literal) return literal;
    } else {
      // --- Semantic path ---
      if (contentEmb === undefined) {
        contentEmb = await tryEmbed(text); // null if model unavailable
      }
      if (!contentEmb) continue; // Model unavailable — skip semantic rules (fail-open).

      const patternEmb = await getPatternEmbedding(rule.pattern);
      if (!patternEmb) continue;

      const sim = cosineSimilarity(patternEmb, contentEmb);
      if (sim >= rule.similarityThreshold) return { pattern: rule.pattern, similarity: sim };
    }
  }
  return null;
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
  const tags = tagsFor(text, input.hashtags);
  if (!text && !tags.length) return null;

  const moduleConfig = await mrfStore.getModuleConfig("keyword-filter");
  if (!moduleConfig || !moduleConfig.enabled) return null;

  const parsed = keywordFilterRegistration.validateAndNormalizeConfig(moduleConfig.config, {
    existingConfig: keywordFilterRegistration.getDefaultConfig(),
    partial: true,
  });
  const config = parsed.config as KeywordFilterConfig;

  if (config.rules.length === 0) return null;
  if (text.length < config.minContentLength && !tags.length) return null;

  const rules = config.rules.filter(rule => !rule.protocol || rule.protocol === (input.protocol ?? "ap"));
  const match = config.matchStrategy === "best"
    ? rules.filter(rule => !rule.semantic || rule.pattern.startsWith("#")).map(rule => literalMatch(rule, text, tags)).find(Boolean)
      ?? await bestSemanticMatch(rules, text)
    : await findFirstMatch(rules, text, tags);
  if (!match) return null;

  const nowFn = options?.now ?? (() => new Date().toISOString());
  const timestamp = nowFn();
  const requestId = options?.requestId ?? randomUUID();
  const traceId = randomUUID();
  const desiredAction = config.action;
  const appliedAction = moduleConfig.mode === "enforce" ? desiredAction : "accept";

  let reason: string | undefined;
  if (config.traceReasons) {
    reason = match.field === "hashtag" ? `Keyword filter: hashtag matched configured pattern "${match.pattern}"` : match.similarity !== undefined
      ? `Keyword filter: content semantically matched pattern "${match.pattern}" (similarity ${match.similarity.toFixed(3)})`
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
    matchedField: match.field ?? "text",
    similarity: match.similarity,
    reason,
  };
}
