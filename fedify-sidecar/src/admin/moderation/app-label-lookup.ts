/**
 * Labeler labels for apps (Memory, Paper and other ActivityPods apps) to show
 * Bluesky-style moderation: for a batch of ATProto subjects (post URIs and
 * account DIDs) and the labelers the viewer subscribes to (Bluesky and Blacksky
 * by default), the labels each labeler currently applies, plus each labeler's
 * declared label definitions (severity, what it blurs, default setting,
 * adult-only) so the app can apply the viewer's off / warn / hide choices and
 * show a "Why?" sheet.
 *
 * Reads are bounded so a slow or failing labeler cannot stall a feed:
 *  - one com.atproto.label.queryLabels request per labeler per 25 subjects,
 *    labelers read in parallel (at most 4 at a time), at most 4 pages each;
 *  - one time budget for the whole request (default 1.5 s): whatever is not
 *    answered in time is listed as unavailable for that labeler (never as "no
 *    labels"), and the chunks that did arrive are cached for the next request;
 *  - answers cached in memory per (labeler, subject) for a short time (60 s by
 *    default, size-capped, oldest dropped first); labeler DID documents for
 *    5 minutes; a labeler that fails is skipped for a growing back-off;
 *  - every label's signature is checked against the labeler's #atproto_label
 *    key, and negations and expiries are applied exactly as the snapshot reader
 *    does (verified-subject-labels.ts): a later negation cancels an earlier
 *    label from the same labeler, an expired label is dropped (also when it
 *    expires while cached).
 *
 * Nothing about the viewer is sent to a labeler: only the subjects (public
 * ATProto records and DIDs, as any Bluesky client sends them) and the labeler's
 * own DID. Self-labels are the author's, not a labeler's, and come back in a
 * separate field when the sidecar already holds the record (search index).
 */
import type { Dispatcher } from "undici";
import { CID } from "multiformats/cid";
import { isValidDid } from "../../at-adapter/identity/HandleResolutionReader.js";
import { isNativeAtDocumentUri, isNativeAtPostUri } from "../../feed/NativeFeedReferences.js";
import { securePublicHttpsRequest } from "../../security/activitypub-egress-policy.js";
import { LABEL_QUERY_PAGE_LIMIT, readLabelQueryPage } from "./external-label-snapshot.js";
import { labelerDidDocumentUrl, resolveFreshLabelerAuthority } from "./labeler-did-resolution.js";
import type { LabelerAuthority } from "./labeler-authority.js";
import {
  evaluateVerifiedAccountLabels,
  evaluateVerifiedRecordLabelsAnyVersion,
  evaluateVerifiedSubjectLabels,
  type EffectiveSubjectLabel,
  type SubjectLabelResult,
} from "./verified-subject-labels.js";
import type { AtLabel } from "./types.js";

export const MAX_LABEL_SUBJECTS = 100;
export const MAX_LABELERS = 20;
const SUBJECTS_PER_QUERY = 25;
const MAX_PAGES_PER_QUERY = 4;
const LABELER_CONCURRENCY = 4;

type Transport = typeof securePublicHttpsRequest;

export interface LabelSubjectInput {
  uri: string;
  cid?: string;
}

interface ParsedSubject {
  uri: string;
  authorDid: string;
  record: boolean;
  cid?: string;
}

export type SubjectLabelerStatus = "ok" | "unavailable" | "backoff" | "timeout";

export interface SubjectLabelsAnswer {
  uri: string;
  cid?: string;
  /** Labels currently applied, from the labelers that answered. */
  labels: EffectiveSubjectLabel[];
  /** Labelers that could not be read for this subject (the app should not read "no labels" from them). */
  unavailable: string[];
  /** The author's own self-labels, when the sidecar holds the record; null = not known here. */
  selfLabels: string[] | null;
}

export interface LabelQueryAnswer {
  subjects: SubjectLabelsAnswer[];
  labelers: Array<{ did: string; status: SubjectLabelerStatus }>;
}

/** The author's self-labels as the sidecar holds them, with the CID of the version they came from. */
export interface HeldSelfLabels {
  selfLabels: string[];
  /** CID of the held copy; null when not known (then a CID-pinned subject gets no self-labels). */
  cid: string | null;
}

export interface AppLabelLookupOptions {
  resolve?: (did: string) => Promise<Readonly<LabelerAuthority>>;
  request?: Transport;
  now?: () => number;
  /**
   * Self-labels by record URI, from records the sidecar already holds. Missing = unknown.
   * A subject pinned to a CID gets them only when the held copy is that same version.
   */
  readSelfLabels?: (recordUris: string[], signal: AbortSignal) => Promise<Map<string, HeldSelfLabels>>;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  authorityTtlMs?: number;
  requestBudgetMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

interface CachedLabels {
  expiresAt: number;
  labels: EffectiveSubjectLabel[];
}

class BoundedTtlCache<V extends { expiresAt: number }> {
  private readonly entries = new Map<string, V>();
  constructor(private readonly maxEntries: number) {}
  get(key: string, now: number): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
  delete(key: string): void {
    this.entries.delete(key);
  }
  get size(): number {
    return this.entries.size;
  }
}

/** A subject the route takes: an account DID, or an app.bsky.feed.post / site.standard.document URI. */
export function parseLabelSubject(input: unknown): ParsedSubject | null {
  const entry = typeof input === "string" ? { uri: input } : input;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const uri = (entry as Record<string, unknown>)["uri"];
  const cid = (entry as Record<string, unknown>)["cid"];
  if (typeof uri !== "string" || uri.length > 2048) return null;
  if (cid !== undefined && (typeof cid !== "string" || cid.length > 256)) return null;
  if (isValidDid(uri)) {
    if (cid !== undefined) return null;
    try { labelerDidDocumentUrl(uri); } catch { return null; }
    return { uri, authorDid: uri, record: false };
  }
  if (!isNativeAtPostUri(uri) && !isNativeAtDocumentUri(uri)) return null;
  const authorDid = uri.slice("at://".length).split("/")[0] ?? "";
  if (!isValidDid(authorDid)) return null;
  if (typeof cid === "string") {
    try { if (CID.parse(cid).toString() !== cid) return null; } catch { return null; }
    return { uri, authorDid, record: true, cid };
  }
  return { uri, authorDid, record: true };
}

/** Labeler DIDs the route takes: did:plc or hostname did:web, no duplicates. */
export function parseLabelerDids(input: unknown): string[] | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_LABELERS) return null;
  const out: string[] = [];
  for (const did of input) {
    if (typeof did !== "string" || !isValidDid(did) || out.includes(did)) return null;
    try { labelerDidDocumentUrl(did); } catch { return null; }
    out.push(did);
  }
  return out;
}

/**
 * Self-labels for one record subject: an unpinned subject takes the held copy's labels; a
 * subject pinned to a CID takes them only when the held copy is that version (another
 * version's labels may differ, so they are "not known here").
 */
function heldSelfLabelsFor(subject: ParsedSubject, held: ReadonlyMap<string, HeldSelfLabels>): string[] | null {
  const found = held.get(subject.uri);
  if (!found) return null;
  if (subject.cid && found.cid !== subject.cid) return null;
  return [...found.selfLabels];
}

/** A subject's full identity: the same record URI pinned to different CIDs, or unpinned, are different subjects. */
function identityKey(subject: ParsedSubject): string {
  return `${subject.uri}\u0000${subject.cid ?? ""}`;
}

function subjectKey(labeler: string, subject: ParsedSubject): string {
  return `${labeler}\u0000${identityKey(subject)}`;
}

function stillCurrent(label: EffectiveSubjectLabel, now: number): boolean {
  if (label.exp === undefined) return true;
  const exp = Date.parse(label.exp);
  return !Number.isFinite(exp) || exp > now;
}

export class AppLabelLookup {
  private readonly cache: BoundedTtlCache<CachedLabels>;
  private readonly authorities: BoundedTtlCache<{ expiresAt: number; authority: Readonly<LabelerAuthority> }>;
  private readonly failures = new Map<string, { until: number; count: number }>();
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly authorityTtlMs: number;
  private readonly requestBudgetMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;

  constructor(private readonly options: AppLabelLookupOptions = {}) {
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = clamp(options.cacheTtlMs ?? 60_000, 1_000, 10 * 60_000);
    this.authorityTtlMs = clamp(options.authorityTtlMs ?? 5 * 60_000, 1_000, 60 * 60_000);
    this.requestBudgetMs = clamp(options.requestBudgetMs ?? 1_500, 50, 10_000);
    this.backoffBaseMs = clamp(options.backoffBaseMs ?? 30_000, 100, 10 * 60_000);
    this.backoffMaxMs = clamp(options.backoffMaxMs ?? 10 * 60_000, this.backoffBaseMs, 60 * 60_000);
    this.cache = new BoundedTtlCache(clamp(options.maxCacheEntries ?? 20_000, 100, 500_000));
    this.authorities = new BoundedTtlCache(256);
  }

  get cachedEntries(): number {
    return this.cache.size;
  }

  async query(subjects: readonly ParsedSubject[], labelers: readonly string[]): Promise<LabelQueryAnswer> {
    const controller = new AbortController();
    const signal = controller.signal;
    // Per labeler, answers keyed by the subject's full identity (URI and CID, or unpinned).
    const answers = new Map<string, Map<string, EffectiveSubjectLabel[]>>();
    const statuses = new Map<string, SubjectLabelerStatus>();
    const startedAt = this.now();
    const misses = new Map<string, ParsedSubject[]>();
    // Labelers whose read began before the budget ran out (the rest waited behind the concurrency limit).
    const started = new Set<string>();

    for (const labeler of labelers) {
      const fresh = new Map<string, EffectiveSubjectLabel[]>();
      answers.set(labeler, fresh);
      const missing: ParsedSubject[] = [];
      const queued = new Set<string>();
      for (const subject of subjects) {
        const key = identityKey(subject);
        if (fresh.has(key) || queued.has(key)) continue;
        const hit = this.cache.get(subjectKey(labeler, subject), startedAt);
        if (hit) fresh.set(key, hit.labels.filter((label) => stillCurrent(label, startedAt)));
        else {
          queued.add(key);
          missing.push(subject);
        }
      }
      if (missing.length === 0) {
        statuses.set(labeler, "ok");
        continue;
      }
      const failure = this.failures.get(labeler);
      if (failure && failure.until > startedAt) {
        statuses.set(labeler, "backoff");
        continue;
      }
      misses.set(labeler, missing);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = this.readMisses(misses, answers, statuses, started, signal);
    const selfLabelWork = this.readSelf(subjects, signal);
    let selfLabels = new Map<string, HeldSelfLabels>();
    try {
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), this.requestBudgetMs);
      });
      const [, self] = await Promise.all([
        Promise.race([work, timedOut]),
        Promise.race([selfLabelWork, timedOut.then(() => new Map<string, HeldSelfLabels>())]),
      ]);
      selfLabels = self;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      // Stop what is still in flight; chunks that were checked in time are already cached.
      controller.abort();
    }

    for (const labeler of misses.keys()) {
      if (!statuses.has(labeler)) {
        statuses.set(labeler, "timeout");
        // A labeler too slow for the budget is skipped for a while, like one that fails,
        // so it does not cost every feed request the whole budget. One that never got a turn
        // (queued behind the concurrency limit) was not slow, so it is not backed off.
        if (started.has(labeler)) this.recordFailure(labeler);
      }
    }

    return {
      subjects: subjects.map((subject) => {
        const labels: EffectiveSubjectLabel[] = [];
        const unavailable: string[] = [];
        for (const labeler of labelers) {
          const found = answers.get(labeler)?.get(identityKey(subject));
          if (found) labels.push(...found);
          else unavailable.push(labeler);
        }
        return {
          uri: subject.uri,
          ...(subject.cid ? { cid: subject.cid } : {}),
          labels,
          unavailable,
          selfLabels: subject.record ? heldSelfLabelsFor(subject, selfLabels) : null,
        };
      }),
      labelers: labelers.map((did) => ({ did, status: statuses.get(did) ?? "unavailable" })),
    };
  }

  private async readSelf(subjects: readonly ParsedSubject[], signal: AbortSignal): Promise<Map<string, HeldSelfLabels>> {
    const read = this.options.readSelfLabels;
    const uris = subjects.filter((subject) => subject.record).map((subject) => subject.uri);
    if (!read || uris.length === 0) return new Map();
    try {
      return await read([...new Set(uris)], signal);
    } catch {
      return new Map();
    }
  }

  private async readMisses(
    misses: Map<string, ParsedSubject[]>,
    answers: Map<string, Map<string, EffectiveSubjectLabel[]>>,
    statuses: Map<string, SubjectLabelerStatus>,
    started: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const queue = [...misses.entries()];
    const worker = async () => {
      for (;;) {
        const next = queue.shift();
        if (!next || signal.aborted) return;
        const [labeler, subjects] = next;
        started.add(labeler);
        const target = answers.get(labeler)!;
        try {
          // Each checked chunk goes into this request's answer as soon as it is checked, so a
          // later chunk that fails or runs out of time leaves only its own subjects unavailable.
          const answered = await this.readLabeler(labeler, subjects, signal, (key, labels) => {
            if (!signal.aborted) target.set(key, labels);
          });
          if (!signal.aborted) {
            statuses.set(labeler, answered === subjects.length ? "ok" : "unavailable");
            this.failures.delete(labeler);
          }
        } catch {
          if (signal.aborted) return;
          statuses.set(labeler, "unavailable");
          this.recordFailure(labeler);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LABELER_CONCURRENCY, queue.length) }, worker));
  }

  private recordFailure(labeler: string): void {
    const previous = this.failures.get(labeler);
    const count = (previous?.count ?? 0) + 1;
    const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(count - 1, 16));
    this.failures.set(labeler, { count, until: this.now() + delay });
  }

  private async authority(did: string, refresh: boolean): Promise<Readonly<LabelerAuthority>> {
    const now = this.now();
    if (!refresh) {
      const cached = this.authorities.get(did, now);
      if (cached) return cached.authority;
    }
    const authority = await (this.options.resolve ?? resolveFreshLabelerAuthority)(did);
    if (authority.did !== did) throw Error("Labeler DID mismatch");
    this.authorities.set(did, { authority, expiresAt: now + this.authorityTtlMs });
    return authority;
  }

  /**
   * One labeler, its missing subjects in chunks; every chunk's answer is cached and handed to
   * `publish` as soon as it is checked. Returns how many subjects were answered.
   */
  private async readLabeler(
    labeler: string,
    subjects: readonly ParsedSubject[],
    signal: AbortSignal,
    publish: (identity: string, labels: EffectiveSubjectLabel[]) => void,
  ): Promise<number> {
    let answered = 0;
    let authority = await this.authority(labeler, false);
    for (let start = 0; start < subjects.length; start += SUBJECTS_PER_QUERY) {
      signal.throwIfAborted();
      const chunk = subjects.slice(start, start + SUBJECTS_PER_QUERY);
      const labels = await this.queryChunk(authority, chunk, signal);
      const observedAt = this.now();
      let evaluated = this.evaluateChunk(authority, chunk, labels, observedAt);
      if (!evaluated) {
        // A signature that does not verify may mean the key rotated: read the DID document again, once.
        authority = await this.authority(labeler, true);
        evaluated = this.evaluateChunk(authority, chunk, labels, observedAt);
        if (!evaluated) throw Error("Labeler answer did not verify");
      }
      for (const subject of chunk) {
        const subjectLabels = evaluated.get(identityKey(subject))!;
        this.cache.set(subjectKey(labeler, subject), { labels: subjectLabels, expiresAt: observedAt + this.cacheTtlMs });
        publish(identityKey(subject), subjectLabels);
        answered += 1;
      }
    }
    return answered;
  }

  private async queryChunk(
    authority: Readonly<LabelerAuthority>,
    chunk: readonly ParsedSubject[],
    signal: AbortSignal,
  ): Promise<AtLabel[]> {
    const labels: AtLabel[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES_PER_QUERY; page += 1) {
      const url = new URL("/xrpc/com.atproto.label.queryLabels", authority.endpoint);
      for (const uri of new Set(chunk.map((subject) => subject.uri))) url.searchParams.append("uriPatterns", uri);
      url.searchParams.append("sources", authority.did);
      url.searchParams.set("limit", String(LABEL_QUERY_PAGE_LIMIT));
      if (cursor) url.searchParams.set("cursor", cursor);
      const response: Dispatcher.ResponseData = await (this.options.request ?? securePublicHttpsRequest)(url, {
        method: "GET",
        headers: { accept: "application/json", "accept-encoding": "identity" },
        headersTimeout: 5_000,
        bodyTimeout: 5_000,
      }, signal);
      const result = await readLabelQueryPage(response, signal);
      labels.push(...result.labels);
      if (!result.more) return labels;
      cursor = result.cursor;
    }
    throw Error("Too many label pages");
  }

  /** Per-subject evaluation of one labeler's checked answer, or null when anything fails to verify. */
  private evaluateChunk(
    authority: Readonly<LabelerAuthority>,
    chunk: readonly ParsedSubject[],
    labels: readonly AtLabel[],
    observedAt: number,
  ): Map<string, EffectiveSubjectLabel[]> | null {
    // Keyed by the subject's full identity: a version-pinned subject keeps only that version's labels.
    const byUri = new Map<string, AtLabel[]>();
    for (const label of labels) {
      if (label.src !== authority.did) return null;
      if (!chunk.some((subject) => subject.uri === label.uri)) return null;
      const list = byUri.get(label.uri) ?? [];
      list.push(label);
      byUri.set(label.uri, list);
    }
    const out = new Map<string, EffectiveSubjectLabel[]>();
    for (const subject of chunk) {
      const snapshot = {
        authority,
        observedAt,
        complete: true,
        labels: byUri.get(subject.uri) ?? [],
      };
      const input = { authorDid: subject.authorDid, expectedSources: [authority.did], snapshots: [snapshot], nowMs: observedAt };
      let result: SubjectLabelResult;
      if (!subject.record) result = evaluateVerifiedAccountLabels(input);
      else if (subject.cid) result = evaluateVerifiedSubjectLabels({ ...input, recordUri: subject.uri, recordCid: subject.cid });
      else result = evaluateVerifiedRecordLabelsAnyVersion({ ...input, recordUri: subject.uri });
      if (result.status !== "verified") return null;
      out.set(identityKey(subject), result.labels);
    }
    return out;
  }
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : min;
}
