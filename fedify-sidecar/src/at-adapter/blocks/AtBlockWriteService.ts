/**
 * Blocks that ActivityPods Settings asks for, written to the owner's own repo.
 *
 * A block of an ATProto account made in Settings becomes an
 * app.bsky.graph.block record in the owner's repo, through the same write
 * gateway as every other record (normalizer, policy gate, canonical write
 * service, projection), so it is written wherever follows are written.
 * Removing it deletes the record (every record of the owner that blocks the
 * same DID, including ones written by ATProto apps).
 *
 * Safety: the subject is always a DID. A handle is resolved and accepted only
 * when it resolves both ways (handle -> DID and the DID document names the
 * handle back), so a record is never written for the wrong account.
 * Idempotent: a subject already blocked by a block record of the owner is not
 * blocked again, and the record key is derived from (owner, subject). Only
 * direct block records count: a subject blocked through a subscribed
 * moderation list still gets its own record, so leaving the list (or the list
 * dropping the subject) does not lift a block the owner asked for. Unblocking
 * deletes only block records and never touches list subscriptions.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { AtAliasRecord } from '../repo/AtAliasStore.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { AtWriteGateway } from '../writes/AtWriteTypes.js';
import { isValidDid, isValidHandle } from '../identity/HandleResolutionReader.js';
import { AT_BLOCK_COLLECTION, isLocallyHostedBinding } from './AtBlockRelationService.js';
import { tidFromHash } from '../repo/AtRkeyService.js';
import { AT_LIST_COLLECTION, AT_LISTBLOCK_COLLECTION, isValidRkey, parseListUri } from './AtBlockListUris.js';
import type { AtListMembership } from './AtListMembershipResolver.js';

export class AtBlockWriteError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AtBlockWriteError';
  }
}

export interface AtBlockIdentityResolver {
  resolveHandleToDid(handle: string): Promise<string | null>;
  resolveDocument(did: string): Promise<{ did: string; didDocument: Record<string, unknown>; handle: string | null }>;
}

export interface AtBlockWriteServiceDeps {
  writeGateway: Pick<AtWriteGateway, 'createRecord' | 'deleteRecord'>;
  identityRepo: {
    getByCanonicalAccountId(id: string): Promise<IdentityBinding | null>;
    getByAtprotoHandle(handle: string): Promise<IdentityBinding | null>;
  };
  aliasStore: {
    getByCanonicalRefId(id: string): Promise<AtAliasRecord | null>;
    listBlocksByDid(did: string): Promise<AtAliasRecord[]>;
  };
  identityResolver?: AtBlockIdentityResolver;
  /**
   * The account's repository. A block alias whose first commit failed has no record behind it: Settings then writes
   * the block again (same record key) instead of answering "already blocked".
   */
  repo?: { recordExists(did: string, collection: string, rkey: string): Promise<boolean> };
  /** Moderation lists (purpose check on subscribe, names in the listing); needed for block lists. */
  lists?: {
    resolve(listUri: string, options?: { fresh?: boolean }): Promise<AtListMembership | null>;
    cached(listUri: string): AtListMembership | null;
  };
  /** Our accounts' current block-list subscriptions (records written by ATProto apps included). */
  listSubscriptions?: { listsOf(subscriberDid: string): Promise<string[]> };
  now?: () => Date;
}

export interface AtListBlockWriteResult {
  created: boolean;
  listUri: string;
  uri: string | null;
  rkey: string | null;
  name: string | null;
}

export interface AtListBlockListing {
  did: string;
  lists: Array<{
    uri: string;
    rkey: string;
    listUri: string;
    createdAt: string;
    name: string | null;
    memberCount: number | null;
    complete: boolean | null;
  }>;
  /** Lists whose listblock records were all deleted, with the latest deletion time. */
  removed: Array<{ listUri: string; deletedAt: string }>;
}

export interface AtBlockWriteResult {
  created: boolean;
  subjectDid: string;
  uri: string | null;
  rkey: string | null;
}

export interface AtBlockListing {
  did: string;
  blocks: Array<{ uri: string; rkey: string; subjectDid: string; createdAt: string }>;
  /** DIDs whose block records were all deleted, with the latest deletion time. */
  removed: Array<{ subjectDid: string; deletedAt: string }>;
}

/**
 * Same derivation as the protocol bridge's social records: stable per (owner, subject). `salt` gives another
 * one, for when the derived record key holds a record an ATProto app has since pointed at someone else.
 */
export function blockCanonicalRefId(ownerDid: string, subjectDid: string, salt?: string): string {
  return createHash('sha256').update(`block:${ownerDid}:${subjectDid}${salt ? `:${salt}` : ''}`).digest('hex');
}

export function listBlockCanonicalRefId(ownerDid: string, listUri: string, salt?: string): string {
  return createHash('sha256').update(`listblock:${ownerDid}:${listUri}${salt ? `:${salt}` : ''}`).digest('hex');
}

/** A block's record key: a TID, as app.bsky.graph.block's lexicon asks, the same every time for one block. */
export function blockRkey(canonicalRefId: string): string {
  return tidFromHash(canonicalRefId);
}

function normalizeSubjectInput(subject: unknown): string {
  if (typeof subject !== 'string') return '';
  let value = subject.trim();
  if (value.toLowerCase().startsWith('at://')) value = value.slice(5).split('/')[0] ?? '';
  if (value.startsWith('@')) value = value.slice(1);
  return value;
}

export class AtBlockWriteService {
  private readonly now: () => Date;

  public constructor(private readonly deps: AtBlockWriteServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async block(canonicalAccountId: string, subject: string): Promise<AtBlockWriteResult> {
    const owner = await this.requireLocalOwner(canonicalAccountId);
    const subjectDid = await this.resolveSubjectDid(subject);
    if (subjectDid === owner.atprotoDid) {
      throw new AtBlockWriteError(400, 'InvalidSubject', 'An account cannot block itself');
    }

    const derivedRefId = blockCanonicalRefId(owner.atprotoDid, subjectDid);
    const existing = await this.deps.aliasStore.getByCanonicalRefId(derivedRefId);
    // A live alias whose record never reached the repository (its first commit failed) is written again below.
    const pending = !!existing && !existing.deletedAt && !(await this.inRepo(owner.atprotoDid, existing));
    if (existing && !existing.deletedAt && !pending && existing.subjectDid === subjectDid) {
      return { created: false, subjectDid, uri: existing.atUri, rkey: existing.rkey };
    }
    // A block record written by an ATProto app (another record key) already blocks this account. Only a direct
    // block record counts here, never a subscribed block list naming the subject.
    for (const direct of await this.directBlockRecords(owner.atprotoDid, subjectDid)) {
      if (direct.canonicalRefId === derivedRefId) continue;
      if (await this.inRepo(owner.atprotoDid, direct)) {
        return { created: false, subjectDid, uri: direct.atUri, rkey: direct.rkey };
      }
    }

    // The derived record key still holds a record that an ATProto app has pointed at another account (putRecord):
    // that block stays, this one gets a record key of its own.
    const canonicalRefId = existing && !existing.deletedAt && !pending
      ? blockCanonicalRefId(owner.atprotoDid, subjectDid, randomUUID())
      : derivedRefId;
    const rkey = blockRkey(canonicalRefId);
    const result = await this.deps.writeGateway.createRecord(
      {
        repo: owner.atprotoDid,
        collection: AT_BLOCK_COLLECTION,
        rkey,
        validate: true,
        record: {
          $type: AT_BLOCK_COLLECTION,
          subject: subjectDid,
          createdAt: this.now().toISOString(),
          _bridgeCanonicalRefId: canonicalRefId,
        },
      },
      this.sessionFor(owner),
    );
    return { created: true, subjectDid, uri: result.uri, rkey };
  }

  async unblock(canonicalAccountId: string, subject: string): Promise<{ deleted: number; subjectDid: string }> {
    const owner = await this.requireLocalOwner(canonicalAccountId);
    const subjectDid = await this.resolveSubjectDid(subject);
    // Block records only: a block list the owner subscribes to stays (it is left with unsubscribeList).
    const records = await this.directBlockRecords(owner.atprotoDid, subjectDid);
    const auth = this.sessionFor(owner);
    for (const alias of records) {
      await this.deps.writeGateway.deleteRecord(
        {
          repo: owner.atprotoDid,
          collection: AT_BLOCK_COLLECTION,
          rkey: alias.rkey,
          bridgeCanonicalRefId: alias.canonicalRefId,
        },
        auth,
      );
    }
    return { deleted: records.length, subjectDid };
  }

  async list(canonicalAccountId: string): Promise<AtBlockListing> {
    const owner = await this.requireLocalOwner(canonicalAccountId);
    const aliases = (await this.deps.aliasStore.listBlocksByDid(owner.atprotoDid)).filter(
      (alias) =>
        alias.collection === AT_BLOCK_COLLECTION &&
        alias.did === owner.atprotoDid &&
        typeof alias.subjectDid === 'string' &&
        isValidDid(alias.subjectDid),
    );
    const blocks: AtBlockListing['blocks'] = [];
    const active = new Set<string>();
    const deletedAt = new Map<string, string>();
    for (const alias of aliases) {
      const subjectDid = alias.subjectDid as string;
      if (!alias.deletedAt) {
        active.add(subjectDid);
        blocks.push({ uri: alias.atUri, rkey: alias.rkey, subjectDid, createdAt: alias.createdAt });
      } else if ((deletedAt.get(subjectDid) ?? '') < alias.deletedAt) {
        deletedAt.set(subjectDid, alias.deletedAt);
      }
    }
    const removed = [...deletedAt.entries()]
      .filter(([subjectDid]) => !active.has(subjectDid))
      .map(([subjectDid, at]) => ({ subjectDid, deletedAt: at }));
    return { did: owner.atprotoDid, blocks, removed };
  }

  /**
   * Subscribe to a Bluesky moderation list: an app.bsky.graph.listblock record
   * in the owner's repo, so every member of the list is blocked (the list
   * owner excepted). Only a list whose purpose is app.bsky.graph.defs#modlist
   * is accepted (a curation list blocks nobody). Idempotent.
   */
  async subscribeList(canonicalAccountId: string, list: string): Promise<AtListBlockWriteResult> {
    const owner = await this.requireLocalOwner(canonicalAccountId);
    const listUri = await this.resolveListUri(list);
    const lists = this.requireLists();

    const derivedRefId = listBlockCanonicalRefId(owner.atprotoDid, listUri);
    const existing = await this.deps.aliasStore.getByCanonicalRefId(derivedRefId);
    if (existing && !existing.deletedAt && existing.subjectUri === listUri) {
      return { created: false, listUri, uri: existing.atUri, rkey: existing.rkey, name: lists.cached(listUri)?.name ?? null };
    }
    // A record written by an ATProto app (another record key) already subscribes to this list.
    if (this.deps.listSubscriptions && (await this.deps.listSubscriptions.listsOf(owner.atprotoDid)).includes(listUri)) {
      return { created: false, listUri, uri: null, rkey: null, name: lists.cached(listUri)?.name ?? null };
    }

    const membership = await lists.resolve(listUri, { fresh: true });
    if (!membership) {
      throw new AtBlockWriteError(502, 'ListUnavailable', `Could not read the list ${listUri} from its owner's repo`);
    }
    if (!membership.exists) throw new AtBlockWriteError(404, 'ListNotFound', `There is no list at ${listUri}`);
    if (!membership.isModlist) {
      throw new AtBlockWriteError(
        400,
        'NotAModerationList',
        `${listUri} is not a moderation list (purpose ${membership.purpose ?? 'unknown'}); only moderation lists can be blocked`,
      );
    }

    // As for blocks: a derived record key an ATProto app has pointed at another list keeps that subscription.
    const canonicalRefId = existing && !existing.deletedAt
      ? listBlockCanonicalRefId(owner.atprotoDid, listUri, randomUUID())
      : derivedRefId;
    const rkey = blockRkey(canonicalRefId);
    const result = await this.deps.writeGateway.createRecord(
      {
        repo: owner.atprotoDid,
        collection: AT_LISTBLOCK_COLLECTION,
        rkey,
        validate: true,
        record: {
          $type: AT_LISTBLOCK_COLLECTION,
          subject: listUri,
          createdAt: this.now().toISOString(),
          _bridgeCanonicalRefId: canonicalRefId,
        },
      },
      this.sessionFor(owner),
    );
    return { created: true, listUri, uri: result.uri, rkey, name: membership.name };
  }

  /** Leave a block list: every listblock record of the owner naming it is deleted. */
  async unsubscribeList(canonicalAccountId: string, list: string): Promise<{ deleted: number; listUri: string }> {
    const owner = await this.requireLocalOwner(canonicalAccountId);
    const listUri = await this.resolveListUri(list);
    const records = (await this.deps.aliasStore.listBlocksByDid(owner.atprotoDid)).filter(
      (alias) =>
        alias.collection === AT_LISTBLOCK_COLLECTION &&
        alias.did === owner.atprotoDid &&
        alias.subjectUri === listUri &&
        !alias.deletedAt,
    );
    const auth = this.sessionFor(owner);
    for (const alias of records) {
      await this.deps.writeGateway.deleteRecord(
        {
          repo: owner.atprotoDid,
          collection: AT_LISTBLOCK_COLLECTION,
          rkey: alias.rkey,
          bridgeCanonicalRefId: alias.canonicalRefId,
        },
        auth,
      );
    }
    return { deleted: records.length, listUri };
  }

  async listSubscriptions(canonicalAccountId: string): Promise<AtListBlockListing> {
    const owner = await this.requireLocalOwner(canonicalAccountId);
    const aliases = (await this.deps.aliasStore.listBlocksByDid(owner.atprotoDid)).filter(
      (alias) =>
        alias.collection === AT_LISTBLOCK_COLLECTION &&
        alias.did === owner.atprotoDid &&
        parseListUri(alias.subjectUri) !== null,
    );
    const lists: AtListBlockListing['lists'] = [];
    const active = new Set<string>();
    const deletedAt = new Map<string, string>();
    for (const alias of aliases) {
      const listUri = parseListUri(alias.subjectUri)!.uri;
      if (!alias.deletedAt) {
        active.add(listUri);
        const cached = this.deps.lists?.cached(listUri) ?? null;
        lists.push({
          uri: alias.atUri,
          rkey: alias.rkey,
          listUri,
          createdAt: alias.createdAt,
          name: cached?.name ?? null,
          memberCount: cached ? cached.memberCounts.size : null,
          complete: cached ? cached.complete : null,
        });
      } else if ((deletedAt.get(listUri) ?? '') < alias.deletedAt) {
        deletedAt.set(listUri, alias.deletedAt);
      }
    }
    const removed = [...deletedAt.entries()]
      .filter(([listUri]) => !active.has(listUri))
      .map(([listUri, at]) => ({ listUri, deletedAt: at }));
    return { did: owner.atprotoDid, lists, removed };
  }

  /**
   * The at:// URI (DID authority) of a list given as an at:// URI (a handle
   * authority is resolved both ways) or a bsky.app list link
   * (https://bsky.app/profile/<handle or DID>/lists/<rkey>).
   */
  async resolveListUri(input: unknown): Promise<string> {
    const value = typeof input === 'string' ? input.trim() : '';
    if (!value) throw new AtBlockWriteError(400, 'InvalidList', 'list is required');
    let authority = '';
    let rkey = '';
    const atMatch = /^at:\/\/([^/?#\s]+)\/app\.bsky\.graph\.list\/([^/?#\s]+)$/u.exec(value);
    const webMatch = /^https:\/\/bsky\.app\/profile\/([^/?#\s]+)\/lists\/([^/?#\s]+)\/?$/u.exec(value);
    if (atMatch) [authority, rkey] = [atMatch[1] ?? '', atMatch[2] ?? ''];
    else if (webMatch) {
      try {
        [authority, rkey] = [decodeURIComponent(webMatch[1] ?? ''), webMatch[2] ?? ''];
      } catch {
        throw new AtBlockWriteError(400, 'InvalidList', 'Invalid list link');
      }
    }
    else {
      throw new AtBlockWriteError(
        400,
        'InvalidList',
        `Not a list: ${value.slice(0, 200)} (expected at://<did>/${AT_LIST_COLLECTION}/<rkey> or a bsky.app list link)`,
      );
    }
    if (!isValidRkey(rkey)) throw new AtBlockWriteError(400, 'InvalidList', `Invalid list record key: ${rkey}`);
    const ownerDid = await this.resolveSubjectDid(authority).catch((error: unknown) => {
      if (error instanceof AtBlockWriteError && error.code === 'InvalidSubject') {
        throw new AtBlockWriteError(400, 'InvalidList', `Invalid list owner: ${authority}`);
      }
      throw error;
    });
    return `at://${ownerDid}/${AT_LIST_COLLECTION}/${rkey}`;
  }

  /**
   * The DID, verified handle and alsoKnownAs of an account, for checking a
   * claimed link between an ATProto account and an ActivityPub actor.
   */
  async describeSubject(subject: string): Promise<{ did: string; handle: string | null; alsoKnownAs: string[] }> {
    const did = await this.resolveSubjectDid(subject);
    const resolver = this.requireResolver();
    const resolved = await resolver.resolveDocument(did).catch((error: unknown) => {
      throw new AtBlockWriteError(
        502,
        'IdentityUnavailable',
        `Could not resolve the DID document of ${did}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    const alsoKnownAs = Array.isArray(resolved.didDocument['alsoKnownAs'])
      ? (resolved.didDocument['alsoKnownAs'] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
      : [];
    const handle = resolved.handle && resolved.handle !== 'handle.invalid' ? resolved.handle : null;
    return { did, handle, alsoKnownAs };
  }

  /** A DID as given, or the DID of a handle that resolves both ways. */
  async resolveSubjectDid(subject: unknown): Promise<string> {
    const value = normalizeSubjectInput(subject);
    if (!value) throw new AtBlockWriteError(400, 'InvalidSubject', 'subject is required');
    if (value.startsWith('did:')) {
      if (!isValidDid(value)) throw new AtBlockWriteError(400, 'InvalidSubject', `Invalid DID: ${value}`);
      return value;
    }

    const handle = value.toLowerCase();
    if (!isValidHandle(handle) || handle === 'handle.invalid') {
      throw new AtBlockWriteError(400, 'InvalidSubject', `Invalid handle: ${value}`);
    }
    const local = await this.deps.identityRepo.getByAtprotoHandle(handle);
    if (local?.atprotoDid) return local.atprotoDid;

    const resolver = this.requireResolver();
    const did = await resolver.resolveHandleToDid(handle);
    if (!did || !isValidDid(did)) {
      throw new AtBlockWriteError(404, 'SubjectNotFound', `Handle ${handle} does not resolve to a DID`);
    }
    const document = await resolver.resolveDocument(did).catch(() => null);
    if (!document || document.handle?.toLowerCase() !== handle) {
      throw new AtBlockWriteError(
        404,
        'SubjectNotFound',
        `Handle ${handle} claims ${did}, but that DID document does not name the handle back`,
      );
    }
    return did;
  }

  /** The owner's live app.bsky.graph.block records naming the subject (any record key, any writer). */
  /** Whether the repository holds the alias's record; without a repository to ask, an alias counts as written. */
  private async inRepo(ownerDid: string, alias: AtAliasRecord): Promise<boolean> {
    if (!this.deps.repo) return true;
    return this.deps.repo.recordExists(ownerDid, alias.collection, alias.rkey);
  }

  private async directBlockRecords(ownerDid: string, subjectDid: string): Promise<AtAliasRecord[]> {
    return (await this.deps.aliasStore.listBlocksByDid(ownerDid)).filter(
      (alias) =>
        alias.collection === AT_BLOCK_COLLECTION &&
        alias.did === ownerDid &&
        alias.subjectDid === subjectDid &&
        !alias.deletedAt,
    );
  }

  private requireLists(): NonNullable<AtBlockWriteServiceDeps['lists']> {
    if (!this.deps.lists) {
      throw new AtBlockWriteError(503, 'ListsUnavailable', 'Block lists are not configured');
    }
    return this.deps.lists;
  }

  private requireResolver(): AtBlockIdentityResolver {
    if (!this.deps.identityResolver) {
      throw new AtBlockWriteError(503, 'IdentityUnavailable', 'No ATProto identity resolver is configured');
    }
    return this.deps.identityResolver;
  }

  private async requireLocalOwner(canonicalAccountId: string): Promise<IdentityBinding & { atprotoDid: string }> {
    const id = typeof canonicalAccountId === 'string' ? canonicalAccountId.trim() : '';
    if (!id) throw new AtBlockWriteError(400, 'InvalidRequest', 'canonicalAccountId is required');
    const binding = await this.deps.identityRepo.getByCanonicalAccountId(id);
    if (!binding?.atprotoDid) {
      throw new AtBlockWriteError(404, 'AccountNotFound', 'No ATProto account is bound to this account');
    }
    if (!isLocallyHostedBinding(binding)) {
      throw new AtBlockWriteError(
        409,
        'ExternalAccount',
        'Linked accounts are no longer supported; migrate the account into this server',
      );
    }
    if (binding.status !== 'active') {
      throw new AtBlockWriteError(403, 'AccountInactive', `Account is ${binding.status}`);
    }
    return binding as IdentityBinding & { atprotoDid: string };
  }

  private sessionFor(binding: IdentityBinding & { atprotoDid: string }): AtSessionContext {
    return {
      canonicalAccountId: binding.canonicalAccountId,
      did: binding.atprotoDid,
      handle: binding.atprotoHandle ?? binding.atprotoDid,
      scope: 'full',
    };
  }
}
