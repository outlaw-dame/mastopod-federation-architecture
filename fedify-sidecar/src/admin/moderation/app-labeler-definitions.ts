/**
 * What a labeler says its labels mean, for apps: the app.bsky.labeler.service
 * record ("self") in the labeler's own repo, read from its PDS (DID document
 * #atproto_pds), never from an AppView. Apps use it to apply a viewer's
 * off / warn / hide choice per label, to know which labels are adult-only (and
 * so stay hidden until the viewer turns adult content on), and to show a "Why?"
 * sheet with the labeler's own name and description for a label.
 *
 * The global label values every Bluesky client knows (porn, sexual, nudity,
 * graphic-media and the system values !hide, !warn, !no-unauthenticated) are not
 * declared in labeler records, so they come back separately, with the behaviour
 * @atproto/api's moderation code gives them.
 *
 * Cached per labeler (1 hour by default, a failed read backs off), read in
 * parallel within the caller's time budget.
 */
import { cleanText } from "../../utils/textSanitize.js";

export type LabelSeverity = "inform" | "alert" | "none";
export type LabelBlurs = "content" | "media" | "none";
export type LabelSetting = "ignore" | "warn" | "hide";

export interface LabelValueDefinitionView {
  identifier: string;
  severity: LabelSeverity;
  blurs: LabelBlurs;
  defaultSetting: LabelSetting;
  adultOnly: boolean;
  locales: Array<{ lang: string; name: string; description: string }>;
}

export interface GlobalLabelDefinitionView {
  identifier: string;
  /** Whether a viewer may change the setting. */
  configurable: boolean;
  defaultSetting: LabelSetting;
  adultOnly: boolean;
  blurs: LabelBlurs;
  severity: LabelSeverity;
  /** Whether the Bluesky app honours it when an author applies it to their own post. */
  selfApplicable: boolean;
}

/** As in @atproto/api 0.34 moderation/const/labels.ts (flags `adult`, `no-self`, `configurable`). */
export const GLOBAL_LABEL_DEFINITIONS: readonly GlobalLabelDefinitionView[] = Object.freeze([
  { identifier: "!hide", configurable: false, defaultSetting: "hide", adultOnly: false, blurs: "content", severity: "alert", selfApplicable: false },
  { identifier: "!warn", configurable: false, defaultSetting: "warn", adultOnly: false, blurs: "content", severity: "none", selfApplicable: false },
  { identifier: "!no-unauthenticated", configurable: false, defaultSetting: "hide", adultOnly: false, blurs: "content", severity: "none", selfApplicable: true },
  { identifier: "porn", configurable: true, defaultSetting: "hide", adultOnly: true, blurs: "media", severity: "none", selfApplicable: true },
  { identifier: "sexual", configurable: true, defaultSetting: "warn", adultOnly: true, blurs: "media", severity: "none", selfApplicable: true },
  { identifier: "nudity", configurable: true, defaultSetting: "ignore", adultOnly: false, blurs: "media", severity: "none", selfApplicable: true },
  { identifier: "graphic-media", configurable: true, defaultSetting: "warn", adultOnly: true, blurs: "media", severity: "none", selfApplicable: true },
] satisfies GlobalLabelDefinitionView[]);

export type LabelerDefinitionsStatus = "ok" | "not_found" | "unavailable" | "backoff" | "timeout";

export interface LabelerDefinitionsView {
  did: string;
  status: LabelerDefinitionsStatus;
  /** Label values the labeler says it may apply. */
  labelValues: string[];
  /** The labeler's own definitions for its custom values. */
  definitions: LabelValueDefinitionView[];
}

export interface LabelerDefinitionsReaderOptions {
  /** The record, or null when the repo has none; throws when it cannot be read. */
  getRecord: (did: string, collection: string, rkey: string) => Promise<{ value: Record<string, unknown> } | null>;
  now?: () => number;
  ttlMs?: number;
  notFoundTtlMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  maxEntries?: number;
}

const CUSTOM_VALUE = /^[a-z-]{1,100}$/u;
const ANY_VALUE = /^[a-z0-9!][a-z0-9-]{0,127}$/u;
const MAX_VALUES = 100;
const MAX_LOCALES = 20;
const SEVERITIES = new Set<LabelSeverity>(["inform", "alert", "none"]);
const BLURS = new Set<LabelBlurs>(["content", "media", "none"]);
const SETTINGS = new Set<LabelSetting>(["ignore", "warn", "hide"]);

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Bounded, validated reading of an app.bsky.labeler.service record's policies. */
export function parseLabelerPolicies(record: unknown): { labelValues: string[]; definitions: LabelValueDefinitionView[] } {
  const policies = asObject(asObject(record)?.["policies"]);
  const labelValues: string[] = [];
  for (const value of Array.isArray(policies?.["labelValues"]) ? (policies!["labelValues"] as unknown[]) : []) {
    if (typeof value === "string" && ANY_VALUE.test(value) && !labelValues.includes(value)) labelValues.push(value);
    if (labelValues.length >= MAX_VALUES) break;
  }
  const definitions: LabelValueDefinitionView[] = [];
  const rawDefinitions = Array.isArray(policies?.["labelValueDefinitions"]) ? (policies!["labelValueDefinitions"] as unknown[]) : [];
  for (const raw of rawDefinitions.slice(0, MAX_VALUES)) {
    const def = asObject(raw);
    const identifier = def?.["identifier"];
    const severity = def?.["severity"];
    const blurs = def?.["blurs"];
    const defaultSetting = def?.["defaultSetting"] ?? "warn";
    if (typeof identifier !== "string" || !CUSTOM_VALUE.test(identifier) ||
        definitions.some((existing) => existing.identifier === identifier) ||
        typeof severity !== "string" || !SEVERITIES.has(severity as LabelSeverity) ||
        typeof blurs !== "string" || !BLURS.has(blurs as LabelBlurs) ||
        typeof defaultSetting !== "string" || !SETTINGS.has(defaultSetting as LabelSetting)) continue;
    const locales: LabelValueDefinitionView["locales"] = [];
    for (const rawLocale of Array.isArray(def!["locales"]) ? (def!["locales"] as unknown[]).slice(0, MAX_LOCALES) : []) {
      const locale = asObject(rawLocale);
      const lang = cleanText(locale?.["lang"], 16);
      const name = cleanText(locale?.["name"], 64);
      const description = cleanText(locale?.["description"], 2000, { multiline: true });
      if (lang && name) locales.push({ lang, name, description: description ?? "" });
    }
    definitions.push({
      identifier,
      severity: severity as LabelSeverity,
      blurs: blurs as LabelBlurs,
      defaultSetting: defaultSetting as LabelSetting,
      adultOnly: def!["adultOnly"] === true,
      locales,
    });
  }
  return { labelValues, definitions };
}

interface CacheEntry {
  expiresAt: number;
  view: LabelerDefinitionsView;
}

export class LabelerDefinitionsReader {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, { until: number; count: number }>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly notFoundTtlMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly maxEntries: number;

  constructor(private readonly options: LabelerDefinitionsReaderOptions) {
    this.now = options.now ?? Date.now;
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 60 * 60_000);
    this.notFoundTtlMs = Math.max(1_000, options.notFoundTtlMs ?? 10 * 60_000);
    this.backoffBaseMs = Math.max(100, options.backoffBaseMs ?? 60_000);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options.backoffMaxMs ?? 30 * 60_000);
    this.maxEntries = Math.max(16, options.maxEntries ?? 1_000);
  }

  async read(dids: readonly string[], budgetMs = 3_000): Promise<LabelerDefinitionsView[]> {
    const views = new Map<string, LabelerDefinitionsView>();
    const pending: Array<Promise<void>> = [];
    const now = this.now();
    for (const did of dids) {
      const cached = this.cache.get(did);
      if (cached && cached.expiresAt > now) {
        views.set(did, cached.view);
        continue;
      }
      const failure = this.failures.get(did);
      if (failure && failure.until > now) {
        views.set(did, empty(did, "backoff"));
        continue;
      }
      pending.push(this.load(did).then((view) => { views.set(did, view); }));
    }
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(50, budgetMs)); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    return dids.map((did) => views.get(did) ?? empty(did, "timeout"));
  }

  private async load(did: string): Promise<LabelerDefinitionsView> {
    try {
      const record = await this.options.getRecord(did, "app.bsky.labeler.service", "self");
      const view: LabelerDefinitionsView = record
        ? { did, status: "ok", ...parseLabelerPolicies(record.value) }
        : empty(did, "not_found");
      this.failures.delete(did);
      this.remember(did, view, record ? this.ttlMs : this.notFoundTtlMs);
      return view;
    } catch {
      const count = (this.failures.get(did)?.count ?? 0) + 1;
      this.failures.set(did, {
        count,
        until: this.now() + Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(count - 1, 16)),
      });
      return empty(did, "unavailable");
    }
  }

  private remember(did: string, view: LabelerDefinitionsView, ttl: number): void {
    this.cache.delete(did);
    this.cache.set(did, { view, expiresAt: this.now() + ttl });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

function empty(did: string, status: LabelerDefinitionsStatus): LabelerDefinitionsView {
  return { did, status, labelValues: [], definitions: [] };
}
