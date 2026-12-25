/**
 * Who is on a Bluesky moderation list, read from the list owner's own repo
 * (no AppView): getRecord of the app.bsky.graph.list record (its purpose must
 * be app.bsky.graph.defs#modlist; a curation list blocks nobody), then the
 * owner's app.bsky.graph.listitem records {subject: DID, list: <list URI>},
 * paged with com.atproto.repo.listRecords from both ends at once.
 *
 * Bounded: at most `maxPages` pages of 100 records per resolution (all of the
 * owner's lists share the collection), the later ones paced so that a long
 * read stays inside the reader's request budget for the host. A list whose
 * items could not all be read is "partial": a member found is a member, but
 * "not found" is unknown, and a partial result is cached only briefly and
 * never as complete. A read that fails takes nobody off a list already read:
 * its members stand, for up to a day, while it is tried again. With no such
 * members the failure is remembered for a short while (no hammering) and
 * answers "unknown".
 *
 * Kept fresh three ways: a TTL, a periodic refresh of the lists our users
 * subscribe to (refresh), and verified firehose commits of listitem and list
 * records (applyCommit) when the firehose is on. Every change of membership is
 * reported through onChange (to drop cached answers at the Pod).
 *
 * A read takes a while (several pages); a verified commit that arrives during
 * it is never lost: the commits of the owner's repo seen while one of its
 * lists is being read are kept and applied again to what the read found
 * before it is cached (a commit sets one record absolutely, so replaying one
 * the read already saw changes nothing).
 */

import { isValidDid } from '../identity/HandleResolutionReader.js';
import {
  AT_LIST_COLLECTION,
  AT_LISTITEM_COLLECTION,
  AT_MODLIST_PURPOSE,
  parseListUri,
} from './AtBlockListUris.js';
import { BoundedTtlCache, ReadJournals, SingleFlight, withDeadline } from './AtBoundedCache.js';
import { AtRemoteRepoError, type AtRemoteRecordPage, type AtRemoteRepoReader } from './AtRemoteRepoReader.js';

export interface AtListMembership {
  uri: string;
  ownerDid: string;
  /** False when the list record is missing. */
  exists: boolean;
  purpose: string | null;
  name: string | null;
  cid: string | null;
  isModlist: boolean;
  /** listitem record key -> subject DID */
  items: Map<string, string>;
  /** subject DID -> number of listitem records naming it */
  memberCounts: Map<string, number>;
  /** False when not every listitem page could be read. */
  complete: boolean;
  fetchedAt: string;
}

export interface AtListMembershipChange {
  listUri: string;
  added: string[];
  removed: string[];
  /** The list record itself changed or went away. */
  reset?: boolean;
}

export interface AtListMembershipCheck {
  member: boolean;
  /** False when the answer "not a member" could not be established. */
  known: boolean;
}

export interface AtListCommit {
  repoDid: string;
  operation: 'create' | 'update' | 'delete';
  collection: string;
  rkey: string;
  record?: Record<string, unknown> | null;
}

export interface AtListMembershipResolverOptions {
  reader: AtRemoteRepoReader;
  maxPages?: number;
  ttlMs?: number;
  partialTtlMs?: number;
  failureTtlMs?: number;
  maxEntries?: number;
  /** Total listitem entries kept across all cached lists. */
  maxWeight?: number;
  onChange?: (change: AtListMembershipChange) => void | Promise<void>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long resolve() waits for a read before it answers with what is known so far. */
  waitMs?: number;
}

/** Pages of one read sent as fast as they answer; the rest wait PAGE_PAUSE_MS each (the reader allows 8 a second). */
const UNPACED_PAGES = 30;
const PAGE_PAUSE_MS = 250;
/** How often one read waits for the host's request budget before it gives up. */
const MAX_BUDGET_WAITS = 40;
/** How long the members of a list that can't be read any more still count. */
const LAST_KNOWN_MS = 24 * 60 * 60_000;

type Cached = AtListMembership | { failed: true; reason: string };

/** Where a listitem commit puts its record: the list (in the owner's own repo) and the subject. */
function listItemTarget(commit: AtListCommit): { destination: string | null; subject: string } {
  if (commit.operation === 'delete') return { destination: null, subject: '' };
  const listUri = typeof commit.record?.['list'] === 'string' ? (commit.record['list'] as string) : '';
  const subject = typeof commit.record?.['subject'] === 'string' ? (commit.record['subject'] as string) : '';
  const parsed = parseListUri(listUri);
  // A listitem lives in its list owner's repo: one naming another repo's list belongs to no list.
  return { destination: parsed && parsed.ownerDid === commit.repoDid ? parsed.uri : null, subject };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether these records come in strictly rising (or falling) record key order. */
function inKeyOrder(records: AtRemoteRecordPage['records'], rising: boolean): boolean {
  return records.every((record, index) => {
    const before = records[index - 1];
    return !before || (rising ? before.rkey < record.rkey : before.rkey > record.rkey);
  });
}

function emptyMembership(uri: string, ownerDid: string, fetchedAt: string): AtListMembership {
  return {
    uri,
    ownerDid,
    exists: false,
    purpose: null,
    name: null,
    cid: null,
    isModlist: false,
    items: new Map(),
    memberCounts: new Map(),
    complete: true,
    fetchedAt,
  };
}

/** Record listitem `rkey` -> subject. Returns true when the subject was not a member before. */
function addMember(membership: AtListMembership, rkey: string, subject: string): boolean {
  if (membership.items.get(rkey) === subject) return false;
  removeMember(membership, rkey);
  membership.items.set(rkey, subject);
  const count = membership.memberCounts.get(subject) ?? 0;
  membership.memberCounts.set(subject, count + 1);
  return count === 0;
}

function removeMember(membership: AtListMembership, rkey: string): boolean {
  const subject = membership.items.get(rkey);
  if (!subject) return false;
  membership.items.delete(rkey);
  const count = (membership.memberCounts.get(subject) ?? 1) - 1;
  if (count <= 0) {
    membership.memberCounts.delete(subject);
    return true;
  }
  membership.memberCounts.set(subject, count);
  return false;
}

export class AtListMembershipResolver {
  private readonly cache: BoundedTtlCache<string, Cached>;
  private readonly flights = new SingleFlight<string, AtListMembership | null>();
  /** list URI -> what the read now running has found so far (the list record is read, `complete` is false) */
  private readonly reading = new Map<string, AtListMembership>();
  /**
   * owner DID -> cached list URIs (to apply listitem deletes, which name no list). Exactly the memberships in
   * the cache: an entry leaves this index when it leaves the cache.
   */
  private readonly listsByOwner = new Map<string, Set<string>>();
  /** owner DID -> the commits of that repo seen while one of its lists is being read */
  private readonly readJournals = new ReadJournals<string, AtListCommit>();
  private readonly maxPages: number;
  private readonly ttlMs: number;
  private readonly partialTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly waitMs: number;

  public constructor(private readonly options: AtListMembershipResolverOptions) {
    this.maxPages = Math.min(Math.max(options.maxPages ?? 200, 1), 500);
    this.ttlMs = options.ttlMs ?? 15 * 60_000;
    this.partialTtlMs = options.partialTtlMs ?? 2 * 60_000;
    this.failureTtlMs = options.failureTtlMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.waitMs = options.waitMs ?? 3_500;
    this.cache = new BoundedTtlCache<string, Cached>({
      maxEntries: options.maxEntries ?? 2_000,
      maxWeight: options.maxWeight ?? 500_000,
      weigh: (value) => ('failed' in value ? 1 : value.items.size + 1),
      now: this.now,
      onRemove: (uri, value) => {
        if ('failed' in value) return;
        const lists = this.listsByOwner.get(value.ownerDid);
        if (!lists) return;
        lists.delete(uri);
        if (lists.size === 0) this.listsByOwner.delete(value.ownerDid);
      },
    });
  }

  /** The cached membership, without fetching (null when none is cached). */
  cached(listUri: string): AtListMembership | null {
    const value = this.cache.get(listUri);
    return value && !('failed' in value) ? value : null;
  }

  /**
   * The list's membership, from cache or read from the owner's repo. Null when
   * it could not be read (unknown). A long list can take a minute to read: past
   * `waitMs` the answer is the members known before, or those found so far as
   * a partial result, and the read goes on. `whole` waits for all of it.
   */
  async resolve(
    listUri: string,
    options: { fresh?: boolean; whole?: boolean } = {},
  ): Promise<AtListMembership | null> {
    const parsed = parseListUri(listUri);
    if (!parsed || parsed.uri !== listUri) return null;
    // Taken before get(), which drops an entry whose time is over.
    const previous = this.cache.peek(listUri);
    if (!options.fresh) {
      const cached = this.cache.get(listUri);
      if (cached) return 'failed' in cached ? null : cached;
    }
    const read = this.flights.run(listUri, () => this.fetch(parsed.uri, parsed.ownerDid, parsed.rkey, previous));
    if (options.whole) return read;
    const late = Symbol('late');
    const answer = await withDeadline<AtListMembership | null | typeof late>(read, this.waitMs, late);
    if (answer !== late) return answer as AtListMembership | null;
    if (previous && !('failed' in previous) && previous.isModlist) return previous;
    return this.reading.get(listUri) ?? null;
  }

  async isMember(listUri: string, did: string): Promise<AtListMembershipCheck> {
    const membership = await this.resolve(listUri);
    if (!membership) return { member: false, known: false };
    // A curation list, or a list that no longer exists, blocks nobody; the list owner is never blocked by it.
    if (!membership.isModlist || did === membership.ownerDid) return { member: false, known: true };
    if (membership.memberCounts.has(did)) return { member: true, known: true };
    return { member: false, known: membership.complete };
  }

  /** Read these lists again (the lists our users subscribe to), a few at a time. */
  async refresh(listUris: Iterable<string>, concurrency = 2): Promise<{ refreshed: number; failed: number }> {
    const queue = [...new Set(listUris)];
    let refreshed = 0;
    let failed = 0;
    const worker = async () => {
      for (let uri = queue.shift(); uri !== undefined; uri = queue.shift()) {
        const result = await this.resolve(uri, { fresh: true, whole: true }).catch(() => null);
        if (result) refreshed += 1;
        else failed += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    return { refreshed, failed };
  }

  /** A verified firehose commit of a listitem or list record: update what is cached. */
  async applyCommit(commit: AtListCommit): Promise<void> {
    if (!isValidDid(commit.repoDid)) return;
    this.recordForReads(commit);
    if (commit.collection === AT_LISTITEM_COLLECTION) {
      await this.applyListItemCommit(commit);
    } else if (commit.collection === AT_LIST_COLLECTION) {
      const uri = `at://${commit.repoDid}/${AT_LIST_COLLECTION}/${commit.rkey}`;
      const cached = this.cache.peek(uri);
      if (!cached) return;
      this.cache.delete(uri);
      if ('failed' in cached) return;
      const purpose = typeof commit.record?.['purpose'] === 'string' ? commit.record['purpose'] : null;
      if (commit.operation !== 'delete' && purpose === cached.purpose) {
        // Only the name or description changed: keep the members.
        cached.name = typeof commit.record?.['name'] === 'string' ? (commit.record['name'] as string) : cached.name;
        this.store(cached);
        return;
      }
      await this.emit({ listUri: uri, added: [], removed: [...cached.memberCounts.keys()], reset: true });
    }
  }

  private async applyListItemCommit(commit: AtListCommit): Promise<void> {
    const { destination, subject } = listItemTarget(commit);
    // A record key names one record of the owner, so it is in at most one list: a delete, or an update that moved
    // it to another list (or to none), takes it out of every other cached list of that owner first.
    await this.removeItemFromOwnerLists(commit.repoDid, commit.rkey, destination);
    if (!destination) return;

    const cached = this.cache.peek(destination);
    if (!cached || 'failed' in cached) return;
    if (!isValidDid(subject)) {
      const before = cached.items.get(commit.rkey);
      if (removeMember(cached, commit.rkey) && before) await this.emit({ listUri: destination, added: [], removed: [before] });
      this.cache.touchWeight(destination);
      return;
    }
    const before = cached.items.get(commit.rkey);
    if (before === subject) return;
    const removed = before && removeMember(cached, commit.rkey) ? [before] : [];
    const added = addMember(cached, commit.rkey, subject) ? [subject] : [];
    this.cache.touchWeight(destination);
    if (added.length > 0 || removed.length > 0) await this.emit({ listUri: destination, added, removed });
  }

  /** Take listitem `rkey` out of every cached list of `ownerDid` but `except`, reporting who left a list. */
  private async removeItemFromOwnerLists(ownerDid: string, rkey: string, except: string | null): Promise<void> {
    for (const uri of [...(this.listsByOwner.get(ownerDid) ?? [])]) {
      if (uri === except) continue;
      const cached = this.cache.peek(uri);
      if (!cached || 'failed' in cached) continue;
      const subject = cached.items.get(rkey);
      if (!subject) continue;
      const gone = removeMember(cached, rkey);
      this.cache.touchWeight(uri);
      if (gone) await this.emit({ listUri: uri, added: [], removed: [subject] });
    }
  }

  private async fetch(
    uri: string,
    ownerDid: string,
    rkey: string,
    previous: Cached | undefined,
  ): Promise<AtListMembership | null> {
    const fetchedAt = new Date(this.now()).toISOString();
    const journal = this.readJournals.start(ownerDid);
    let membership: AtListMembership;
    let interrupted = false;
    try {
      const list = await this.options.reader.getRecord(ownerDid, AT_LIST_COLLECTION, rkey);
      if (!list) {
        membership = emptyMembership(uri, ownerDid, fetchedAt);
      } else {
        const purpose = typeof list.value['purpose'] === 'string' ? (list.value['purpose'] as string) : null;
        membership = {
          ...emptyMembership(uri, ownerDid, fetchedAt),
          exists: true,
          purpose,
          name: typeof list.value['name'] === 'string' ? (list.value['name'] as string).slice(0, 640) : null,
          cid: list.cid,
          isModlist: purpose === AT_MODLIST_PURPOSE,
        };
        // A curation list blocks nobody: its items are not read.
        if (membership.isModlist) {
          membership.complete = false;
          this.reading.set(uri, membership);
          interrupted = await this.readItems(membership);
        }
      }
    } catch (error) {
      this.readJournals.finish(ownerDid, journal);
      this.options.logger?.warn('[at-blocks] could not read a moderation list', { listUri: uri, error: errorMessage(error) });
      // A failed refresh does not throw away members still known (live commits keep them current), so that a list
      // owner's server being away lifts no block: they stand until their own TTL ends, and then for up to a day
      // since they were read, while the list is tried again. Only with none is the failure remembered.
      const live = this.cache.get(uri);
      if (live && !('failed' in live)) return null;
      if (previous && !('failed' in previous) && this.now() - Date.parse(previous.fetchedAt) < LAST_KNOWN_MS) {
        previous.complete = false;
        this.store(previous, this.failureTtlMs);
        return previous;
      }
      this.cache.set(uri, { failed: true, reason: errorMessage(error) }, this.failureTtlMs);
      return null;
    } finally {
      this.reading.delete(uri);
    }

    // From here to store() nothing waits, so no commit can slip between the replay and the cached result.
    this.readJournals.finish(ownerDid, journal);
    const current = this.cache.peek(uri);
    const live = current && !('failed' in current) ? current : null;
    if (journal.overflowed) {
      // Too much changed while reading to bring the result up to date: keep what live commits made of the cache.
      this.options.logger?.warn('[at-blocks] moderation list changed too much while it was read; not cached', { listUri: uri });
      return live;
    }
    // Compared with the cache as live commits left it, so only what the read itself found is reported.
    const before = live ?? (previous && !('failed' in previous) ? previous : null);
    if (interrupted && before?.isModlist) {
      // The pages not read may name anyone who was on the list before: they stay on it.
      for (const [itemRkey, subject] of before.items) {
        if (!membership.items.has(itemRkey)) addMember(membership, itemRkey, subject);
      }
    }
    this.replay(membership, journal.commits);
    this.store(membership);
    if (before) await this.emitDiff(before, membership);
    return membership;
  }

  /** Keep a commit for every read of the owner's lists now running. */
  private recordForReads(commit: AtListCommit): void {
    if (commit.collection !== AT_LISTITEM_COLLECTION && commit.collection !== AT_LIST_COLLECTION) return;
    this.readJournals.record(commit.repoDid, { ...commit, record: commit.record ? { ...commit.record } : null });
  }

  /** Apply, in order, the commits seen while the list was read to what the read found. */
  private replay(membership: AtListMembership, commits: AtListCommit[]): void {
    for (const commit of commits) {
      if (commit.collection === AT_LIST_COLLECTION) {
        if (`at://${commit.repoDid}/${AT_LIST_COLLECTION}/${commit.rkey}` === membership.uri) this.replayListRecord(membership, commit);
        continue;
      }
      if (!membership.isModlist) continue; // a curation list's items are not kept
      const { destination, subject } = listItemTarget(commit);
      if (destination === membership.uri && isValidDid(subject)) addMember(membership, commit.rkey, subject);
      else removeMember(membership, commit.rkey);
    }
  }

  private replayListRecord(membership: AtListMembership, commit: AtListCommit): void {
    if (commit.operation === 'delete') {
      Object.assign(membership, emptyMembership(membership.uri, membership.ownerDid, membership.fetchedAt));
      return;
    }
    const purpose = typeof commit.record?.['purpose'] === 'string' ? (commit.record['purpose'] as string) : null;
    const wasModlist = membership.isModlist;
    membership.exists = true;
    membership.purpose = purpose;
    membership.isModlist = purpose === AT_MODLIST_PURPOSE;
    if (typeof commit.record?.['name'] === 'string') membership.name = (commit.record['name'] as string).slice(0, 640);
    if (!membership.isModlist) {
      membership.items.clear();
      membership.memberCounts.clear();
      membership.complete = true;
    } else if (!wasModlist) {
      membership.complete = false; // now a moderation list whose items were not read
    }
  }

  /**
   * Reads the list's items into `membership`; true when a page failed after the first ones. A list of more than one
   * page is read from both ends at once, until the two meet: pages can only be asked for one after another, so a long
   * list takes half the time. A repo that does not answer in record key order is read from one end.
   */
  private async readItems(membership: AtListMembership): Promise<boolean> {
    let pages = 0;
    let budgetWaits = 0;
    let whole = false;
    let outOfPages = false;
    let failure: unknown = null;
    /** The lowest key read from the top, and the highest read from the bottom: all beyond them is read. */
    let low: string | null = null;
    let high: string | null = null;

    const readPage = async (cursor: string | null, reverse: boolean): Promise<AtRemoteRecordPage | null> => {
      if (pages >= this.maxPages) {
        outOfPages = true;
        return null;
      }
      pages += 1;
      if (pages > UNPACED_PAGES) await this.sleep(PAGE_PAUSE_MS);
      for (;;) {
        if (whole) return null;
        try {
          return await this.options.reader.listRecords(membership.ownerDid, AT_LISTITEM_COLLECTION, {
            cursor,
            limit: 100,
            ...(reverse ? { reverse } : {}),
          });
        } catch (error) {
          // Refused here, not there: the host's request budget is spent for the moment.
          if (!(error instanceof AtRemoteRepoError && error.local && budgetWaits < MAX_BUDGET_WAITS)) throw error;
          budgetWaits += 1;
          await this.sleep(PAGE_PAUSE_MS * 2);
        }
      }
    };
    const keep = (page: AtRemoteRecordPage) => {
      for (const record of page.records) {
        if (record.value['list'] !== membership.uri) continue; // the owner's other lists share the collection
        const subject = typeof record.value['subject'] === 'string' ? (record.value['subject'] as string) : '';
        if (isValidDid(subject)) addMember(membership, record.rkey, subject);
      }
    };
    const walk = async (start: string | null, reverse: boolean): Promise<void> => {
      let cursor = start;
      try {
        do {
          const page = await readPage(cursor, reverse);
          if (!page) return;
          const last = page.records.at(-1)?.rkey ?? null;
          if (reverse && !inKeyOrder(page.records, true)) return; // `reverse` is not known there
          keep(page);
          if (reverse) high = last ?? high;
          else low = last ?? low;
          cursor = page.cursor;
          if (!cursor || (low !== null && high !== null && low <= high)) whole = true;
        } while (!whole);
      } catch (error) {
        failure ??= error;
      }
    };

    const first = await readPage(null, false);
    if (first) {
      keep(first);
      if (!first.cursor) whole = true;
      else {
        low = first.records.at(-1)?.rkey ?? null;
        const ordered = low !== null && inKeyOrder(first.records, false);
        await Promise.all([walk(first.cursor, false), ...(ordered ? [walk(null, true)] : [])]);
      }
    }
    membership.complete = whole;
    if (whole) return false;
    if (failure) {
      // Some pages were read: what was found stands, the rest is unknown.
      this.options.logger?.warn('[at-blocks] moderation list read only in part', {
        listUri: membership.uri,
        pages,
        error: errorMessage(failure),
      });
      return true;
    }
    if (outOfPages) {
      this.options.logger?.warn('[at-blocks] moderation list larger than the page budget; using what was read', {
        listUri: membership.uri,
        maxPages: this.maxPages,
        members: membership.memberCounts.size,
      });
    }
    return false;
  }

  private store(membership: AtListMembership, ttlMs = membership.complete ? this.ttlMs : this.partialTtlMs): void {
    this.cache.set(membership.uri, membership, ttlMs);
    // Not indexed when the cache did not keep it (bigger than the whole budget, or evicted at once).
    if (this.cache.peek(membership.uri) !== membership) return;
    let lists = this.listsByOwner.get(membership.ownerDid);
    if (!lists) {
      lists = new Set();
      this.listsByOwner.set(membership.ownerDid, lists);
    }
    lists.add(membership.uri);
  }

  private async emitDiff(previous: AtListMembership, next: AtListMembership): Promise<void> {
    const before = previous.isModlist ? previous.memberCounts : new Map<string, number>();
    const after = next.isModlist ? next.memberCounts : new Map<string, number>();
    const added = [...after.keys()].filter((did) => !before.has(did));
    // Not on a partial read: a member not seen there may just be on an unread page.
    const removed = next.complete ? [...before.keys()].filter((did) => !after.has(did)) : [];
    const reset = previous.isModlist !== next.isModlist || previous.exists !== next.exists;
    if (added.length > 0 || removed.length > 0 || reset) {
      await this.emit({ listUri: next.uri, added, removed, ...(reset ? { reset: true } : {}) });
    }
  }

  private async emit(change: AtListMembershipChange): Promise<void> {
    if (!this.options.onChange) return;
    try {
      await this.options.onChange(change);
    } catch (error) {
      this.options.logger?.warn('[at-blocks] could not report a moderation list change', {
        listUri: change.listUri,
        error: errorMessage(error),
      });
    }
  }
}
