/**
 * V6.5 Phase 7: Default AT Write Policy Gate
 *
 * Enforces write policy rules AFTER normalization and BEFORE canonical write
 * submission.  Every inbound XRPC mutation must pass this gate.
 *
 * Rules (in evaluation order):
 *   1. The canonical account must be active (not suspended/deactivated).
 *   2. The caller must own the target AT repo (DID or handle must match
 *      their IdentityBinding).  This is a defence-in-depth check on top of
 *      the repo-ownership assertion already in the route handlers.
 *   3. The collection must be in the supported Phase 7 allowlist.
 *   4. putRecord / profile_upsert: always allowed for app.bsky.actor.profile;
 *      post_create is used for both createRecord and putRecord on posts/articles —
 *      reject putRecord on posts/articles if canonical post editing is not enabled.
 *   5. Deletes: alias must exist and be owned by this canonical account.
 *      Deleting a record that was never projected here returns WriteNotAllowed,
 *      except a like or repost record that the caller's own repository holds
 *      (config.recordExists).
 *
 *   6. Blocks (app.bsky.graph.block): the subject must be a DID other than the
 *      caller's own. Replies, quote posts, mentions, likes, reposts,
 *      reactions and new follows aimed at an account that the caller blocks,
 *      or that blocks the caller, are refused with BlockedActor /
 *      BlockedByActor (ATProto blocks are mutual). Existing follow records
 *      are never changed by a block. When the block
 *      check cannot run, the write goes through and a warning is logged.
 *      AT_BLOCK_ENFORCEMENT=false turns the refusal off.
 *
 *   7. Block lists (app.bsky.graph.listblock): the subject must be the at://
 *      URI of an app.bsky.graph.list with a DID authority. Every member of
 *      that list is then blocked by the caller (see AtBlockRelationService).
 *
 * This gate is intentionally deny-by-default: any mutation that does not
 * match an explicit ACCEPT path is rejected with WriteNotAllowed.
 */

import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type { AtAliasStore } from '../repo/AtAliasStore.js';
import type {
  CanonicalMutationEnvelope,
  AtWritePolicyGate,
  AtWritePolicyDecision,
  SUPPORTED_COLLECTIONS,
} from './AtWriteTypes.js';
import { SUPPORTED_COLLECTIONS as ALLOWED } from './AtWriteTypes.js';
import type { AtSessionContext } from '../auth/AtSessionTypes.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { isListUri } from '../blocks/AtBlockListUris.js';
import type { AtBlockLogger, AtBlockRelationship } from '../blocks/AtBlockRelationService.js';
import { isAtBlockEnforcementEnabled } from '../blocks/AtBlockRelationService.js';
import { blockRefusalMessage, extractInteractionTargets } from '../blocks/AtBlockInteractionTargets.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface DefaultAtWritePolicyGateConfig {
  /**
   * Whether to allow putRecord on app.bsky.feed.post and site.standard.document (post editing).
   * On by default: Tier 1 applies a put as a post update (onPostUpdated), and a post may be edited
   * with no time limit. AT_POST_EDITING=false turns it off as an escape hatch.
   */
  allowPostEditing?: boolean;
  /** Block relationships (see AtBlockRelationService); without it no write is refused for a block. */
  blockRelations?: { relationship(firstDid: string, secondDid: string): Promise<AtBlockRelationship> };
  /** Read on every write; defaults to AT_BLOCK_ENFORCEMENT !== 'false'. */
  blockEnforcementEnabled?: () => boolean;
  logger?: AtBlockLogger;
  /**
   * Whether the caller's own repository holds a record (AtRepoCommitService
   * #recordExists). Lets a like or repost record with no alias here (one
   * written before remote targets were projected, or imported) be deleted.
   * Without it such a delete is refused, as before.
   */
  recordExists?: (did: string, collection: string, rkey: string) => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class DefaultAtWritePolicyGate implements AtWritePolicyGate {
  private readonly allowPostEditing: boolean;
  private readonly blockRelations?: DefaultAtWritePolicyGateConfig['blockRelations'];
  private readonly blockEnforcementEnabled: () => boolean;
  private readonly logger?: AtBlockLogger;
  private readonly recordExists?: DefaultAtWritePolicyGateConfig['recordExists'];

  constructor(
    private readonly identityRepo: IdentityBindingRepository,
    private readonly aliasStore: AtAliasStore,
    config: DefaultAtWritePolicyGateConfig = {}
  ) {
    this.allowPostEditing = config.allowPostEditing ?? isAtPostEditingEnabled();
    this.blockRelations = config.blockRelations;
    this.blockEnforcementEnabled = config.blockEnforcementEnabled ?? (() => isAtBlockEnforcementEnabled());
    this.logger = config.logger;
    this.recordExists = config.recordExists;
  }

  async evaluate(
    mutation: CanonicalMutationEnvelope,
    auth: AtSessionContext
  ): Promise<AtWritePolicyDecision> {
    // ------------------------------------------------------------------
    // Rule 1: account must be active
    // ------------------------------------------------------------------
    const binding = await this.identityRepo.getByCanonicalAccountId(
      auth.canonicalAccountId
    );
    if (!binding) {
      return reject('Forbidden', 'Account not found');
    }
    if (binding.status !== 'active') {
      return reject(
        'Forbidden',
        `Account is ${binding.status} and cannot write`
      );
    }

    // ------------------------------------------------------------------
    // Rule 2: caller must own the target repo
    // ------------------------------------------------------------------
    const atRepo = (mutation.payload["_atRepo"] as string | undefined)?.trim().toLowerCase();
    if (atRepo) {
      const ownsDid    = binding.atprotoDid?.toLowerCase()    === atRepo;
      const ownsHandle = binding.atprotoHandle?.toLowerCase() === atRepo;
      if (!ownsDid && !ownsHandle) {
        return reject(
          'Forbidden',
          `Cannot write to repo ${mutation.payload["_atRepo"]}: not the authenticated account`
        );
      }
    }

    // ------------------------------------------------------------------
    // Rule 3: collection must be in the allowlist
    // ------------------------------------------------------------------
    const collection = mutation.payload["_collection"] as string | undefined;
    if (collection && !ALLOWED.has(collection)) {
      return reject('UnsupportedCollection', `Collection not supported: ${collection}`);
    }

    // ------------------------------------------------------------------
    // Rule 4: putRecord / profile_upsert semantics check
    // ------------------------------------------------------------------
    if (mutation.mutationType === 'profile_upsert') {
      // Profiles are always upsert — always allowed
      return ACCEPT;
    }

    if (
      mutation.mutationType === 'post_create' &&
      (collection === 'app.bsky.feed.post' || collection === 'site.standard.document')
    ) {
      const operation = _normalizedOperation(mutation.payload);
      if (operation === 'update' && !this.allowPostEditing) {
        return reject(
          'WriteNotAllowed',
          'Post editing is not supported on the canonical write path.'
        );
      }
      return (await this.checkBlockedInteraction(mutation, binding.atprotoDid)) ?? ACCEPT;
    }

    // ------------------------------------------------------------------
    // Rule 7: block lists — the at:// URI of an app.bsky.graph.list
    // ------------------------------------------------------------------
    if (mutation.mutationType === 'listblock_create') {
      const subject = typeof mutation.payload['subject'] === 'string' ? mutation.payload['subject'].trim() : '';
      if (!isListUri(subject)) {
        return reject(
          'InvalidRequest',
          'app.bsky.graph.listblock subject must be the at:// URI of an app.bsky.graph.list (DID authority)'
        );
      }
      return ACCEPT;
    }

    // ------------------------------------------------------------------
    // Rule 6: blocks — a DID subject that is not the caller
    // ------------------------------------------------------------------
    if (mutation.mutationType === 'block_create') {
      const subject = typeof mutation.payload['subject'] === 'string' ? mutation.payload['subject'].trim() : '';
      if (!isValidDid(subject)) {
        return reject('InvalidRequest', 'app.bsky.graph.block subject must be a DID');
      }
      if (binding.atprotoDid && subject === binding.atprotoDid) {
        return reject('InvalidRequest', 'An account cannot block itself');
      }
      return ACCEPT;
    }

    // ------------------------------------------------------------------
    // Rule 5: delete mutations — alias must exist and belong to this account
    // ------------------------------------------------------------------
    if (_isDeleteMutation(mutation.mutationType)) {
      if (!binding.atprotoDid) {
        return reject('Forbidden', 'Account has no ATProto DID — cannot delete');
      }
      const rkey = mutation.payload["_rkey"] as string | undefined;
      const targetRepo = mutation.payload["_atRepo"] as string | undefined;

      if (!rkey || !collection || !targetRepo) {
        return reject('WriteNotAllowed', 'Delete requires _atRepo, _collection, _rkey in payload');
      }

      // Resolve DID from repo (may be handle)
      const repoDid = binding.atprotoDid;

      const aliases = await this.aliasStore.listByDid(repoDid);
      const alias = aliases.find(
        (a) => a.collection === collection && a.rkey === rkey && !a.deletedAt
      );

      if (!alias) {
        if (await this.ownLikeOrRepostExists(mutation.mutationType, repoDid, collection, rkey)) {
          return ACCEPT;
        }
        return reject(
          'WriteNotAllowed',
          `Record at://${repoDid}/${collection}/${rkey} was not projected here or already deleted`
        );
      }

      // Confirm ownership (DID on alias must match authenticated account DID)
      if (alias.did !== binding.atprotoDid) {
        return reject('Forbidden', 'Alias belongs to a different account');
      }

      return ACCEPT;
    }

    // ------------------------------------------------------------------
    // All other create/social mutations — refused across a block, else passed
    // ------------------------------------------------------------------
    return (await this.checkBlockedInteraction(mutation, binding.atprotoDid)) ?? ACCEPT;
  }

  /**
   * A like/repost delete with no alias is allowed when the record is in the
   * caller's own repository (repoDid is the caller's DID, checked above).
   * A failed check refuses the delete, as the missing alias always did.
   */
  private async ownLikeOrRepostExists(
    mutationType: CanonicalMutationEnvelope['mutationType'],
    repoDid: string,
    collection: string,
    rkey: string,
  ): Promise<boolean> {
    if (!this.recordExists) return false;
    const expected = mutationType === 'like_delete'
      ? 'app.bsky.feed.like'
      : mutationType === 'repost_delete'
        ? 'app.bsky.feed.repost'
        : null;
    if (!expected || collection !== expected) return false;
    try {
      return await this.recordExists(repoDid, collection, rkey);
    } catch (error) {
      this.logger?.warn('[at-writes] record existence check failed, refusing the delete', {
        repoDid,
        collection,
        rkey,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Refuse an interaction with an account in a block relationship with the
   * caller (either direction). Fails open: an unavailable check lets the write
   * through and logs a warning.
   */
  private async checkBlockedInteraction(
    mutation: CanonicalMutationEnvelope,
    actorDid: string | null | undefined,
  ): Promise<AtWritePolicyDecision | null> {
    if (!this.blockRelations || !actorDid || !this.blockEnforcementEnabled()) return null;
    if (_normalizedOperation(mutation.payload) === 'delete') return null;
    const targets = extractInteractionTargets(mutation).filter((target) => target.did !== actorDid);
    for (const target of targets) {
      let relationship: AtBlockRelationship;
      try {
        relationship = await this.blockRelations.relationship(actorDid, target.did);
      } catch (error) {
        this.logger?.warn('[at-blocks] block check failed, allowing the write', {
          actorDid,
          targetDid: target.did,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (relationship.blocking) {
        return reject('BlockedActor', blockRefusalMessage(target, 'blocking'));
      }
      if (relationship.blockedBy) {
        return reject('BlockedByActor', blockRefusalMessage(target, 'blockedBy'));
      }
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ACCEPT: AtWritePolicyDecision = { decision: 'ACCEPT' };

function reject(
  reasonCode: AtWritePolicyDecision['reasonCode'],
  message: string
): AtWritePolicyDecision {
  return { decision: 'REJECT', reasonCode, message };
}

function _isDeleteMutation(t: CanonicalMutationEnvelope['mutationType']): boolean {
  return (
    t === 'post_delete'   ||
    t === 'follow_delete' ||
    t === 'block_delete'  ||
    t === 'listblock_delete' ||
    t === 'like_delete'   ||
    t === 'emoji_reaction_delete' ||
    t === 'repost_delete'
  );
}

function _normalizedOperation(payload: Record<string, unknown>): 'create' | 'update' | 'delete' | 'unknown' {
  const operation = payload["_operation"];
  if (operation === 'create' || operation === 'update' || operation === 'delete') {
    return operation;
  }

  if (typeof payload["_rkey"] === 'string') {
    return 'update';
  }

  return 'unknown';
}

/** Post editing on the canonical write path: on unless AT_POST_EDITING is set to false. */
export function isAtPostEditingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env['AT_POST_EDITING'] ?? '').trim().toLowerCase() !== 'false';
}
