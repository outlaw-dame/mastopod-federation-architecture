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
 * Cached per labeler (1 hour by default, a failed read backs off), read a few
 * at a time (below the repo reader's own in-flight cap, shared by every request)
 * within the caller's time budget. A read the repo reader refuses locally (its
 * own capacity, nothing sent) is not the labeler's failure and is not backed off.
 */
import { isLocalAtRemoteRepoRejection } from "../../at-adapter/blocks/AtRemoteRepoReader.js";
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
  /**
   * Labeler records read at once, across all requests. Keep it below the in-flight cap of the
   * reader behind getRecord, so this reader's own reads are never refused for capacity.
   */
  maxConcurrentReads?: number;
  /** Whether getRecord's error is a local capacity refusal (nothing sent), not the labeler failing. */
  isLocalRejection?: (error: unknown) => boolean;
}

/** Concurrent labeler reads by default: half the repo reader's default in-flight cap of 16. */
export const DEFAULT_LABELER_DEFINITION_READS = 8;

/** A concurrency limit safely below a reader's in-flight cap (leaves room for a quarter of it, at least one). */
export function labelerReadConcurrencyFor(readerMaxInFlight: number): number {
  const cap = Math.max(1, Math.floor(readerMaxInFlight));
  return Math.max(1, Math.min(DEFAULT_LABELER_DEFINITION_READS, cap - Math.max(1, Math.ceil(cap / 4))));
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

interface PendingLoad {
  promise: Promise<LabelerDefinitionsView>;
  /** The latest deadline of the requests waiting for it; a load that gets its turn after it is skipped. */
  deadline: number;
}

export class LabelerDefinitionsReader {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly failures = new Map<string, { until: number; count: number }>();
  private readonly pending = new Map<string, PendingLoad>();
  private readonly waiting: Array<() => void> = [];
  private active = 0;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly notFoundTtlMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly maxEntries: number;
  private readonly maxConcurrentReads: number;
  private readonly isLocalRejection: (error: unknown) => boolean;

  constructor(private readonly options: LabelerDefinitionsReaderOptions) {
    this.now = options.now ?? Date.now;
    this.ttlMs = Math.max(1_000, options.ttlMs ?? 60 * 60_000);
    this.notFoundTtlMs = Math.max(1_000, options.notFoundTtlMs ?? 10 * 60_000);
    this.backoffBaseMs = Math.max(100, options.backoffBaseMs ?? 60_000);
    this.backoffMaxMs = Math.max(this.backoffBaseMs, options.backoffMaxMs ?? 30 * 60_000);
    this.maxEntries = Math.max(16, options.maxEntries ?? 1_000);
    const reads = options.maxConcurrentReads ?? DEFAULT_LABELER_DEFINITION_READS;
    this.maxConcurrentReads = Number.isFinite(reads) ? Math.max(1, Math.floor(reads)) : DEFAULT_LABELER_DEFINITION_READS;
    this.isLocalRejection = options.isLocalRejection ?? isLocalAtRemoteRepoRejection;
  }

  async read(dids: readonly string[], budgetMs = 3_000): Promise<LabelerDefinitionsView[]> {
    const views = new Map<string, LabelerDefinitionsView>();
    const waits: Array<Promise<void>> = [];
    const now = this.now();
    const budget = Math.max(50, budgetMs);
    const deadline = now + budget;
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
      waits.push(this.loadQueued(did, deadline).then((view) => { views.set(did, view); }));
    }
    if (waits.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(waits),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, budget); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    return dids.map((did) => views.get(did) ?? empty(did, "timeout"));
  }

  /** One read per labeler at a time (requests share it), behind the concurrency limit. */
  private loadQueued(did: string, deadline: number): Promise<LabelerDefinitionsView> {
    const existing = this.pending.get(did);
    if (existing) {
      existing.deadline = Math.max(existing.deadline, deadline);
      return existing.promise;
    }
    const entry: PendingLoad = { deadline, promise: Promise.resolve(empty(did, "timeout")) };
    entry.promise = (async () => {
      await this.acquire();
      try {
        // Its turn came after every request waiting for it gave up: nothing is read, nothing backed off.
        if (this.now() >= entry.deadline) return empty(did, "timeout");
        return await this.load(did);
      } finally {
        this.release();
        this.pending.delete(did);
      }
    })();
    this.pending.set(did, entry);
    return entry.promise;
  }

  private acquire(): Promise<void> {
    if (this.active < this.maxConcurrentReads) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => { this.waiting.push(resolve); });
  }

  private release(): void {
    const next = this.waiting.shift();
    // The slot passes straight to the next waiter, so `active` stays the same.
    if (next) next();
    else this.active -= 1;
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
    } catch (error) {
      // Refused here for capacity, nothing sent: the labeler did not fail, so no back-off.
      if (this.isLocalRejection(error)) return empty(did, "unavailable");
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
