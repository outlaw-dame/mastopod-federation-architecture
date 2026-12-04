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
 * Idempotent: a subject already blocked by a record is not blocked again, and
 * the record key is derived from (owner, subject).
 */

import { createHash } from 'node:crypto';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import type { AtAliasRecord } from '../repo/AtAliasStore.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import type { AtWriteGateway } from '../writes/AtWriteTypes.js';
import { isValidDid, isValidHandle } from '../identity/HandleResolutionReader.js';
import { AT_BLOCK_COLLECTION, isLocallyHostedBinding, type AtBlockRelationship } from './AtBlockRelationService.js';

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
    listByDid(did: string): Promise<AtAliasRecord[]>;
  };
  relations: { relationship(firstDid: string, secondDid: string): Promise<AtBlockRelationship> };
  identityResolver?: AtBlockIdentityResolver;
  now?: () => Date;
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

/** Same derivation as the protocol bridge's social records: stable per (owner, subject). */
export function blockCanonicalRefId(ownerDid: string, subjectDid: string): string {
  return createHash('sha256').update(`block:${ownerDid}:${subjectDid}`).digest('hex');
}

export function blockRkey(canonicalRefId: string): string {
  return canonicalRefId.slice(0, 13);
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

    const canonicalRefId = blockCanonicalRefId(owner.atprotoDid, subjectDid);
    const existing = await this.deps.aliasStore.getByCanonicalRefId(canonicalRefId);
    if (existing && !existing.deletedAt) {
      return { created: false, subjectDid, uri: existing.atUri, rkey: existing.rkey };
    }
    // A record written by an ATProto app (another record key) already blocks this account.
    if ((await this.deps.relations.relationship(owner.atprotoDid, subjectDid)).blocking) {
      return { created: false, subjectDid, uri: null, rkey: null };
    }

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
    const records = (await this.deps.aliasStore.listByDid(owner.atprotoDid)).filter(
      (alias) =>
        alias.collection === AT_BLOCK_COLLECTION &&
        alias.did === owner.atprotoDid &&
        alias.subjectDid === subjectDid &&
        !alias.deletedAt,
    );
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
    const aliases = (await this.deps.aliasStore.listByDid(owner.atprotoDid)).filter(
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
        'This ATProto account is hosted on another PDS; its blocks are written there',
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
