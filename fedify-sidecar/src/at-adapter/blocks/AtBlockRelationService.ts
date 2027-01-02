/**
 * ATProto blocks between our accounts and anyone else, both ways.
 *
 * An app.bsky.graph.block record is public and lives in the blocker's repo
 * (atproto.com/blog/block-implementation). This service learns of them from
 *
 *   - our own write path (a block written to a local repo, by an ATProto app or
 *     by ActivityPods Settings), and
 *   - verified commits from the network firehose (someone blocks one of our
 *     accounts, or a binding left over from retired linking blocks someone),
 *
 * keeps the pairs that involve one of our accounts, tells ActivityPods about
 * every change (so the owner's Settings list follows their repo and cached
 * answers are dropped), and answers "does A block B, or B block A" for write-
 * time refusal here and inbound enforcement at the Pod.
 *
 * Enforcement is mutual, as on Bluesky: it applies whichever side blocked.
 * New follows are refused; existing follow records are never touched.
 *
 * Block lists (app.bsky.graph.listblock) count as blocks of every member of
 * the moderation list, the list owner excepted, mutually, exactly like a block
 * record: the subscriptions of our accounts are recorded here (same sources
 * as blocks), list members are read from the list owner's repo
 * (AtListMembershipResolver), and a remote account's own blocks and block
 * lists are read lazily from its repo (AtRemoteBlockChecker) when the
 * firehose has not told us. Verified firehose commits of listitem, list,
 * block and listblock records keep those caches fresh.
 *
 * A block recorded from the network (a remote repo's record) is confirmed
 * again against that repo once it is older than AT_BLOCK_REMOTE_REVERIFY_MS
 * (default 6 hours; 0 turns this off), when a relationship check needs it:
 * a deletion missed in a firehose gap then does not leave the pair blocked
 * forever. A check that cannot answer keeps the block (fails closed). Blocks
 * made by accounts hosted here come from their own repos and never expire.
 *
 * Recording is always on. AT_BLOCK_ENFORCEMENT=false only stops the sidecar
 * refusing writes (the Pod has its own switch, POD_BLOCK_ENFORCEMENT);
 * AT_BLOCK_REMOTE_CHECK=false stops the lazy reads of remote repos (and with
 * them the re-confirmation of recorded remote blocks, which then stand).
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { AtAliasRecord, AtAliasStore } from '../repo/AtAliasStore.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';
import type { AtBlockRelationStore } from './AtBlockRelationStore.js';
import type { AtListBlockSubscriptionStore } from './AtListBlockSubscriptionStore.js';
import type { AtListMembershipChange, AtListMembershipResolver } from './AtListMembershipResolver.js';
import type { AtRemoteBlockChecker } from './AtRemoteBlockChecker.js';
import {
  AT_LIST_COLLECTION,
  AT_LISTBLOCK_COLLECTION,
  AT_LISTITEM_COLLECTION,
  parseListUri,
} from './AtBlockListUris.js';

export const AT_BLOCK_COLLECTION = 'app.bsky.graph.block';
export const AT_BLOCK_ENFORCEMENT_ENV = 'AT_BLOCK_ENFORCEMENT';
export const AT_BLOCK_REMOTE_REVERIFY_ENV = 'AT_BLOCK_REMOTE_REVERIFY_MS';
const DEFAULT_REMOTE_REVERIFY_MS = 6 * 60 * 60_000;
const MIN_REMOTE_REVERIFY_MS = 60_000;

export function isAtBlockEnforcementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AT_BLOCK_ENFORCEMENT_ENV] !== 'false';
}

/**
 * How old a block recorded from the network may be before a relationship check confirms it again with the
 * remote repo: AT_BLOCK_REMOTE_REVERIFY_MS, default 6 hours, at least a minute; 0 turns re-confirmation off.
 */
export function atBlockRemoteReverifyMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[AT_BLOCK_REMOTE_REVERIFY_ENV]?.trim();
  if (!raw) return DEFAULT_REMOTE_REVERIFY_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_REMOTE_REVERIFY_MS;
  return value === 0 ? 0 : Math.max(MIN_REMOTE_REVERIFY_MS, Math.trunc(value));
}

export interface AtBlockRecordObservation {
  repoDid: string;
  operation: 'create' | 'update' | 'delete';
  collection: string;
  rkey: string;
  record?: Record<string, unknown> | null;
  /** local-repo: written through this PDS. network: a verified firehose commit. */
  source: 'local-repo' | 'network';
}

export interface AtBlockRecordObserver {
  /** Never throws: failures are logged, the write or ingest goes on. */
  observe(observation: AtBlockRecordObservation): Promise<void>;
}

/** Records of one of our repos (`rkeys`) that a commit deleted because it wrote `by` for the same subject. */
export interface AtBlockRecordsReplaced {
  by: AtBlockRecordObservation;
  rkeys: string[];
}

export interface AtBlockChangeEvent {
  event: 'block.created' | 'block.deleted';
  blockerDid: string;
  subjectDid: string;
  rkey: string;
  uri: string;
  /** Set when the blocker is one of our accounts. */
  blockerCanonicalAccountId: string | null;
  /** Set when the blocked account is one of ours. */
  subjectCanonicalAccountId: string | null;
  source: AtBlockRecordObservation['source'];
  occurredAt: string;
}

/** One of our accounts subscribed to (or left) a block list. */
export interface AtListBlockChangeEvent {
  event: 'listblock.created' | 'listblock.deleted';
  subscriberDid: string;
  listUri: string;
  rkey: string;
  uri: string;
  subscriberCanonicalAccountId: string | null;
  source: AtBlockRecordObservation['source'];
  occurredAt: string;
}

/** The members of a moderation list that matters here changed. */
export interface AtListMembersChangeEvent {
  event: 'list.members.changed';
  listUri: string;
  added: string[];
  removed: string[];
  /** More DIDs changed than are listed. */
  truncated: boolean;
  /** The list itself changed (purpose, gone): every answer about it is stale. */
  reset: boolean;
  /** Our accounts subscribed to the list. */
  subscriberCanonicalAccountIds: string[];
  /** Our accounts among the DIDs that were added or removed. */
  memberCanonicalAccountIds: string[];
  occurredAt: string;
}

/** An account hosted here changed its ATProto preferences (see AtActorPreferencesService). */
export interface AtPreferencesChangeEvent {
  event: 'preferences.updated';
  did: string;
  canonicalAccountId: string;
  occurredAt: string;
}

export type AtBlockNotice =
  | AtBlockChangeEvent
  | AtListBlockChangeEvent
  | AtListMembersChangeEvent
  | AtPreferencesChangeEvent;

export interface AtBlockChangeNotifier {
  notify(event: AtBlockNotice): Promise<void>;
}

export interface AtBlockRelationship {
  /** The first account blocks the second. */
  blocking: boolean;
  /** The second account blocks the first. */
  blockedBy: boolean;
  /** Set when the first account blocks the second through this block list. */
  blockingByList?: string;
  /** Set when the second account blocks the first through this block list. */
  blockedByList?: string;
}

export interface AtBlockLogger {
  info?(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface AtBlockRelationServiceDeps {
  store: AtBlockRelationStore;
  /** Block-list subscriptions of our accounts; without it block lists are not honoured. */
  listSubscriptions?: AtListBlockSubscriptionStore;
  /** Members of moderation lists; required with listSubscriptions. */
  lists?: Pick<AtListMembershipResolver, 'isMember' | 'resolve' | 'applyCommit'>;
  /** Lazy reads of remote accounts' own blocks; without it only recorded blocks count. */
  remoteChecker?: Pick<AtRemoteBlockChecker, 'blocks' | 'applyCommit'>;
  identityRepo: { getByAtprotoDid(did: string): Promise<IdentityBinding | null> };
  notifier?: AtBlockChangeNotifier;
  logger?: AtBlockLogger;
  now?: () => Date;
  /** See atBlockRemoteReverifyMs (the default); 0 turns re-confirmation of network blocks off. */
  remoteReverifyMs?: number;
}

const MAX_NOTICE_DIDS = 100;

/** One block or listblock record of one repo: live observations and the backfill of it take turns. */
function recordLockKey(collection: string, repoDid: string, rkey: string): string {
  return `${collection}|${repoDid}|${rkey}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Our own repo, written through this PDS. A binding left over from retired
 * linking (isExternalAtprotoBinding) is not: its repo is on another PDS.
 */
export function isLocallyHostedBinding(binding: IdentityBinding | null | undefined): boolean {
  return Boolean(binding && !isExternalAtprotoBinding(binding));
}

export class AtBlockRelationService implements AtBlockRecordObserver {
  private readonly now: () => Date;
  /** record -> the tail of the work queued on it (removed when idle) */
  private readonly recordLocks = new Map<string, Promise<void>>();
  private readonly remoteReverifyMs: number;

  public constructor(private readonly deps: AtBlockRelationServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.remoteReverifyMs = Math.max(0, deps.remoteReverifyMs ?? atBlockRemoteReverifyMs());
  }

  async observe(observation: AtBlockRecordObservation): Promise<void> {
    const { collection } = observation;
    if (
      collection !== AT_BLOCK_COLLECTION &&
      collection !== AT_LISTBLOCK_COLLECTION &&
      collection !== AT_LISTITEM_COLLECTION &&
      collection !== AT_LIST_COLLECTION
    ) {
      return;
    }
    try {
      if (collection === AT_LISTITEM_COLLECTION || collection === AT_LIST_COLLECTION) {
        // List members (a list's items live in its owner's repo); records of our own repos come through the
        // write path, so only network commits carry news here.
        if (this.deps.lists) {
          await this.deps.lists.applyCommit({
            repoDid: observation.repoDid,
            operation: observation.operation,
            collection,
            rkey: observation.rkey,
            record: observation.record ?? null,
          });
        }
        return;
      }
      const key = recordLockKey(collection, observation.repoDid, observation.rkey);
      if (collection === AT_LISTBLOCK_COLLECTION) {
        await this.serialized(key, () => this.applyListBlock(observation));
        return;
      }
      await this.serialized(key, () => this.apply(observation));
    } catch (error) {
      this.deps.logger?.warn('[at-blocks] could not record a block record', {
        repoDid: observation.repoDid,
        rkey: observation.rkey,
        operation: observation.operation,
        source: observation.source,
        error: errorMessage(error),
      });
    }
  }

  /**
   * A block or block-list record took the place of earlier ones. The new record is known before the old ones are
   * forgotten, so the block holds throughout, and ActivityPods is not told that it ended. Never throws.
   */
  async replaced({ by, rkeys }: AtBlockRecordsReplaced): Promise<void> {
    const { repoDid, collection } = by;
    const store = collection === AT_BLOCK_COLLECTION
      ? this.deps.store
      : collection === AT_LISTBLOCK_COLLECTION ? this.deps.listSubscriptions : undefined;
    if (!store) return;
    await this.observe(by);
    for (const rkey of rkeys) {
      try {
        await this.serialized(recordLockKey(collection, repoDid, rkey), async () => {
          await store.remove(repoDid, rkey);
        });
      } catch (error) {
        this.deps.logger?.warn('[at-blocks] could not forget a replaced block record', {
          repoDid,
          rkey,
          error: errorMessage(error),
        });
      }
    }
  }

  /**
   * Does the first account block the second, and the second the first? By a
   * block record, or a subscribed moderation list that names the other
   * account. Remote accounts' own repos are read lazily (bounded, cached) when
   * the recorded state does not already answer; an unknown answer counts as no
   * block (fail open).
   */
  async relationship(firstDid: string, secondDid: string): Promise<AtBlockRelationship> {
    if (!isValidDid(firstDid) || !isValidDid(secondDid) || firstDid === secondDid) {
      return { blocking: false, blockedBy: false };
    }
    const [blocking, blockedBy] = await Promise.all([
      this.deps.store.isBlocking(firstDid, secondDid),
      this.deps.store.isBlocking(secondDid, firstDid),
    ]);
    const result: AtBlockRelationship = { blocking, blockedBy };
    let bindings: Promise<[IdentityBinding | null, IdentityBinding | null]> | null = null;
    const bindingsOf = () =>
      (bindings ??= Promise.all([
        this.deps.identityRepo.getByAtprotoDid(firstDid),
        this.deps.identityRepo.getByAtprotoDid(secondDid),
      ]));
    // A recorded block by a repo not hosted here came from the network: confirmed again once it is old.
    if ((result.blocking || result.blockedBy) && this.deps.remoteChecker && this.remoteReverifyMs > 0) {
      const [first, second] = await bindingsOf();
      if (result.blocking && !isLocallyHostedBinding(first)) {
        result.blocking = await this.reconfirmRecordedBlock(firstDid, secondDid, first);
      }
      if (result.blockedBy && !isLocallyHostedBinding(second)) {
        result.blockedBy = await this.reconfirmRecordedBlock(secondDid, firstDid, second);
      }
    }
    if (!result.blocking) {
      const list = await this.blockingList(firstDid, secondDid);
      if (list) {
        result.blocking = true;
        result.blockingByList = list;
      }
    }
    if (!result.blockedBy) {
      const list = await this.blockingList(secondDid, firstDid);
      if (list) {
        result.blockedBy = true;
        result.blockedByList = list;
      }
    }
    if ((!result.blocking || !result.blockedBy) && this.deps.remoteChecker) {
      const [first, second] = await bindingsOf();
      // A repo not hosted here, checked only about one of our accounts.
      if (!result.blocking && second && !isLocallyHostedBinding(first)) {
        result.blocking = (await this.remoteBlocks(firstDid, secondDid)) === true;
      }
      if (!result.blockedBy && first && !isLocallyHostedBinding(second)) {
        result.blockedBy = (await this.remoteBlocks(secondDid, firstDid)) === true;
      }
    }
    return result;
  }

  /**
   * A block of `localDid` by the remote repo `remoteDid`, recorded from the network: still standing? Confirmed
   * against the remote repo when the last confirmation is older than remoteReverifyMs. A repo that no longer
   * blocks drops the recorded records (and the Pod is told); an answer that cannot be had keeps the block.
   */
  private async reconfirmRecordedBlock(
    remoteDid: string,
    localDid: string,
    remote: IdentityBinding | null,
  ): Promise<boolean> {
    const now = this.now().getTime();
    const verifiedAt = await this.deps.store.verifiedAt(remoteDid, localDid).catch(() => null);
    if (verifiedAt !== null && now - verifiedAt < this.remoteReverifyMs) return true;
    // Only a read made after the last confirmation can say the block is gone: a cached read from before it (made
    // on this replica while another one saw the record) would drop a block that stands.
    const answer = await this.remoteBlocks(remoteDid, localDid, verifiedAt ?? 0);
    if (answer === null) return true; // unknown: the recorded block stands (fail closed)
    if (answer) {
      await this.deps.store.markVerified(remoteDid, localDid, now).catch(() => undefined);
      return true;
    }
    // The remote repo no longer blocks this account: its block records were deleted while we were not listening.
    // Unless a block record of the pair was seen on the network while the repo was read (it confirms the pair).
    if ((await this.deps.store.verifiedAt(remoteDid, localDid).catch(() => verifiedAt)) !== verifiedAt) return true;
    const rkeys = await this.deps.store.removePair(remoteDid, localDid);
    this.deps.logger?.info?.('[at-blocks] a recorded remote block is gone from its repo; dropped', {
      remoteDid,
      localDid,
      records: rkeys.length,
    });
    for (const rkey of rkeys) await this.notify('block.deleted', remoteDid, localDid, rkey, remote, 'network');
    return false;
  }

  /** The block list through which `subscriberDid` (one of ours) blocks `targetDid`, or null. */
  private async blockingList(subscriberDid: string, targetDid: string): Promise<string | null> {
    const { listSubscriptions, lists } = this.deps;
    if (!listSubscriptions || !lists) return null;
    let subscribed: string[];
    try {
      subscribed = await listSubscriptions.listsOf(subscriberDid);
    } catch (error) {
      this.deps.logger?.warn('[at-blocks] could not read block-list subscriptions', {
        subscriberDid,
        error: errorMessage(error),
      });
      return null;
    }
    for (const listUri of subscribed) {
      if (parseListUri(listUri)?.ownerDid === targetDid) continue; // the list owner is not blocked by it
      try {
        if ((await lists.isMember(listUri, targetDid)).member) return listUri;
      } catch (error) {
        this.deps.logger?.warn('[at-blocks] block-list check failed for one list', {
          listUri,
          targetDid,
          error: errorMessage(error),
        });
      }
    }
    return null;
  }

  private async remoteBlocks(remoteDid: string, localDid: string, notReadBefore = 0): Promise<boolean | null> {
    try {
      const checker = this.deps.remoteChecker!;
      return await (notReadBefore > 0 ? checker.blocks(remoteDid, localDid, { notReadBefore }) : checker.blocks(remoteDid, localDid));
    } catch (error) {
      this.deps.logger?.warn('[at-blocks] remote block check failed, treating as unknown', {
        remoteDid,
        localDid,
        error: errorMessage(error),
      });
      return null;
    }
  }

  /**
   * The members of a moderation list changed (firehose commit or a refresh):
   * tell ActivityPods which of our accounts' cached answers are stale.
   */
  async handleListMembershipChange(change: AtListMembershipChange): Promise<void> {
    if (!this.deps.notifier) return;
    const subscribers = this.deps.listSubscriptions
      ? await this.deps.listSubscriptions.subscribersOf(change.listUri).catch(() => [] as string[])
      : [];
    const changed = [...new Set([...change.added, ...change.removed])];
    const capped = changed.slice(0, MAX_NOTICE_DIDS);
    const canonicalIds = async (dids: string[]) => {
      const ids = new Set<string>();
      for (const did of dids) {
        const binding = await this.deps.identityRepo.getByAtprotoDid(did).catch(() => null);
        if (binding?.canonicalAccountId) ids.add(binding.canonicalAccountId);
      }
      return [...ids];
    };
    const subscriberCanonicalAccountIds = await canonicalIds(subscribers);
    const memberCanonicalAccountIds = await canonicalIds(capped);
    if (subscriberCanonicalAccountIds.length === 0 && memberCanonicalAccountIds.length === 0) return;
    try {
      await this.deps.notifier.notify({
        event: 'list.members.changed',
        listUri: change.listUri,
        added: change.added.slice(0, MAX_NOTICE_DIDS),
        removed: change.removed.slice(0, MAX_NOTICE_DIDS),
        truncated: changed.length > capped.length || change.added.length > MAX_NOTICE_DIDS || change.removed.length > MAX_NOTICE_DIDS,
        reset: change.reset === true,
        subscriberCanonicalAccountIds,
        memberCanonicalAccountIds,
        occurredAt: this.now().toISOString(),
      });
    } catch (error) {
      this.deps.logger?.warn('[at-blocks] could not tell ActivityPods about a block-list change', {
        listUri: change.listUri,
        error: errorMessage(error),
      });
    }
  }

  private async applyListBlock(observation: AtBlockRecordObservation): Promise<void> {
    const { repoDid, rkey, source } = observation;
    if (!isValidDid(repoDid) || typeof rkey !== 'string' || rkey.length === 0) return;
    const subscriber = await this.deps.identityRepo.getByAtprotoDid(repoDid);
    if (!subscriber) {
      // A remote account's block list: read lazily from its repo; keep the cached copy in step.
      if (source === 'network') this.deps.remoteChecker?.applyCommit({ ...observation, record: observation.record ?? null });
      return;
    }
    if (source === 'network' && isLocallyHostedBinding(subscriber)) return;
    const store = this.deps.listSubscriptions;
    if (!store) return;

    const removePrevious = async () => {
      const previous = await store.remove(repoDid, rkey);
      if (previous) await this.notifyListBlock('listblock.deleted', repoDid, previous, rkey, subscriber, source);
      return previous;
    };

    if (observation.operation === 'delete') {
      await removePrevious();
      return;
    }
    const parsed = parseListUri(observation.record?.['subject']);
    if (!parsed) {
      if (observation.operation === 'update') await removePrevious();
      return;
    }
    if (observation.operation === 'update') {
      const previous = await store.remove(repoDid, rkey);
      await store.put(repoDid, rkey, parsed.uri);
      if (previous === parsed.uri) return;
      if (previous) await this.notifyListBlock('listblock.deleted', repoDid, previous, rkey, subscriber, source);
    } else if (!(await store.put(repoDid, rkey, parsed.uri))) {
      return;
    }
    // Read the list now, so the first check does not wait for it.
    void this.deps.lists?.resolve(parsed.uri).catch(() => null);
    await this.notifyListBlock('listblock.created', repoDid, parsed.uri, rkey, subscriber, source);
  }

  private async notifyListBlock(
    event: AtListBlockChangeEvent['event'],
    subscriberDid: string,
    listUri: string,
    rkey: string,
    subscriber: IdentityBinding,
    source: AtBlockRecordObservation['source'],
  ): Promise<void> {
    if (!this.deps.notifier) return;
    try {
      await this.deps.notifier.notify({
        event,
        subscriberDid,
        listUri,
        rkey,
        uri: `at://${subscriberDid}/${AT_LISTBLOCK_COLLECTION}/${rkey}`,
        subscriberCanonicalAccountId: subscriber.canonicalAccountId ?? null,
        source,
        occurredAt: this.now().toISOString(),
      });
    } catch (error) {
      this.deps.logger?.warn('[at-blocks] could not tell ActivityPods about a block-list subscription', {
        event,
        subscriberDid,
        listUri,
        error: errorMessage(error),
      });
    }
  }

  /**
   * Record the block and listblock records our write path already holds
   * (alias store), so a relation store that starts empty (new deployment,
   * lost keys) agrees with the repos again. Idempotent; meant to run once in
   * the background at start, while writes go on.
   *
   * The list of aliases is only a snapshot: each record is written from its
   * alias as it is when the backfill reaches it, re-read under the same
   * per-record turn as live observations, so an unblock or a subject change
   * made after the snapshot is never undone. (The write path updates the
   * alias before it reports the record here, so a live change is either
   * already in the alias or queued behind the backfill's turn.)
   */
  async backfillFromAliases(
    aliasStore: Pick<AtAliasStore, 'listActive' | 'getByCanonicalRefId'>,
  ): Promise<{ recorded: number }> {
    let recorded = 0;
    for (const snapshot of await aliasStore.listActive()) {
      if (snapshot.collection !== AT_BLOCK_COLLECTION && snapshot.collection !== AT_LISTBLOCK_COLLECTION) continue;
      if (snapshot.collection === AT_LISTBLOCK_COLLECTION && !this.deps.listSubscriptions) continue;
      if (snapshot.deletedAt || !isValidDid(snapshot.did)) continue;
      const key = recordLockKey(snapshot.collection, snapshot.did, snapshot.rkey);
      if (await this.serialized(key, () => this.backfillRecord(aliasStore, snapshot))) recorded += 1;
    }
    return { recorded };
  }

  /** One record of the backfill, from its alias as it is now; false when it is gone, moved or already known. */
  private async backfillRecord(
    aliasStore: Pick<AtAliasStore, 'getByCanonicalRefId'>,
    snapshot: AtAliasRecord,
  ): Promise<boolean> {
    const alias = await aliasStore.getByCanonicalRefId(snapshot.canonicalRefId);
    if (
      !alias ||
      alias.deletedAt ||
      alias.did !== snapshot.did ||
      alias.collection !== snapshot.collection ||
      alias.rkey !== snapshot.rkey
    ) {
      return false;
    }
    if (alias.collection === AT_LISTBLOCK_COLLECTION) {
      const parsed = parseListUri(alias.subjectUri);
      return Boolean(parsed && this.deps.listSubscriptions && (await this.deps.listSubscriptions.put(alias.did, alias.rkey, parsed.uri)));
    }
    if (!alias.subjectDid || !isValidDid(alias.subjectDid)) return false;
    return this.deps.store.put(alias.did, alias.rkey, alias.subjectDid);
  }

  /** Run `task` after everything already queued on `key`, one at a time. */
  private async serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.recordLocks.get(key) ?? Promise.resolve()).then(task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.recordLocks.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.recordLocks.get(key) === settled) this.recordLocks.delete(key);
    }
  }

  private async apply(observation: AtBlockRecordObservation): Promise<void> {
    const { repoDid, rkey, source } = observation;
    if (!isValidDid(repoDid) || typeof rkey !== 'string' || rkey.length === 0) return;

    const blocker = await this.deps.identityRepo.getByAtprotoDid(repoDid);
    // A remote repo's block records: keep a lazily read copy (AtRemoteBlockChecker) in step.
    if (source === 'network' && !isLocallyHostedBinding(blocker)) {
      this.deps.remoteChecker?.applyCommit({ ...observation, record: observation.record ?? null });
    }
    // Our own repos are written through this PDS, which records them as they are written. A network copy of
    // the same commit (a relay that carries this PDS) can arrive late, after a delete, and must not undo it.
    if (source === 'network' && isLocallyHostedBinding(blocker)) return;

    if (observation.operation === 'delete') {
      const subjectDid = await this.deps.store.remove(repoDid, rkey);
      if (subjectDid) await this.notify('block.deleted', repoDid, subjectDid, rkey, blocker, source);
      return;
    }

    const subjectDid = typeof observation.record?.['subject'] === 'string'
      ? (observation.record['subject'] as string).trim()
      : '';
    if (!isValidDid(subjectDid) || subjectDid === repoDid) {
      // An update that now names no valid subject ends what the record blocked before.
      if (observation.operation === 'update') {
        const previous = await this.deps.store.remove(repoDid, rkey);
        if (previous) await this.notify('block.deleted', repoDid, previous, rkey, blocker, source);
      }
      return;
    }

    const subject = blocker ? null : await this.deps.identityRepo.getByAtprotoDid(subjectDid);
    if (!blocker && !subject) {
      // Neither side is one of our accounts: nothing to keep (an update may end a block that involved one).
      if (observation.operation === 'update') {
        const previous = await this.deps.store.remove(repoDid, rkey);
        if (previous) await this.notify('block.deleted', repoDid, previous, rkey, blocker, source);
      }
      return;
    }

    // A remote repo's record, just seen on the network: the pair is confirmed now.
    const confirm = async () => {
      if (source === 'network' && !isLocallyHostedBinding(blocker)) {
        await this.deps.store.markVerified(repoDid, subjectDid, this.now().getTime());
      }
    };

    if (observation.operation === 'update') {
      const previous = await this.deps.store.remove(repoDid, rkey);
      await this.deps.store.put(repoDid, rkey, subjectDid);
      await confirm();
      if (previous === subjectDid) return;
      if (previous) await this.notify('block.deleted', repoDid, previous, rkey, blocker, source);
      await this.notify('block.created', repoDid, subjectDid, rkey, blocker, source, subject);
      return;
    }

    const created = await this.deps.store.put(repoDid, rkey, subjectDid);
    await confirm();
    if (created) await this.notify('block.created', repoDid, subjectDid, rkey, blocker, source, subject);
  }

  private async notify(
    event: AtBlockChangeEvent['event'],
    blockerDid: string,
    subjectDid: string,
    rkey: string,
    blocker: IdentityBinding | null,
    source: AtBlockRecordObservation['source'],
    knownSubject?: IdentityBinding | null,
  ): Promise<void> {
    if (!this.deps.notifier) return;
    try {
      const subject = knownSubject !== undefined && knownSubject !== null
        ? knownSubject
        : await this.deps.identityRepo.getByAtprotoDid(subjectDid);
      await this.deps.notifier.notify({
        event,
        blockerDid,
        subjectDid,
        rkey,
        uri: `at://${blockerDid}/${AT_BLOCK_COLLECTION}/${rkey}`,
        blockerCanonicalAccountId: blocker?.canonicalAccountId ?? null,
        subjectCanonicalAccountId: subject?.canonicalAccountId ?? null,
        source,
        occurredAt: this.now().toISOString(),
      });
    } catch (error) {
      // The Pod reconciles Settings from the repo and its cached answers expire; a lost notice is not lost data.
      this.deps.logger?.warn('[at-blocks] could not tell ActivityPods about a block change', {
        event,
        blockerDid,
        subjectDid,
        error: errorMessage(error),
      });
    }
  }
}
