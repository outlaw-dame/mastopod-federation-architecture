/**
 * Blocks by accounts on other servers, without the outside firehose.
 *
 * A block is a public record in the blocker's own repo, so whether a remote
 * account blocks one of ours can be read from its repo directly: its
 * app.bsky.graph.block records (subject: DID) and its
 * app.bsky.graph.listblock records (subject: a moderation list, whose members
 * AtListMembershipResolver reads from the list owner's repo). No AppView.
 *
 * Checked lazily, when one of our accounts interacts with the remote account
 * (write time) or the remote account's interaction reaches a Pod (inbound).
 *
 *  - Bounded: at most `maxPages` pages of 100 records per collection, and at
 *    most `maxLists` subscribed lists looked into.
 *  - Cached per remote DID: complete answers for `ttlMs`, partial ones for
 *    `partialTtlMs`; failures for `failureTtlMs` (negative caching, so a dead
 *    PDS is not asked again and again).
 *  - Single-flight per DID; the reader rate-limits per PDS host.
 *  - Fail open: a failure or an unread page means "unknown" (null), logged,
 *    never "not blocked" cached for long. A record found is a block, also
 *    when a later page or the other collection could not be read: what was
 *    read is kept as a partial result (blocks found stay blocks, the rest is
 *    unknown). Only a repo of which no page at all could be read is a
 *    failure.
 *  - The firehose, when on, stays the primary source: its verified commits of
 *    block and listblock records update what is cached here (applyCommit).
 *    One that arrives while the repo is being read is kept and applied again
 *    to what the read found before that is cached, so it is never lost to
 *    the read (nor applied to an entry the read then replaces).
 *
 * AT_BLOCK_REMOTE_CHECK=false turns the remote reads off (escape hatch).
 */

import { isValidDid } from '../identity/HandleResolutionReader.js';
import { AT_LISTBLOCK_COLLECTION, parseListUri } from './AtBlockListUris.js';
import { BoundedTtlCache, ReadJournals, SingleFlight, withDeadline } from './AtBoundedCache.js';
import type { AtListMembershipResolver } from './AtListMembershipResolver.js';
import type { AtRemoteRepoReader } from './AtRemoteRepoReader.js';

export const AT_BLOCK_REMOTE_CHECK_ENV = 'AT_BLOCK_REMOTE_CHECK';
const BLOCK_COLLECTION = 'app.bsky.graph.block';

export function isAtBlockRemoteCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AT_BLOCK_REMOTE_CHECK_ENV] !== 'false';
}

interface RemoteRepoBlocks {
  /** block record key -> subject DID */
  blocks: Map<string, string>;
  /** subject DID -> number of block records naming it */
  subjects: Map<string, number>;
  /** listblock record key -> list URI */
  listBlocks: Map<string, string>;
  complete: boolean;
  /** When the read that made this entry started (commits seen here since are applied to it). */
  readAt: number;
}

type Cached = RemoteRepoBlocks | { failed: true };

export interface AtRemoteBlockCheckerOptions {
  reader: AtRemoteRepoReader;
  lists: Pick<AtListMembershipResolver, 'isMember'>;
  maxPages?: number;
  maxLists?: number;
  ttlMs?: number;
  partialTtlMs?: number;
  failureTtlMs?: number;
  maxEntries?: number;
  maxWeight?: number;
  /** How long a caller waits for a read before answering "unknown" (the read goes on and fills the cache). */
  waitMs?: number;
  enabled?: () => boolean;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
}

export interface AtRemoteCommit {
  repoDid: string;
  operation: 'create' | 'update' | 'delete';
  collection: string;
  rkey: string;
  record?: Record<string, unknown> | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface CollectionRead {
  /** Every page was read. */
  complete: boolean;
  /** Pages read successfully (0 when the first one failed). */
  pages: number;
  error?: string;
}

function addSubject(entry: RemoteRepoBlocks, rkey: string, subject: string): void {
  removeSubject(entry, rkey);
  entry.blocks.set(rkey, subject);
  entry.subjects.set(subject, (entry.subjects.get(subject) ?? 0) + 1);
}

function removeSubject(entry: RemoteRepoBlocks, rkey: string): void {
  const subject = entry.blocks.get(rkey);
  if (!subject) return;
  entry.blocks.delete(rkey);
  const count = (entry.subjects.get(subject) ?? 1) - 1;
  if (count <= 0) entry.subjects.delete(subject);
  else entry.subjects.set(subject, count);
}

/** A block or listblock commit sets its record absolutely: applying one twice changes nothing. */
function applyToEntry(entry: RemoteRepoBlocks, commit: AtRemoteCommit): void {
  const subject = typeof commit.record?.['subject'] === 'string' ? (commit.record['subject'] as string).trim() : '';
  if (commit.collection === BLOCK_COLLECTION) {
    if (commit.operation === 'delete' || !isValidDid(subject)) removeSubject(entry, commit.rkey);
    else addSubject(entry, commit.rkey, subject);
    return;
  }
  const list = commit.operation === 'delete' ? null : parseListUri(subject);
  if (list) entry.listBlocks.set(commit.rkey, list.uri);
  else entry.listBlocks.delete(commit.rkey);
}

export class AtRemoteBlockChecker {
  private readonly cache: BoundedTtlCache<string, Cached>;
  private readonly flights = new SingleFlight<string, Cached>();
  /** remote DID -> the commits of that repo seen while it is being read */
  private readonly readJournals = new ReadJournals<string, AtRemoteCommit>();
  private readonly maxPages: number;
  private readonly maxLists: number;
  private readonly ttlMs: number;
  private readonly partialTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly waitMs: number;
  private readonly enabled: () => boolean;
  private readonly now: () => number;

  public constructor(private readonly options: AtRemoteBlockCheckerOptions) {
    this.maxPages = Math.min(Math.max(options.maxPages ?? 20, 1), 200);
    this.maxLists = Math.min(Math.max(options.maxLists ?? 50, 0), 500);
    this.ttlMs = options.ttlMs ?? 10 * 60_000;
    this.partialTtlMs = options.partialTtlMs ?? 2 * 60_000;
    this.failureTtlMs = options.failureTtlMs ?? 60_000;
    this.waitMs = options.waitMs ?? 3_000;
    this.enabled = options.enabled ?? (() => isAtBlockRemoteCheckEnabled());
    this.now = options.now ?? Date.now;
    this.cache = new BoundedTtlCache<string, Cached>({
      maxEntries: options.maxEntries ?? 5_000,
      maxWeight: options.maxWeight ?? 500_000,
      weigh: (value) => ('failed' in value ? 1 : value.blocks.size + value.listBlocks.size + 1),
      now: options.now,
    });
  }

  /**
   * Does the remote account `remoteDid` block `localDid` (by a block record or
   * a subscribed moderation list naming it)? true / false, or null when it
   * could not be established (the caller fails open).
   *
   * `notReadBefore` (ms since the epoch): an answer must come from a read that started at or after it; a cached
   * one that is older is read again (a record confirmed since may have been seen only by another replica, whose
   * commits never reached this cache). When no such read can be had, the answer is unknown.
   */
  async blocks(
    remoteDid: string,
    localDid: string,
    options: { waitMs?: number; notReadBefore?: number } = {},
  ): Promise<boolean | null> {
    if (!this.enabled() || !isValidDid(remoteDid) || !isValidDid(localDid) || remoteDid === localDid) return null;
    const waitMs = options.waitMs ?? this.waitMs;
    return withDeadline(this.check(remoteDid, localDid, options.notReadBefore ?? 0), waitMs, null);
  }

  /** Verified firehose commit of a block or listblock record in a remote repo: update the cached copy. */
  applyCommit(commit: AtRemoteCommit): void {
    if (commit.collection !== BLOCK_COLLECTION && commit.collection !== AT_LISTBLOCK_COLLECTION) return;
    this.readJournals.record(commit.repoDid, { ...commit, record: commit.record ? { ...commit.record } : null });
    const cached = this.cache.peek(commit.repoDid);
    if (!cached || 'failed' in cached) return;
    applyToEntry(cached, commit);
    this.cache.touchWeight(commit.repoDid);
  }

  invalidate(remoteDid: string): void {
    this.cache.delete(remoteDid);
  }

  private async check(remoteDid: string, localDid: string, notReadBefore: number): Promise<boolean | null> {
    let repo = await this.load(remoteDid);
    if (!('failed' in repo) && repo.readAt < notReadBefore) {
      if (this.cache.peek(remoteDid) === repo) this.cache.delete(remoteDid);
      repo = await this.load(remoteDid);
      if (!('failed' in repo) && repo.readAt < notReadBefore) return null; // joined a read that started earlier
    }
    if ('failed' in repo) return null;
    if (repo.subjects.has(localDid)) return true;

    let unknown = !repo.complete;
    const lists = [...new Set(repo.listBlocks.values())];
    if (lists.length > this.maxLists) unknown = true;
    for (const listUri of lists.slice(0, this.maxLists)) {
      if (parseListUri(listUri)?.ownerDid === localDid) continue; // the list owner is not blocked by it
      const membership = await this.options.lists.isMember(listUri, localDid).catch(() => ({ member: false, known: false }));
      if (membership.member) return true;
      if (!membership.known) unknown = true;
    }
    return unknown ? null : false;
  }

  private async load(remoteDid: string): Promise<Cached> {
    const cached = this.cache.get(remoteDid);
    if (cached) return cached;
    return this.flights.run(remoteDid, () => this.fetch(remoteDid));
  }

  private async fetch(remoteDid: string): Promise<Cached> {
    const entry: RemoteRepoBlocks = {
      blocks: new Map(),
      subjects: new Map(),
      listBlocks: new Map(),
      complete: true,
      readAt: this.now(),
    };
    const journal = this.readJournals.start(remoteDid);
    // Every collection is read, whatever became of the one before: a block record already read stays a block when
    // the listblock read fails (a budget run out, a PDS gone mid-way), and the reverse.
    let reads: Array<[string, CollectionRead]>;
    try {
      reads = [
        [
          BLOCK_COLLECTION,
          await this.readCollection(remoteDid, BLOCK_COLLECTION, (rkey, value) => {
            const subject = typeof value['subject'] === 'string' ? value['subject'].trim() : '';
            if (isValidDid(subject)) addSubject(entry, rkey, subject);
          }),
        ],
        [
          AT_LISTBLOCK_COLLECTION,
          await this.readCollection(remoteDid, AT_LISTBLOCK_COLLECTION, (rkey, value) => {
            const parsed = parseListUri(value['subject']);
            if (parsed) entry.listBlocks.set(rkey, parsed.uri);
          }),
        ],
      ];
    } finally {
      // Also when the read throws, so no journal is left running (and collecting commits) for it.
      // From here to the cache nothing waits, so no commit can slip between the replay and the cached result.
      this.readJournals.finish(remoteDid, journal);
    }
    if (journal.overflowed) {
      // Too much changed while reading to bring the result up to date: answer unknown, cache nothing.
      this.options.logger?.warn('[at-blocks] remote repo changed too much while it was read; not cached', { did: remoteDid });
      return { failed: true };
    }
    for (const commit of journal.commits) applyToEntry(entry, commit);

    entry.complete = reads.every(([, read]) => read.complete);
    const failures = reads
      .filter(([, read]) => read.error !== undefined)
      .map(([collection, read]) => ({ collection, pages: read.pages, error: read.error }));

    // Nothing read and no commit seen meanwhile: a failure. (Commits seen still count, as a partial result.)
    if (reads.every(([, read]) => read.pages === 0) && journal.commits.length === 0) {
      this.options.logger?.warn('[at-blocks] could not read the blocks of a remote account; treating as unknown', {
        did: remoteDid,
        error: failures.map((failure) => failure.error).join('; '),
      });
      const failed = { failed: true } as const;
      this.cache.set(remoteDid, failed, this.failureTtlMs);
      return failed;
    }
    if (failures.length > 0) {
      this.options.logger?.warn('[at-blocks] remote blocks read only in part', { did: remoteDid, failures });
    }
    // A partial result (a page unread or failed) is kept only briefly: what was not read is unknown, never "not blocked".
    this.cache.set(remoteDid, entry, entry.complete ? this.ttlMs : this.partialTtlMs);
    return entry;
  }

  /** Page a collection. A failed page ends the read: what was read before it stands, the rest is unread. */
  private async readCollection(
    did: string,
    collection: string,
    onRecord: (rkey: string, value: Record<string, unknown>) => void,
  ): Promise<CollectionRead> {
    let cursor: string | null = null;
    for (let page = 0; page < this.maxPages; page += 1) {
      let result;
      try {
        result = await this.options.reader.listRecords(did, collection, { cursor, limit: 100 });
      } catch (error) {
        return { complete: false, pages: page, error: errorMessage(error) };
      }
      for (const record of result.records) onRecord(record.rkey, record.value);
      cursor = result.cursor;
      if (!cursor) return { complete: true, pages: page + 1 };
    }
    return { complete: false, pages: this.maxPages };
  }
}
