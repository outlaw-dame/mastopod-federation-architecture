/**
 * Relevance policy for external ATProto relay intake.
 *
 * A full relay carries every repo on the network (thousands of events per
 * second). Fully verifying each commit costs a CAR parse, an MST inversion, a
 * signature check and a DID resolution (network), and every verified commit
 * would also store a repo head. This policy decides, from the cheaply decoded
 * frame and before any of that work, whether a frame matters to this server.
 *
 * A frame is relevant when:
 *   - its repo is one a local account follows (local follow records), or one
 *     an operator pinned (the legacy Phase 5.5B allowlist key), or a local
 *     account whose repo is still hosted outside this server ("author" scope:
 *     everything from that repo, repo head kept);
 *   - its commit blocks reference a local account's DID: replies, mentions,
 *     quotes, likes, reposts, follows, blocks and list items whose subject or
 *     parent is a local DID or an at:// URI in a local repo ("interaction"
 *     scope: only the matching records are published, no repo head is kept);
 *   - it deletes records, or reports an identity/account change, for a repo
 *     that recently interacted with a local account (bounded by a TTL), so a
 *     reply or like that was taken back is also taken back here.
 *
 * Frames for repos this server hosts are echoes of our own writes (the local
 * write path is authoritative for them) and are dropped.
 *
 * AT_INGRESS_RELEVANCE=all restores the previous accept-everything intake.
 *
 * Every store here is bounded: the follow allowlist holds one member per
 * local follow record, the "interacted" markers expire, and the in-process
 * caches have a size cap and a short TTL.
 */

import { createHash } from 'node:crypto';
import { blocksMayHaveFollowedTag, recordHasFollowedTag } from '../../discovery/FollowedTags.js';
import type { TopicSample } from '../../discovery/TopicSample.js';
import { atIngressFollowedTagPosts, atIngressTopicSamplePosts } from '../../metrics/index.js';
import type { AtAliasStore } from '../repo/AtAliasStore.js';

// ---------------------------------------------------------------------------
// Mode
// ---------------------------------------------------------------------------

export type AtIngressRelevanceMode = 'local' | 'all';

export function resolveAtIngressRelevanceMode(raw: string | undefined | null): AtIngressRelevanceMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'all') return 'all';
  if (value === '' || value === 'local' || value === 'relevant') return 'local';
  throw new Error('AT_INGRESS_RELEVANCE must be "local" (default) or "all"');
}

// ---------------------------------------------------------------------------
// DID reference extraction
// ---------------------------------------------------------------------------

const MAX_DID_LENGTH = 2048;
const DEFAULT_MAX_CANDIDATES = 64;
const DID_PLC_ID_LENGTH = 24;
const PLC_PREFIX = Buffer.from('did:plc:', 'latin1');
const WEB_PREFIX = Buffer.from('did:web:', 'latin1');

function isPlcChar(byte: number): boolean {
  return (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x32 && byte <= 0x37); // a-z, 2-7
}

function isDidWebChar(byte: number): boolean {
  return (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x30 && byte <= 0x39) || byte === 0x2e || byte === 0x2d ||
    byte === 0x25 || byte === 0x3a || byte === 0x5f; // . - % : _
}

/**
 * Length of the CBOR text string whose first content byte is at `start`, when
 * the bytes just before it are a definite-length text header; otherwise null.
 */
function cborTextLengthEndingAt(bytes: Uint8Array, start: number): number | null {
  if (start >= 1) {
    const b = bytes[start - 1]!;
    if (b >= 0x60 && b <= 0x77) return b - 0x60;
  }
  if (start >= 2 && bytes[start - 2] === 0x78) return bytes[start - 1]!;
  if (start >= 3 && bytes[start - 3] === 0x79) return (bytes[start - 2]! << 8) | bytes[start - 1]!;
  return null;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0]!;
  const last = haystack.length - needle.length;
  for (let i = from; i <= last; i++) {
    if (haystack[i] !== first) continue;
    let match = true;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { match = false; break; }
    }
    if (match) return i;
  }
  return -1;
}

/**
 * Cheap scan of raw DAG-CBOR bytes (a commit's CAR slice) for DIDs, without
 * parsing the CAR or decoding any block. DIDs in records are stored as UTF-8
 * text, either alone (a follow/block subject, a mention facet) or inside an
 * at:// URI (a reply parent, a quote, a like/repost subject).
 *
 * May over-report (an extra lookup) but never misses a did:plc or did:web
 * reference that is stored as text.
 */
export function extractDidCandidatesFromBytes(
  bytes: Uint8Array | null | undefined,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
): Set<string> {
  const found = new Set<string>();
  if (!bytes || bytes.length === 0) return found;

  for (let i = indexOfBytes(bytes, PLC_PREFIX, 0); i >= 0 && found.size < maxCandidates;
    i = indexOfBytes(bytes, PLC_PREFIX, i + PLC_PREFIX.length)) {
    const start = i + PLC_PREFIX.length;
    if (start + DID_PLC_ID_LENGTH > bytes.length) break;
    let ok = true;
    for (let j = 0; j < DID_PLC_ID_LENGTH; j++) {
      if (!isPlcChar(bytes[start + j]!)) { ok = false; break; }
    }
    if (ok) found.add(Buffer.from(bytes.subarray(i, start + DID_PLC_ID_LENGTH)).toString('latin1'));
  }

  for (let i = indexOfBytes(bytes, WEB_PREFIX, 0); i >= 0 && found.size < maxCandidates;
    i = indexOfBytes(bytes, WEB_PREFIX, i + WEB_PREFIX.length)) {
    // A bare DID value carries its exact length in the CBOR header.
    const exact = cborTextLengthEndingAt(bytes, i);
    if (exact !== null && exact > WEB_PREFIX.length && exact <= MAX_DID_LENGTH && i + exact <= bytes.length) {
      found.add(Buffer.from(bytes.subarray(i, i + exact)).toString('latin1'));
    }
    // Inside an at:// URI the DID ends at the next '/'.
    let end = i + WEB_PREFIX.length;
    while (end < bytes.length && end - i < MAX_DID_LENGTH && isDidWebChar(bytes[end]!)) end++;
    if (end > i + WEB_PREFIX.length && (end >= bytes.length || bytes[end] === 0x2f)) {
      found.add(Buffer.from(bytes.subarray(i, end)).toString('latin1'));
    }
  }
  return found;
}

function didFromString(value: string): string | null {
  if (value.length > MAX_DID_LENGTH + 512) return null;
  if (value.startsWith('did:')) return value.length <= MAX_DID_LENGTH ? value : null;
  if (value.startsWith('at://')) {
    const rest = value.slice(5);
    const slash = rest.indexOf('/');
    const authority = slash >= 0 ? rest.slice(0, slash) : rest;
    return authority.startsWith('did:') && authority.length <= MAX_DID_LENGTH ? authority : null;
  }
  return null;
}

/** DIDs referenced by a decoded record (DID strings and at:// URI authorities). */
export function collectDidReferences(
  value: unknown,
  maxCandidates = DEFAULT_MAX_CANDIDATES,
): Set<string> {
  const found = new Set<string>();
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  let visited = 0;
  while (stack.length > 0 && found.size < maxCandidates && visited < 10_000) {
    const { value: current, depth } = stack.pop()!;
    visited++;
    if (typeof current === 'string') {
      const did = didFromString(current);
      if (did) found.add(did);
      continue;
    }
    if (!current || typeof current !== 'object' || depth > 32) continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push({ value: item, depth: depth + 1 });
    } else {
      for (const item of Object.values(current as Record<string, unknown>)) {
        stack.push({ value: item, depth: depth + 1 });
      }
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Collaborators
// ---------------------------------------------------------------------------

/** Which repos a local account follows, or an operator pinned. */
export interface AtIngressFollowAllowlistReader {
  isFollowedOrPinned(did: string): Promise<boolean>;
  /** Bumped on every local change, so in-process caches can drop stale answers. */
  readonly version: number;
}

export type LocalAtDidStatus = 'hosted' | 'external' | null;

/** Local account directory (identity bindings). */
export interface LocalAtDidDirectory {
  /** null when the DID is not a local account. */
  localDidStatus(did: string): Promise<LocalAtDidStatus>;
}

/** Bounded record of repos that recently interacted with a local account. */
export interface AtIngressInteractionStore {
  hasInteracted(did: string): Promise<boolean>;
  markInteracted(did: string): Promise<void>;
}

export interface AtIngressRelevanceDecision {
  relevant: boolean;
  /**
   * all:         accept-everything mode (escape hatch); full processing.
   * author:      followed/pinned/externally hosted local repo; full processing.
   * interaction: only records that reference a local account, plus deletes
   *              and identity/account changes of a repo that interacted.
   */
  scope: 'all' | 'author' | 'interaction';
  reason: string;
}

export interface AtIngressVerifiedOp {
  action: 'create' | 'update' | 'delete';
  collection: string;
  rkey: string;
  cid: string | null;
  record: Record<string, unknown> | null;
}

export interface AtIngressRelevanceInput {
  eventType: string;
  did: string;
  body: unknown;
  peek?: boolean;
}

export interface AtIngressRelevancePolicy {
  readonly mode: AtIngressRelevanceMode;
  /**
   * `peek` asks without spending a per-repo budget or counting the frame, for
   * a first look before the frame is queued; a budgeted frame is then relevant.
   */
  classifyFrame(input: AtIngressRelevanceInput): Promise<AtIngressRelevanceDecision>;
  /** Narrows verified ops for the interaction scope; identity for other scopes. */
  filterVerifiedOps<T extends AtIngressVerifiedOp>(
    did: string, decision: AtIngressRelevanceDecision, ops: T[],
  ): Promise<T[]>;
  /** Called after an interaction-scope op was published. */
  noteInteractionPublished(did: string): Promise<void>;
}

export class AcceptAllAtIngressRelevancePolicy implements AtIngressRelevancePolicy {
  readonly mode = 'all' as const;
  async classifyFrame(): Promise<AtIngressRelevanceDecision> {
    return { relevant: true, scope: 'all', reason: 'relevance_all' };
  }
  async filterVerifiedOps<T extends AtIngressVerifiedOp>(_did: string, _d: AtIngressRelevanceDecision, ops: T[]): Promise<T[]> {
    return ops;
  }
  async noteInteractionPublished(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Small bounded TTL cache
// ---------------------------------------------------------------------------

class BoundedTtlCache<V> {
  private readonly entries = new Map<string, { value: V; expiresAt: number; version: number }>();
  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number,
  ) {}

  get(key: string, version: number): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now() || entry.version !== version) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, version: number): void {
    if (this.ttlMs <= 0) return;
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs, version });
  }

  get size(): number { return this.entries.size; }
}

// ---------------------------------------------------------------------------
// Default policy
// ---------------------------------------------------------------------------

type AuthorClass = 'author' | 'self' | 'other';

export interface DefaultAtIngressRelevancePolicyOptions {
  allowlist: AtIngressFollowAllowlistReader;
  localDirectory: LocalAtDidDirectory;
  interactions: AtIngressInteractionStore;
  cacheTtlMs?: number;
  cacheMaxEntries?: number;
  maxCandidates?: number;
  now?: () => number;
  /**
   * Take standard.site long-form documents and publications from every repo,
   * not only followed ones. They are rare (a few hundred thousand in total
   * across the network) and are what people search for. Default true.
   */
  standardSite?: boolean;
  /**
   * Per-repo cap on standard.site frames taken from repos nobody here
   * follows, so one account can't flood search with documents.
   */
  standardSiteBudget?: AtIngressStandardSiteBudget;
  /**
   * Hashtags someone here follows. A new post from any repo with one of them
   * is verified and taken in, so followed hashtags and interests bring in
   * ATProto posts from the relays we already read. Left out: no tag matching.
   */
  followedTags?: { readonly tags: ReadonlySet<string> };
  /** A capped sample of new posts on the onboarding topics from any repo, for search. Left out: no sample. */
  topicSample?: Pick<TopicSample, 'openTags' | 'take'>;
  /**
   * Take Bluesky starter pack records (app.bsky.graph.starterpack) from every repo, so public packs can be matched
   * to people's interests (discovery/PackIndex). They are few, and only the record is read. Default true.
   */
  starterPacks?: boolean;
  /** Per-repo cap on starter pack frames taken from repos nobody here follows. */
  starterPackBudget?: AtIngressStandardSiteBudget;
}

/** Default cap on starter pack frames per unfollowed repo per hour (a curator rarely edits more often). */
export const STARTER_PACK_FRAMES_PER_REPO_PER_HOUR = 30;

/** How many standard.site frames an unfollowed repo may still send this hour. */
export interface AtIngressStandardSiteBudget {
  take(did: string): Promise<boolean>;
}

/**
 * Default cap: 180 standard.site frames per repo per hour. The cap counts
 * frames before cross-source deduplication, so with three relays one
 * account still gets about 60 documents an hour.
 */
export const STANDARD_SITE_FRAMES_PER_REPO_PER_HOUR = 180;

export class InMemoryAtIngressStandardSiteBudget implements AtIngressStandardSiteBudget {
  private readonly counts = new Map<string, { hour: number; n: number }>();
  constructor(
    private readonly limit = STANDARD_SITE_FRAMES_PER_REPO_PER_HOUR,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = 100_000,
  ) {}
  async take(did: string): Promise<boolean> {
    const hour = Math.floor(this.now() / 3_600_000);
    const entry = this.counts.get(did);
    const n = entry && entry.hour === hour ? entry.n : 0;
    if (n >= this.limit) return false;
    this.counts.delete(did);
    if (this.counts.size >= this.maxEntries) {
      const oldest = this.counts.keys().next().value;
      if (oldest !== undefined) this.counts.delete(oldest);
    }
    this.counts.set(did, { hour, n: n + 1 });
    return true;
  }
}

/**
 * Redis-backed cap. Frames of one repo are handled one at a time (one
 * intake lane per DID), so the read-then-write needs no transaction.
 */
export class RedisAtIngressStandardSiteBudget implements AtIngressStandardSiteBudget {
  constructor(
    private readonly redis: AtIngressRelevanceRedis,
    private readonly limit = STANDARD_SITE_FRAMES_PER_REPO_PER_HOUR,
    private readonly now: () => number = Date.now,
    private readonly prefix = STANDARD_SITE_BUDGET_KEY_PREFIX,
  ) {}
  async take(did: string): Promise<boolean> {
    const hour = Math.floor(this.now() / 3_600_000);
    const key = `${this.prefix}${sanitiseDid(did)}:${hour}`;
    const n = Number.parseInt((await this.redis.get(key)) ?? '0', 10) || 0;
    if (n >= this.limit) return false;
    await this.redis.set(key, String(n + 1), 'EX', 3_700);
    return true;
  }
}

export class DefaultAtIngressRelevancePolicy implements AtIngressRelevancePolicy {
  readonly mode = 'local' as const;
  private readonly allowlist: AtIngressFollowAllowlistReader;
  private readonly localDirectory: LocalAtDidDirectory;
  private readonly interactions: AtIngressInteractionStore;
  private readonly authorCache: BoundedTtlCache<AuthorClass>;
  private readonly localCache: BoundedTtlCache<LocalAtDidStatus>;
  private readonly maxCandidates: number;
  private readonly standardSite: boolean;
  private readonly standardSiteBudget: AtIngressStandardSiteBudget;
  private readonly followedTags: { readonly tags: ReadonlySet<string> } | null;
  private readonly topicSample: Pick<TopicSample, 'openTags' | 'take'> | null;
  private readonly starterPacks: boolean;
  private readonly starterPackBudget: AtIngressStandardSiteBudget;

  constructor(options: DefaultAtIngressRelevancePolicyOptions) {
    this.starterPacks = options.starterPacks !== false;
    this.starterPackBudget = options.starterPackBudget ?? new InMemoryAtIngressStandardSiteBudget(STARTER_PACK_FRAMES_PER_REPO_PER_HOUR);
    this.followedTags = options.followedTags ?? null;
    this.topicSample = options.topicSample ?? null;
    this.allowlist = options.allowlist;
    this.localDirectory = options.localDirectory;
    this.interactions = options.interactions;
    const now = options.now ?? Date.now;
    const ttl = options.cacheTtlMs ?? 30_000;
    const max = Math.max(16, options.cacheMaxEntries ?? 50_000);
    this.authorCache = new BoundedTtlCache(max, ttl, now);
    this.localCache = new BoundedTtlCache(max, ttl, now);
    this.maxCandidates = options.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
    this.standardSite = options.standardSite !== false;
    this.standardSiteBudget = options.standardSiteBudget ?? new InMemoryAtIngressStandardSiteBudget();
  }

  async classifyFrame(input: AtIngressRelevanceInput): Promise<AtIngressRelevanceDecision> {
    const { eventType, did } = input;
    const authorClass = await this.classifyAuthor(did);
    if (authorClass === 'author') return { relevant: true, scope: 'author', reason: 'followed_or_local_external' };
    if (authorClass === 'self') return { relevant: false, scope: 'interaction', reason: 'locally_hosted_echo' };

    if (eventType === '#commit') {
      const body = (input.body && typeof input.body === 'object') ? input.body as Record<string, unknown> : {};
      const blocks = body['blocks'];
      const candidates = extractDidCandidatesFromBytes(
        blocks instanceof Uint8Array ? blocks : null,
        this.maxCandidates,
      );
      candidates.delete(did);
      if (await this.anyLocal(candidates)) {
        return { relevant: true, scope: 'interaction', reason: 'references_local_account' };
      }
      if (this.standardSite && hasStandardSiteOp(body['ops'])) {
        if (input.peek || await this.standardSiteBudget.take(did)) {
          return { relevant: true, scope: 'interaction', reason: 'standard_site_document' };
        }
        return { relevant: false, scope: 'interaction', reason: 'standard_site_over_budget' };
      }
      if (this.starterPacks && hasCollectionOp(body['ops'], STARTERPACK_COLLECTION)) {
        if (input.peek || await this.starterPackBudget.take(did)) {
          return { relevant: true, scope: 'interaction', reason: STARTER_PACK_REASON };
        }
        return { relevant: false, scope: 'interaction', reason: 'starter_pack_over_budget' };
      }
      // A new post with a followed hashtag: only post creates are looked at, by a scan of the raw
      // bytes for "#tag"; the verified record is checked exactly in filterVerifiedOps.
      const followed = this.followedTags?.tags;
      if (followed && followed.size > 0 && hasPostCreateOp(body['ops'])) {
        const candidate = blocksMayHaveFollowedTag(blocks instanceof Uint8Array ? blocks : null, followed);
        // A candidate is counted by the verifier, the rest where they are dropped.
        if (!input.peek || !candidate) atIngressFollowedTagPosts.inc({ stage: 'checked' });
        if (candidate) {
          if (!input.peek) atIngressFollowedTagPosts.inc({ stage: 'candidate' });
          return { relevant: true, scope: 'interaction', reason: FOLLOWED_TAG_REASON };
        }
      }
      // A new post on an onboarding topic, while the sample has room for its hashtag and author. The places are
      // counted once the post is verified (filterVerifiedOps).
      if (this.topicSample && hasPostCreateOp(body['ops'])
        && blocksMayHaveFollowedTag(blocks instanceof Uint8Array ? blocks : null, this.topicSample.openTags(did))) {
        if (!input.peek) atIngressTopicSamplePosts.inc({ outcome: 'candidate' });
        return { relevant: true, scope: 'interaction', reason: TOPIC_SAMPLE_REASON };
      }
      if (hasDeleteOp(body['ops']) && await this.interactions.hasInteracted(did)) {
        return { relevant: true, scope: 'interaction', reason: 'delete_from_interacting_repo' };
      }
      // A profile change can carry the author's search consent
      // (!no-unauthenticated). Once their interactions are in search, the
      // revocation has to reach the projector too.
      if (hasProfileOp(body['ops']) && await this.interactions.hasInteracted(did)) {
        return { relevant: true, scope: 'interaction', reason: 'profile_from_interacting_repo' };
      }
      return { relevant: false, scope: 'interaction', reason: 'unrelated_repo' };
    }

    if (eventType === '#identity' || eventType === '#account') {
      if (await this.interactions.hasInteracted(did)) {
        return { relevant: true, scope: 'interaction', reason: 'interacting_repo_state' };
      }
      return { relevant: false, scope: 'interaction', reason: 'unrelated_repo' };
    }

    // #sync triggers a full repo rebuild: only for repos we follow.
    return { relevant: false, scope: 'interaction', reason: 'unrelated_repo' };
  }

  async filterVerifiedOps<T extends AtIngressVerifiedOp>(
    did: string, decision: AtIngressRelevanceDecision, ops: T[],
  ): Promise<T[]> {
    if (decision.scope !== 'interaction') return ops;
    const kept: T[] = [];
    let interacted: boolean | undefined;
    for (const op of ops) {
      // Long-form documents and their publications, including their edits
      // and deletes, come in from every repo.
      if (this.standardSite && STANDARD_SITE_COLLECTIONS.has(op.collection)) {
        kept.push(op);
        continue;
      }
      // Starter pack records, their deletes included, come in from every repo for the pack index.
      if (decision.reason === STARTER_PACK_REASON && op.collection === STARTERPACK_COLLECTION) {
        kept.push(op);
        continue;
      }
      if (op.action === 'delete' || op.collection === PROFILE_COLLECTION) {
        interacted ??= await this.interactions.hasInteracted(did);
        if (interacted) kept.push(op);
        continue;
      }
      if (decision.reason === FOLLOWED_TAG_REASON && op.action === 'create' && op.collection === POST_COLLECTION
        && recordHasFollowedTag(op.record, this.followedTags?.tags ?? new Set())) {
        atIngressFollowedTagPosts.inc({ stage: 'kept' });
        kept.push(op);
        continue;
      }
      if (decision.reason === TOPIC_SAMPLE_REASON && this.topicSample && op.action === 'create' && op.collection === POST_COLLECTION) {
        const outcome = await this.topicSample.take(did, op.rkey, op.record);
        atIngressTopicSamplePosts.inc({ outcome });
        if (outcome === 'ok') kept.push(op);
        continue;
      }
      const refs = collectDidReferences(op.record, this.maxCandidates);
      refs.delete(did);
      if (await this.anyLocal(refs)) kept.push(op);
    }
    return kept;
  }

  async noteInteractionPublished(did: string): Promise<void> {
    await this.interactions.markInteracted(did);
  }

  private async classifyAuthor(did: string): Promise<AuthorClass> {
    const version = this.allowlist.version;
    const cached = this.authorCache.get(did, version);
    if (cached) return cached;
    let result: AuthorClass;
    if (await this.allowlist.isFollowedOrPinned(did)) {
      result = 'author';
    } else {
      const status = await this.localStatus(did);
      result = status === 'external' ? 'author' : status === 'hosted' ? 'self' : 'other';
    }
    this.authorCache.set(did, result, version);
    return result;
  }

  private async localStatus(did: string): Promise<LocalAtDidStatus> {
    const cached = this.localCache.get(did, 0);
    if (cached !== undefined) return cached;
    const status = await this.localDirectory.localDidStatus(did);
    this.localCache.set(did, status, 0);
    return status;
  }

  private async anyLocal(dids: Iterable<string>): Promise<boolean> {
    for (const did of dids) {
      if (!did.startsWith('did:') || did.length > MAX_DID_LENGTH) continue;
      if ((await this.localStatus(did)) !== null) return true;
    }
    return false;
  }
}

const PROFILE_COLLECTION = 'app.bsky.actor.profile';
const STARTERPACK_COLLECTION = 'app.bsky.graph.starterpack';
export const STARTER_PACK_REASON = 'starter_pack_record';
const STARTER_PACK_BUDGET_KEY_PREFIX = 'at:ingress:starter-pack:budget:';

function hasCollectionOp(ops: unknown, collection: string): boolean {
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => {
    if (!op || typeof op !== 'object') return false;
    const path = (op as Record<string, unknown>)['path'];
    return typeof path === 'string' && path.startsWith(`${collection}/`);
  });
}

function hasProfileOp(ops: unknown): boolean {
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => {
    if (!op || typeof op !== 'object') return false;
    const path = (op as Record<string, unknown>)['path'];
    return typeof path === 'string' && path.startsWith(`${PROFILE_COLLECTION}/`);
  });
}

/**
 * Long-form records worth indexing from any repo: standard.site, plus the
 * formats from before it (WhiteWind, which still writes its own; Leaflet's
 * and pckt's older records, met when edited or deleted).
 */
export const STANDARD_SITE_COLLECTIONS: ReadonlySet<string> = new Set([
  'site.standard.document',
  'site.standard.publication',
  'com.whtwnd.blog.entry',
  'pub.leaflet.document',
  'pub.leaflet.publication',
  'blog.pckt.post',
]);

/** Long-form document collections (not publications): spam-checked on every write. */
export const LONG_FORM_DOCUMENT_COLLECTIONS: ReadonlySet<string> = new Set([
  'site.standard.document',
  'com.whtwnd.blog.entry',
  'pub.leaflet.document',
  'blog.pckt.post',
]);

function hasStandardSiteOp(ops: unknown): boolean {
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => {
    if (!op || typeof op !== 'object') return false;
    const path = (op as Record<string, unknown>)['path'];
    if (typeof path !== 'string') return false;
    const slash = path.indexOf('/');
    return slash > 0 && STANDARD_SITE_COLLECTIONS.has(path.slice(0, slash));
  });
}

const POST_COLLECTION = 'app.bsky.feed.post';
export const FOLLOWED_TAG_REASON = 'followed_tag_post';
export const TOPIC_SAMPLE_REASON = 'topic_sample_post';

export function hasPostCreateOp(ops: unknown): boolean {
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => {
    if (!op || typeof op !== 'object') return false;
    const record = op as Record<string, unknown>;
    return record['action'] === 'create' && typeof record['path'] === 'string' && record['path'].startsWith(`${POST_COLLECTION}/`);
  });
}

function hasDeleteOp(ops: unknown): boolean {
  if (!Array.isArray(ops)) return false;
  return ops.some((op) => op && typeof op === 'object' && (op as Record<string, unknown>)['action'] === 'delete');
}

// ---------------------------------------------------------------------------
// Local directory from identity bindings
// ---------------------------------------------------------------------------

export interface IdentityBindingLookup {
  didExists(did: string): Promise<boolean>;
  getByAtprotoDid(did: string): Promise<{ atprotoManaged?: boolean; atprotoSource?: 'local' | 'external' } | null>;
}

export class IdentityBindingLocalAtDidDirectory implements LocalAtDidDirectory {
  constructor(private readonly identities: IdentityBindingLookup) {}

  async localDidStatus(did: string): Promise<LocalAtDidStatus> {
    // EXISTS on the DID index first: the hot path for the network's DIDs.
    if (!(await this.identities.didExists(did))) return null;
    const binding = await this.identities.getByAtprotoDid(did);
    if (!binding) return null;
    return binding.atprotoManaged === false || binding.atprotoSource === 'external' ? 'external' : 'hosted';
  }
}

// ---------------------------------------------------------------------------
// Redis-backed follow allowlist and interaction markers
// ---------------------------------------------------------------------------

/** Legacy Phase 5.5B allowlist key; kept as the operator "pin" key. */
const PINNED_KEY_PREFIX = 'at:ingress:allowlist:did:';
const STANDARD_SITE_BUDGET_KEY_PREFIX = 'at:ingress:standard-site:budget:';
const FOLLOWED_KEY_PREFIX = 'at:ingress:relevance:followed:';
const FOLLOW_REF_KEY_PREFIX = 'at:ingress:relevance:follow-ref:';
const INTERACTED_KEY_PREFIX = 'at:ingress:relevance:interacted:';
const MAX_REF_LENGTH = 2048;

function sanitiseDid(did: string): string {
  if (typeof did !== 'string' || !did.startsWith('did:') || did.length > MAX_DID_LENGTH) {
    throw new Error('Invalid DID for AT ingress relevance key');
  }
  return did.replace(/[^a-zA-Z0-9:._\-]/g, '_');
}

function followRefKey(followRefId: string): string {
  if (typeof followRefId !== 'string' || followRefId.length === 0 || followRefId.length > MAX_REF_LENGTH) {
    throw new Error('Invalid follow reference for AT ingress relevance');
  }
  return FOLLOW_REF_KEY_PREFIX + createHash('sha256').update(followRefId).digest('hex').slice(0, 40);
}

function followMember(followRefId: string): string {
  return createHash('sha256').update(followRefId).digest('hex').slice(0, 40);
}

export interface AtIngressRelevanceRedis {
  exists(...keys: string[]): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
}

export interface LocalFollowObservation {
  action: 'create' | 'delete';
  /** Stable id of the local follow record (canonical ref id). */
  followRefId: string;
  /** Followed DID; for a delete it is looked up from the create when absent. */
  subjectDid?: string | null;
}

/** Told about every local follow record written or removed. Must not throw. */
export interface AtLocalFollowObserver {
  observeLocalFollow(observation: LocalFollowObservation): Promise<void>;
}

/**
 * Followed-repo allowlist, one Redis set per followed DID whose members are
 * hashes of the local follow records pointing at it, so a repo stays relevant
 * until the last local follower unfollows. Size is bounded by the number of
 * local follow records.
 */
export class RedisAtIngressFollowAllowlist implements AtIngressFollowAllowlistReader, AtLocalFollowObserver {
  private localVersion = 0;

  constructor(
    private readonly redis: AtIngressRelevanceRedis,
    private readonly logger?: { warn(message: string, meta?: Record<string, unknown>): void },
  ) {}

  get version(): number { return this.localVersion; }

  async isFollowedOrPinned(did: string): Promise<boolean> {
    let safe: string;
    try { safe = sanitiseDid(did); } catch { return false; }
    return (await this.redis.exists(FOLLOWED_KEY_PREFIX + safe, PINNED_KEY_PREFIX + safe)) > 0;
  }

  async recordFollow(followRefId: string, subjectDid: string): Promise<void> {
    const safe = sanitiseDid(subjectDid);
    await this.redis.sadd(FOLLOWED_KEY_PREFIX + safe, followMember(followRefId));
    await this.redis.set(followRefKey(followRefId), subjectDid);
    this.localVersion++;
  }

  async removeFollow(followRefId: string, subjectDid?: string | null): Promise<void> {
    const refKey = followRefKey(followRefId);
    const subject = subjectDid ?? await this.redis.get(refKey);
    if (subject) {
      // SREM drops the set (and the repo's relevance) with its last member.
      await this.redis.srem(FOLLOWED_KEY_PREFIX + sanitiseDid(subject), followMember(followRefId));
    }
    await this.redis.del(refKey);
    this.localVersion++;
  }

  async observeLocalFollow(observation: LocalFollowObservation): Promise<void> {
    try {
      if (observation.action === 'create') {
        if (!observation.subjectDid) return;
        await this.recordFollow(observation.followRefId, observation.subjectDid);
      } else {
        await this.removeFollow(observation.followRefId, observation.subjectDid);
      }
    } catch (error) {
      this.logger?.warn('AT ingress follow allowlist update failed', {
        action: observation.action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Seeds the allowlist from local follow records already in the alias store. */
  async backfillFromAliases(aliasStore: Pick<AtAliasStore, 'listActive'>): Promise<{ recorded: number }> {
    let recorded = 0;
    for (const alias of await aliasStore.listActive()) {
      if (alias.canonicalType !== 'follow' || alias.deletedAt || typeof alias.subjectDid !== 'string') continue;
      try {
        await this.recordFollow(alias.canonicalRefId, alias.subjectDid);
        recorded++;
      } catch {
        // Malformed alias; skip it.
      }
    }
    return { recorded };
  }
}

/** Interaction markers with a TTL: bounded by the active interacting repos. */
export class RedisAtIngressInteractionStore implements AtIngressInteractionStore {
  constructor(
    private readonly redis: Pick<AtIngressRelevanceRedis, 'exists' | 'set'>,
    private readonly ttlSeconds = 7 * 24 * 60 * 60,
  ) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60) {
      throw new Error('AT ingress interaction TTL must be at least 60 seconds');
    }
  }

  async hasInteracted(did: string): Promise<boolean> {
    let safe: string;
    try { safe = sanitiseDid(did); } catch { return false; }
    return (await this.redis.exists(INTERACTED_KEY_PREFIX + safe)) > 0;
  }

  async markInteracted(did: string): Promise<void> {
    await this.redis.set(INTERACTED_KEY_PREFIX + sanitiseDid(did), '1', 'EX', this.ttlSeconds);
  }
}

// ---------------------------------------------------------------------------
// In-memory collaborators (tests and single-process fixtures)
// ---------------------------------------------------------------------------

export class InMemoryAtIngressFollowAllowlist implements AtIngressFollowAllowlistReader, AtLocalFollowObserver {
  private readonly followers = new Map<string, Set<string>>();
  private readonly refs = new Map<string, string>();
  private readonly pinned = new Set<string>();
  private localVersion = 0;

  get version(): number { return this.localVersion; }

  pin(did: string): void { this.pinned.add(did); this.localVersion++; }

  async isFollowedOrPinned(did: string): Promise<boolean> {
    return this.pinned.has(did) || (this.followers.get(did)?.size ?? 0) > 0;
  }

  async observeLocalFollow(observation: LocalFollowObservation): Promise<void> {
    if (observation.action === 'create') {
      if (!observation.subjectDid) return;
      const set = this.followers.get(observation.subjectDid) ?? new Set<string>();
      set.add(observation.followRefId);
      this.followers.set(observation.subjectDid, set);
      this.refs.set(observation.followRefId, observation.subjectDid);
    } else {
      const subject = observation.subjectDid ?? this.refs.get(observation.followRefId);
      if (subject) {
        const set = this.followers.get(subject);
        set?.delete(observation.followRefId);
        if (set && set.size === 0) this.followers.delete(subject);
      }
      this.refs.delete(observation.followRefId);
    }
    this.localVersion++;
  }
}

export class InMemoryAtIngressInteractionStore implements AtIngressInteractionStore {
  private readonly marks = new Map<string, number>();
  constructor(private readonly ttlMs = 7 * 24 * 60 * 60 * 1000, private readonly now: () => number = Date.now) {}
  async hasInteracted(did: string): Promise<boolean> {
    const expiresAt = this.marks.get(did);
    if (expiresAt === undefined) return false;
    if (expiresAt <= this.now()) { this.marks.delete(did); return false; }
    return true;
  }
  async markInteracted(did: string): Promise<void> {
    this.marks.set(did, this.now() + this.ttlMs);
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface BuildAtIngressRelevanceOptions {
  mode: AtIngressRelevanceMode;
  redis: AtIngressRelevanceRedis;
  identities: IdentityBindingLookup;
  interactionTtlSeconds?: number;
  /** See DefaultAtIngressRelevancePolicyOptions.standardSite. */
  standardSite?: boolean;
  /** See DefaultAtIngressRelevancePolicyOptions.followedTags. */
  followedTags?: { readonly tags: ReadonlySet<string> } | null;
  /** See DefaultAtIngressRelevancePolicyOptions.topicSample. */
  topicSample?: Pick<TopicSample, 'openTags' | 'take'> | null;
  /** See DefaultAtIngressRelevancePolicyOptions.starterPacks. */
  starterPacks?: boolean;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface BuiltAtIngressRelevance {
  policy: AtIngressRelevancePolicy;
  /** Present in "local" mode: feed it local follow writes and backfill it. */
  followAllowlist: RedisAtIngressFollowAllowlist | null;
}

export function buildAtIngressRelevance(options: BuildAtIngressRelevanceOptions): BuiltAtIngressRelevance {
  if (options.mode === 'all') {
    return { policy: new AcceptAllAtIngressRelevancePolicy(), followAllowlist: null };
  }
  const followAllowlist = new RedisAtIngressFollowAllowlist(options.redis, options.logger);
  const policy = new DefaultAtIngressRelevancePolicy({
    allowlist: followAllowlist,
    localDirectory: new IdentityBindingLocalAtDidDirectory(options.identities),
    interactions: new RedisAtIngressInteractionStore(
      options.redis,
      options.interactionTtlSeconds ?? 7 * 24 * 60 * 60,
    ),
    ...(options.standardSite === false ? { standardSite: false } : {}),
    standardSiteBudget: new RedisAtIngressStandardSiteBudget(options.redis),
    ...(options.followedTags ? { followedTags: options.followedTags } : {}),
    ...(options.topicSample ? { topicSample: options.topicSample } : {}),
    ...(options.starterPacks === false ? { starterPacks: false } : {}),
    starterPackBudget: new RedisAtIngressStandardSiteBudget(
      options.redis, STARTER_PACK_FRAMES_PER_REPO_PER_HOUR, Date.now, STARTER_PACK_BUDGET_KEY_PREFIX,
    ),
  });
  return { policy, followAllowlist };
}
