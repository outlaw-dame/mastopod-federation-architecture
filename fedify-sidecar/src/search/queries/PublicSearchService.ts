import { HybridQueryBuilder } from './HybridQueryBuilder.js';
import { languageCode } from '../../discovery/Languages.js';
import { isOpaqueCursor, openOpaqueCursor, sealOpaqueCursor } from '../../utils/opaqueCursor.js';

export interface PublicSearchInput {
  query: string;
  langs?: string[];
  tags?: string[];
  limit: number;
  cursor?: string;
  mode?: 'lexical' | 'semantic' | 'hybrid';
}

export interface SearchResult {
  stableDocId: string;
  score: number;
}

export interface PublicSearchService {
  search(input: PublicSearchInput, signal?: AbortSignal): Promise<{
    results: SearchResult[];
    cursor?: string;
  }>;
}

export class PublicSearchError extends Error {
  constructor(readonly code: 'invalid_request' | 'unsupported_mode' | 'unavailable',
    readonly statusCode: 400 | 503) {
    super(code);
    this.name = 'PublicSearchError';
  }
}
const invalid = () => new PublicSearchError('invalid_request', 400);
const unavailable = () => new PublicSearchError('unavailable', 503);
const LIMITS = { ttlMs: 10 * 60 * 1000, maxInnerChars: 4096, maxTokenChars: 8192 };
const CONTROL = /[\u0000-\u001f\u007f]/u;
type SearchSort = [number, number, string];

interface SearchHit {
  id: string;
  score: number;
  sort: SearchSort;
}
export interface PublicSearchDependencies {
  cursorKey: Uint8Array;
  /** Provider-owned current global-search authorization. An index hit alone
   * is not evidence of consent. Unknown evidence must not return true.
   * The implementation is deliberately required before any route is mounted. */
  readEligibility: (ids: readonly string[], signal: AbortSignal) => Promise<ReadonlyMap<string, boolean>>;
  now?: () => number;
  timeoutMs?: number;
  maxPending?: number;
}
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function strings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) throw invalid();
  const normalized = value.map(item => {
    if (typeof item !== 'string' || !item.trim() || item.length > 128 || CONTROL.test(item)) throw invalid();
    return item.trim().toLowerCase();
  });
  return [...new Set(normalized)].sort();
}
function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 2048 && !CONTROL.test(value);
}
function sortTuple(value: unknown): value is SearchSort {
  return Array.isArray(value) && value.length === 3 && typeof value[0] === 'number' &&
    Number.isFinite(value[0]) && value[0] >= 0 &&
    typeof value[1] === 'number' && Number.isSafeInteger(value[1]) && id(value[2]);
}
function parseHits(response: unknown, max: number): SearchHit[] {
  const body = object(object(response)?.['body']);
  const hits = object(body?.['hits'])?.['hits'];
  const shards = object(body?.['_shards']);
  if (!body || body['timed_out'] !== false || !shards || shards['failed'] !== 0 ||
      body['terminated_early'] === true || !Array.isArray(hits) || hits.length > max) throw unavailable();
  const seen = new Set<string>();
  return hits.map(value => {
    const hit = object(value);
    const stableId = hit?.['_id'], score = hit?.['_score'], sort = hit?.['sort'];
    if (!id(stableId) || typeof score !== 'number' || !Number.isFinite(score) || score < 0 ||
        !sortTuple(sort) || sort[2] !== stableId || seen.has(stableId)) throw unavailable();
    seen.add(stableId);
    return { id: stableId, score, sort };
  });
}

/** Bounded lexical query service for the active OpenSearch mapping.
 * It is not mounted: authoritative eligibility, viewer policy, deployment
 * credentials and live query acceptance remain mandatory integration gates.
 * Vector retrieval is explicitly unavailable in the current runtime. */
export class DefaultPublicSearchService implements PublicSearchService {
  private readonly key: Buffer;
  private readonly readEligibility: PublicSearchDependencies['readEligibility'];
  private readonly now: () => number;
  private readonly timeout: number;
  private readonly maxPending: number;
  private pending = 0;

  constructor(
    private readonly osClient: { search(params: Record<string, unknown>): Promise<unknown> },
    private readonly queryBuilder: HybridQueryBuilder,
    options: PublicSearchDependencies,
  ) {
    this.key = Buffer.from(options.cursorKey);
    this.readEligibility = options.readEligibility;
    this.now = options.now ?? Date.now;
    this.timeout = options.timeoutMs ?? 5000;
    this.maxPending = options.maxPending ?? 8;
    if (this.key.length !== 32 || typeof this.readEligibility !== 'function' ||
        !Number.isSafeInteger(this.timeout) || this.timeout < 100 || this.timeout > 15000 ||
        !Number.isSafeInteger(this.maxPending) || this.maxPending < 1 || this.maxPending > 64)
      throw new Error('Invalid public search configuration');
  }

  async search(input: PublicSearchInput, signal = new AbortController().signal): Promise<{
    results: SearchResult[]; cursor?: string;
  }> {
    if (!object(input) || Object.keys(input).some(key =>
      !['query', 'langs', 'tags', 'limit', 'cursor', 'mode'].includes(key))) throw invalid();
    if (input.mode !== undefined && input.mode !== 'lexical') {
      if (input.mode === 'semantic' || input.mode === 'hybrid') throw new PublicSearchError('unsupported_mode', 400);
      throw invalid();
    }
    if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 512 ||
        CONTROL.test(input.query) || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 ||
        (input.cursor !== undefined && !isOpaqueCursor(input.cursor, LIMITS.maxTokenChars))) throw invalid();
    const query = input.query.normalize('NFKC').trim(), limit = input.limit;
    const tags = strings(input.tags);
    // Posts are indexed under the bare code ("pt" for "pt-BR"). What is not a language still matches nothing.
    const asked = strings(input.langs), langs = [...new Set(asked.flatMap(lang => languageCode(lang) ?? lang))].sort();
    const clock = this.now();
    if (!Number.isSafeInteger(clock) || clock < 0 || clock > Number.MAX_SAFE_INTEGER - LIMITS.ttlMs) throw unavailable();
    const scope = Buffer.from(JSON.stringify(['paper-public-lexical-search-v1', query, langs, tags, limit]));
    let after: SearchSort | undefined;
    if (input.cursor !== undefined) {
      try {
        const inner: unknown = JSON.parse(openOpaqueCursor(this.key, scope, input.cursor, clock, LIMITS));
        if (!sortTuple(inner)) throw invalid();
        after = inner;
      } catch { throw invalid(); }
    }
    if (signal.aborted || this.pending >= this.maxPending) throw unavailable();
    const control = new AbortController();
    const combined = AbortSignal.any([signal, control.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    this.pending++;
    const work = Promise.resolve().then(async () => {
      combined.throwIfAborted();
      const filters = [
        ...(langs.length ? [{ terms: { langs } }] : []),
        ...(tags.length ? [{ terms: { tags } }] : []),
      ];
      const body = {
        ...this.queryBuilder.buildLexicalQuery(query, filters),
        size: limit + 1, _source: false, track_total_hits: false, timeout: '2s',
        sort: [{ _score: 'desc' }, { createdAt: 'desc' }, { stableDocId: 'asc' }],
        ...(after ? { search_after: after } : {}),
      };
      const hits = parseHits(await this.osClient.search({
        index: 'public-content-v1', allow_partial_search_results: false, body,
      }), limit + 1);
      combined.throwIfAborted();
      // Check one bounded candidate page. A denied hit must never leak through
      // results or a readable cursor. No extra backend scans on empty pages.
      const page = hits.slice(0, limit);
      if (after && page.some(hit => hit.id === after![2])) throw unavailable();
      const ids = page.map(hit => hit.id);
      const allowed = ids.length ? await this.readEligibility(Object.freeze(ids.slice()), combined) : new Map<string, boolean>();
      combined.throwIfAborted();
      if (!allowed || allowed.size !== ids.length || ids.some(stableId => typeof allowed.get(stableId) !== 'boolean'))
        throw unavailable();
      const results = page.filter(hit => allowed.get(hit.id) === true)
        .map(hit => ({ stableDocId: hit.id, score: hit.score }));
      const cursor = hits.length > limit
        ? sealOpaqueCursor(this.key, scope, JSON.stringify(page[page.length - 1]!.sort), clock, LIMITS)
        : undefined;
      return { results, ...(cursor !== undefined ? { cursor } : {}) };
    });
    // Hold capacity until underlying provider operations really settle.
    void work.then(() => { this.pending--; }, () => { this.pending--; });
    try {
      const deadline = new Promise<never>((_, reject) => {
        stop = () => reject(unavailable());
        combined.addEventListener('abort', stop, { once: true });
        timer = setTimeout(() => control.abort(), this.timeout);
        if (combined.aborted) stop();
      });
      return await Promise.race([work, deadline]);
    } catch {
      throw unavailable();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      combined.removeEventListener('abort', stop);
    }
  }
}
