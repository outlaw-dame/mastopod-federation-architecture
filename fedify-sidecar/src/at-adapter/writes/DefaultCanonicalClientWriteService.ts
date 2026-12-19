/**
 * V6.5 Phase 7: Default Canonical Client Write Service
 *
 * Translates CanonicalMutationEnvelope into the correct AtProjectionWorker
 * canonical event call, then publishes the resulting AT URI + CID to
 * AtWriteResultStore for the waiting XRPC route to pick up.
 *
 * Phase 7 design (single-process, synchronous):
 *   applyClientMutation → build canonical event → call projection worker →
 *   read alias back from store → publishResult → return
 *
 * This is intentionally synchronous within the process.  The
 * AtProjectionWorker commits through the account's repository shard
 * (applyWrites), so by the time each onXxx() method returns the alias store
 * holds the committed record's URI and CID and the commit's CID and revision.
 *
 * For multi-replica deployments: replace the direct projectionWorker calls
 * with canonical event publication to RedPanda, and wire the projection
 * consumer to call resultStore.publishResult() after persisting each commit.
 * The AtWriteResultStore would then need to be backed by Redis pub/sub.
 *
 * Supported mutation types (Phase 7 allowlist):
 *   post_create, profile_upsert
 *   follow_create, like_create, repost_create
 *   post_delete, follow_delete, like_delete, repost_delete
 */

import { randomUUID } from 'node:crypto';
import type {
  CanonicalMutationEnvelope,
  CanonicalClientWriteService,
  CanonicalClientWriteResult,
} from './AtWriteTypes.js';
import type { AtWriteResultStore } from './AtWriteResultStore.js';
import type { AtAliasStore } from '../repo/AtAliasStore.js';
import type {
  AtRecordLocator,
  AtRepoBridgeMetadata,
  AtRepoCollection,
} from '../events/AtRepoEvents.js';
import type { AtProjectionWorker } from '../projection/AtProjectionWorker.js';
import type { AtBlockRecordObserver } from '../blocks/AtBlockRelationService.js';
import type { AtLocalFollowObserver } from '../ingress/AtIngressRelevancePolicy.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { toValidStrongRef } from '../repo/AtTargetAliasResolver.js';
import { isListUri } from '../blocks/AtBlockListUris.js';
import type { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import type {
  BridgeProfileMediaDraft,
  BridgeProfileMediaStore,
} from '../../protocol-bridge/profile/BridgeProfileMedia.js';
import type {
  BridgePostMediaDescriptor,
  BridgePostMediaStore,
} from '../../protocol-bridge/post/BridgePostMedia.js';
import {
  buildPostMediaDraftsFromRecord,
} from '../../protocol-bridge/post/BridgePostMedia.js';
import type {
  CoreBlockCreatedV1,
  CoreBlockDeletedV1,
  CoreListBlockCreatedV1,
  CoreListBlockDeletedV1,
  CoreEmojiReactionCreatedV1,
  CoreEmojiReactionDeletedV1,
  CoreFollowCreatedV1,
  CoreFollowDeletedV1,
  CoreLikeCreatedV1,
  CoreLikeDeletedV1,
  CoreRepostCreatedV1,
  CoreRepostDeletedV1,
} from '../events/AtSocialRepoEvents.js';
import {
  ACTIVITYPODS_EMOJI_REACTION_COLLECTION,
  type ActivityPodsEmojiDefinition,
  parseActivityPodsEmojiReactionRecord,
} from '../lexicon/ActivityPodsEmojiLexicon.js';
import type {
  CorePostCreatedV1,
  CorePostUpdatedV1,
  CorePostDeletedV1,
  CoreProfileUpsertedV1,
} from '../projection/AtProjectionWorker.js';

// ---------------------------------------------------------------------------
// Dependencies injection
// ---------------------------------------------------------------------------

export interface DefaultCanonicalClientWriteServiceDeps {
  projectionWorker: AtProjectionWorker;
  aliasStore:       AtAliasStore;
  resultStore:      AtWriteResultStore;
  identityRepo:     IdentityBindingRepository;
  profileMediaStore?: BridgeProfileMediaStore;
  postMediaStore?: BridgePostMediaStore;
  /** Told about every block record written to or deleted from a local repo. */
  blockObserver?: AtBlockRecordObserver;
  /** Keeps the external relay intake's followed-repo allowlist current. */
  followObserver?: AtLocalFollowObserver;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class DefaultCanonicalClientWriteService implements CanonicalClientWriteService {
  private readonly worker: AtProjectionWorker;
  private readonly aliasStore: AtAliasStore;
  private readonly resultStore: AtWriteResultStore;
  private readonly identityRepo: IdentityBindingRepository;
  private readonly profileMediaStore?: BridgeProfileMediaStore;
  private readonly postMediaStore?: BridgePostMediaStore;
  private readonly blockObserver?: AtBlockRecordObserver;
  private readonly followObserver?: AtLocalFollowObserver;

  constructor(deps: DefaultCanonicalClientWriteServiceDeps) {
    this.worker      = deps.projectionWorker;
    this.aliasStore  = deps.aliasStore;
    this.resultStore = deps.resultStore;
    this.identityRepo = deps.identityRepo;
    this.profileMediaStore = deps.profileMediaStore;
    this.postMediaStore = deps.postMediaStore;
    this.blockObserver = deps.blockObserver;
    this.followObserver = deps.followObserver;
  }

  async applyClientMutation(
    mutation: CanonicalMutationEnvelope
  ): Promise<CanonicalClientWriteResult> {
    const now = new Date().toISOString();
    let canonicalRefId: string | undefined;

    switch (mutation.mutationType) {
      case 'post_create':
        canonicalRefId = await this._applyPostWrite(mutation, now);
        break;
      case 'profile_upsert':
        canonicalRefId = await this._applyProfileUpsert(mutation, now);
        break;
      case 'follow_create':
        canonicalRefId = await this._applyFollowCreate(mutation, now);
        break;
      case 'block_create':
        canonicalRefId = await this._applyBlockCreate(mutation, now);
        break;
      case 'listblock_create':
        canonicalRefId = await this._applyListBlockCreate(mutation, now);
        break;
      case 'like_create':
        canonicalRefId = await this._applyLikeCreate(mutation, now);
        break;
      case 'emoji_reaction_create':
        canonicalRefId = await this._applyEmojiReactionCreate(mutation, now);
        break;
      case 'repost_create':
        canonicalRefId = await this._applyRepostCreate(mutation, now);
        break;
      case 'post_delete':
        await this._applyPostDelete(mutation, now);
        break;
      case 'follow_delete':
        await this._applySocialDelete(mutation, now, 'follow');
        break;
      case 'block_delete':
        await this._applyBlockDelete(mutation, now);
        break;
      case 'listblock_delete':
        await this._applyListBlockDelete(mutation, now);
        break;
      case 'like_delete':
        await this._applySocialDelete(mutation, now, 'like');
        break;
      case 'emoji_reaction_delete':
        await this._applySocialDelete(mutation, now, 'emojiReaction');
        break;
      case 'repost_delete':
        await this._applySocialDelete(mutation, now, 'repost');
        break;
      default: {
        const _exhaustive: never = mutation.mutationType;
        throw new Error(`Unsupported mutationType: ${_exhaustive}`);
      }
    }

    // Publish projection result (URI+CID) if we have a canonicalRefId.
    // For deletes, there is no URI to publish — the gateway returns {} directly.
    if (canonicalRefId) {
      const alias = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
      if (alias) {
        await this.resultStore.publishResult(mutation.clientMutationId, {
          uri:  alias.atUri,
          cid:  alias.cid  ?? '',
          // The commit that wrote the record (its CID and revision, from the repository shard).
          commit: alias.lastRev && alias.lastCommitCid ? { cid: alias.lastCommitCid, rev: alias.lastRev } : undefined,
        });
      }
    }

    return {
      clientMutationId: mutation.clientMutationId,
      accepted: true,
      ...(canonicalRefId ? { canonicalId: canonicalRefId } : {}),
    };
  }

  // --------------------------------------------------------------------------
  // Create / upsert mutations
  // --------------------------------------------------------------------------

  private async _applyPostWrite(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    const p = mutation.payload;
    const operation = getNormalizedWriteOperation(p);
    const collection = _str(p['_collection']);
    const isArticle = collection === 'site.standard.document';
    const bridge = asBridgeMetadata(p['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(p);
    const nativeRecord = extractNativePostRecord(p, collection);
    const canonicalRefId = operation === 'update'
      ? await this._resolveCanonicalRefIdForPostUpdate(mutation)
      : _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const ownerDid = await this._resolveManagedDid(mutation);
    const postMediaDescriptors = ownerDid && nativeRecord && this.postMediaStore
      ? buildPostMediaDescriptors(canonicalRefId, ownerDid, nativeRecord, now)
      : [];

    if (ownerDid && nativeRecord && this.postMediaStore) {
      await this._syncStoredPostMediaDescriptors(
        canonicalRefId,
        ownerDid,
        postMediaDescriptors,
      );
    }

    const canonicalPost = {
      id: canonicalRefId,
      authorId: mutation.canonicalAccountId,
      kind: isArticle ? 'article' as const : 'note' as const,
      title: _str(p['title']),
      summaryPlaintext: _str(p['summary']),
      bodyPlaintext: _str(p['text']) ?? '',
      canonicalUrl: _str(p['url']),
      visibility: 'public' as const,
      publishedAt: _str(p['publishedAt']) ?? _str(p['createdAt']) ?? now,
      ...(postMediaDescriptors.length > 0
        ? {
            attachments: postMediaDescriptors.map((descriptor) => ({
              kind: descriptor.kind,
              mediaId: descriptor.mediaId,
              altText: descriptor.alt ?? undefined,
              width: descriptor.width ?? undefined,
              height: descriptor.height ?? undefined,
            })),
          }
        : {}),
    };

    if (operation === 'update') {
      const event: CorePostUpdatedV1 = {
        canonicalPost,
        author: { id: mutation.canonicalAccountId },
        ...(atRecord ? { atRecord } : {}),
        ...(nativeRecord ? { nativeRecord } : {}),
        ...(isArticle && !bridge ? { generateTeaserCompanion: true } : {}),
        ...(bridge ? { bridge } : {}),
        emittedAt: now,
      };
      await this.worker.onPostUpdated(event);
      return canonicalRefId;
    }

    const event: CorePostCreatedV1 = {
      canonicalPost,
      author: { id: mutation.canonicalAccountId },
      ...(atRecord ? { atRecord } : {}),
      ...(nativeRecord ? { nativeRecord } : {}),
      ...(isArticle && !bridge ? { generateTeaserCompanion: true } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt: now,
    };

    await this.worker.onPostCreated(event);
    return canonicalRefId;
  }

  private async _applyProfileUpsert(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    // Profile canonical ref ID = canonicalAccountId (singleton per account)
    const canonicalRefId = mutation.canonicalAccountId;
    const p = mutation.payload;
    const bridge = asBridgeMetadata(p['_bridgeMetadata']);
    const nativeRecord = extractNativeRecord(p, 'app.bsky.actor.profile');
    const ownerDid = await this._resolveManagedDid(mutation);
    const profileMedia = parseBridgeProfileMediaPayload(p['_bridgeProfileMedia']);
    const patchFields = Array.isArray(p['_bridgeProfilePatch'])
      ? (p['_bridgeProfilePatch'] as unknown[]).filter((field): field is string => typeof field === 'string')
      : undefined;

    if (ownerDid && this.profileMediaStore) {
      if (profileMedia.avatar) {
        await this.profileMediaStore.put({
          ...profileMedia.avatar,
          ownerDid,
          createdAt: now,
        });
      }
      if (profileMedia.banner) {
        await this.profileMediaStore.put({
          ...profileMedia.banner,
          ownerDid,
          createdAt: now,
        });
      }
    }

    const event: CoreProfileUpsertedV1 = {
      profile: {
        id:                  canonicalRefId,
        displayName:         _str(p['displayName']),
        summaryPlaintext:    _str(p['description']),
        avatarBlobRef:       asBlobRef(p['avatar']),
        bannerBlobRef:       asBlobRef(p['banner']),
        avatarMediaId:       profileMedia.avatar?.mediaId,
        bannerMediaId:       profileMedia.banner?.mediaId,
      },
      identity: { id: mutation.canonicalAccountId },
      ...(nativeRecord ? { nativeRecord } : {}),
      ...(bridge ? { bridge } : {}),
      ...(bridge && patchFields ? { patchFields } : {}),
      ...(bridge && patchFields && _str(p['_bridgeProfileUnpinIfUri'])
        ? { unpinIfUri: _str(p['_bridgeProfileUnpinIfUri']) }
        : {}),
      emittedAt: now,
    };

    await this.worker.onProfileUpserted(event);
    return canonicalRefId;
  }

  private async _applyFollowCreate(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    const canonicalRefId = _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const subjectDid = _str(mutation.payload['subject']);
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    if (!subjectDid) {
      throw new Error('follow_create: subject (DID) is required in payload');
    }

    // Resolve followed identity — may be local or remote
    const followedBinding = await this.identityRepo.getByAtprotoDid(subjectDid);
    const followedIdentity = followedBinding
      ? { id: followedBinding.canonicalAccountId }
      : { id: subjectDid, atprotoDid: subjectDid } as any;

    const event: CoreFollowCreatedV1 = {
      follow: {
        id:         canonicalRefId,
        followerId: mutation.canonicalAccountId,
        followedId: followedBinding?.canonicalAccountId ?? subjectDid,
        createdAt:  now,
      },
      follower: { id: mutation.canonicalAccountId },
      followed: followedIdentity,
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt: now,
    };

    await this.worker.onFollowCreated(event);
    await this._observeFollow({ action: 'create', followRefId: canonicalRefId, subjectDid });
    return canonicalRefId;
  }

  private async _applyBlockCreate(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    // putRecord over an existing record key replaces that record: same canonical ID, same alias.
    const replaced = await this._resolveReplacedAlias(mutation);
    const canonicalRefId = replaced?.canonicalRefId ?? _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const subjectDid = _str(mutation.payload['subject']);
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    if (!subjectDid || !isValidDid(subjectDid)) {
      throw new Error('block_create: subject (DID) is required in payload');
    }
    const requestedCreatedAt = _str(mutation.payload['createdAt']);
    const createdAt = requestedCreatedAt && !Number.isNaN(Date.parse(requestedCreatedAt))
      ? requestedCreatedAt
      : now;

    const event: CoreBlockCreatedV1 = {
      block: {
        id: canonicalRefId,
        blockerId: mutation.canonicalAccountId,
        subjectDid,
        createdAt,
      },
      blocker: { id: mutation.canonicalAccountId },
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt: now,
    };

    await this.worker.onBlockCreated(event);

    const alias = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    if (alias && !alias.deletedAt) {
      // An update: the block of the record's previous subject ends (announced), the new one begins.
      await this._observeBlock({
        repoDid: alias.did,
        operation: replaced ? 'update' : 'create',
        collection: 'app.bsky.graph.block',
        rkey: alias.rkey,
        record: { $type: 'app.bsky.graph.block', subject: subjectDid, createdAt },
      });
    }
    return canonicalRefId;
  }

  private async _applyBlockDelete(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<void> {
    const canonicalRefId = await this._resolveDeleteCanonicalRefId(mutation);
    if (!canonicalRefId) return;
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    const before = await this.aliasStore.getByCanonicalRefId(canonicalRefId);

    const event: CoreBlockDeletedV1 = {
      canonicalBlockId: canonicalRefId,
      blockerCanonicalId: mutation.canonicalAccountId,
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      deletedAt: now,
      emittedAt: now,
    };
    await this.worker.onBlockDeleted(event);

    const after = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    const alias = after ?? before;
    if (alias?.deletedAt) {
      await this._observeBlock({
        repoDid: alias.did,
        operation: 'delete',
        collection: 'app.bsky.graph.block',
        rkey: alias.rkey,
        record: null,
      });
    }
  }

  private async _applyListBlockCreate(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    // putRecord over an existing record key replaces that record: same canonical ID, same alias.
    const replaced = await this._resolveReplacedAlias(mutation);
    const canonicalRefId = replaced?.canonicalRefId ?? _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const listUri = _str(mutation.payload['subject']);
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    if (!listUri || !isListUri(listUri)) {
      throw new Error('listblock_create: subject (at:// URI of an app.bsky.graph.list) is required in payload');
    }
    const requestedCreatedAt = _str(mutation.payload['createdAt']);
    const createdAt = requestedCreatedAt && !Number.isNaN(Date.parse(requestedCreatedAt))
      ? requestedCreatedAt
      : now;

    const event: CoreListBlockCreatedV1 = {
      listBlock: {
        id: canonicalRefId,
        subscriberId: mutation.canonicalAccountId,
        listUri,
        createdAt,
      },
      subscriber: { id: mutation.canonicalAccountId },
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt: now,
    };

    await this.worker.onListBlockCreated(event);

    const alias = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    if (alias && !alias.deletedAt) {
      // An update: the subscription to the record's previous list ends (announced), the new one begins.
      await this._observeBlock({
        repoDid: alias.did,
        operation: replaced ? 'update' : 'create',
        collection: 'app.bsky.graph.listblock',
        rkey: alias.rkey,
        record: { $type: 'app.bsky.graph.listblock', subject: listUri, createdAt },
      });
    }
    return canonicalRefId;
  }

  private async _applyListBlockDelete(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<void> {
    const canonicalRefId = await this._resolveDeleteCanonicalRefId(mutation);
    if (!canonicalRefId) return;
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    const before = await this.aliasStore.getByCanonicalRefId(canonicalRefId);

    const event: CoreListBlockDeletedV1 = {
      canonicalListBlockId: canonicalRefId,
      subscriberCanonicalId: mutation.canonicalAccountId,
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      deletedAt: now,
      emittedAt: now,
    };
    await this.worker.onListBlockDeleted(event);

    const after = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    const alias = after ?? before;
    if (alias?.deletedAt) {
      await this._observeBlock({
        repoDid: alias.did,
        operation: 'delete',
        collection: 'app.bsky.graph.listblock',
        rkey: alias.rkey,
        record: null,
      });
    }
  }

  /** The follow observer never fails the write. */
  private async _observeFollow(
    observation: Parameters<AtLocalFollowObserver['observeLocalFollow']>[0],
  ): Promise<void> {
    if (!this.followObserver) return;
    try {
      await this.followObserver.observeLocalFollow(observation);
    } catch {
      // The observer logs its own failures; the record is written either way.
    }
  }

  /** The observer records the block for enforcement; it never fails the write. */
  private async _observeBlock(
    observation: Omit<Parameters<AtBlockRecordObserver['observe']>[0], 'source'>,
  ): Promise<void> {
    if (!this.blockObserver) return;
    try {
      await this.blockObserver.observe({ ...observation, source: 'local-repo' });
    } catch {
      // The observer logs its own failures; the record is written either way.
    }
  }

  private async _applyLikeCreate(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    const canonicalRefId = _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const subject = mutation.payload['subject'] as { uri?: string; cid?: string } | undefined;
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    if (!subject?.uri) {
      throw new Error('like_create: subject.uri is required in payload');
    }

    const targetAlias = await this._resolveAliasByUri(subject.uri);
    const targetPost = targetAlias
      ? { id: targetAlias.canonicalRefId, authorId: '', bodyPlaintext: '', visibility: 'public' as const, publishedAt: now }
      : { id: subject.uri, authorId: '', bodyPlaintext: '', visibility: 'public' as const, publishedAt: now };

    const subjectRef = toValidStrongRef(subject);
    const event: CoreLikeCreatedV1 = {
      like: {
        id:      canonicalRefId,
        actorId: mutation.canonicalAccountId,
        postId:  targetAlias?.canonicalRefId ?? subject.uri,
        createdAt: now,
      },
      actor:      { id: mutation.canonicalAccountId },
      targetPost,
      ...(subjectRef ? { subjectRef } : {}),
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt:  now,
    };

    await this.worker.onLikeCreated(event);
    return canonicalRefId;
  }

  private async _applyEmojiReactionCreate(
    mutation: CanonicalMutationEnvelope,
    now: string,
  ): Promise<string> {
    const canonicalRefId = _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const nativeRecord = extractNativeRecord(mutation.payload, ACTIVITYPODS_EMOJI_REACTION_COLLECTION);
    const parsedRecord = nativeRecord ? parseActivityPodsEmojiReactionRecord(nativeRecord) : null;
    const subject = parsedRecord?.subject;
    const reactionContent = parsedRecord?.reaction;
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);

    if (!subject?.uri) {
      throw new Error('emoji_reaction_create: subject.uri is required in payload');
    }
    if (!reactionContent) {
      throw new Error('emoji_reaction_create: reaction is required in payload');
    }

    const targetAlias = await this._resolveAliasByUri(subject.uri);
    const targetPost = targetAlias
      ? { id: targetAlias.canonicalRefId, authorId: '', bodyPlaintext: '', visibility: 'public' as const, publishedAt: now }
      : { id: subject.uri, authorId: '', bodyPlaintext: '', visibility: 'public' as const, publishedAt: now };

    const event: CoreEmojiReactionCreatedV1 = {
      reaction: {
        id: canonicalRefId,
        actorId: mutation.canonicalAccountId,
        postId: targetAlias?.canonicalRefId ?? subject.uri,
        content: reactionContent,
        emoji: parsedRecord?.emoji ? toCanonicalCustomEmoji(parsedRecord.emoji) : null,
        createdAt: parsedRecord?.createdAt ?? now,
      },
      actor: { id: mutation.canonicalAccountId },
      targetPost,
      ...(nativeRecord ? { nativeRecord } : {}),
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt: now,
    };

    await this.worker.onEmojiReactionCreated(event);
    return canonicalRefId;
  }

  private async _applyRepostCreate(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<string> {
    const canonicalRefId = _str(mutation.payload['_bridgeCanonicalRefId']) ?? randomUUID();
    const subject = mutation.payload['subject'] as { uri?: string; cid?: string } | undefined;
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    if (!subject?.uri) {
      throw new Error('repost_create: subject.uri is required in payload');
    }

    const targetAlias = await this._resolveAliasByUri(subject.uri);
    const targetPost = targetAlias
      ? { id: targetAlias.canonicalRefId, authorId: '', bodyPlaintext: '', visibility: 'public' as const, publishedAt: now }
      : { id: subject.uri, authorId: '', bodyPlaintext: '', visibility: 'public' as const, publishedAt: now };

    const subjectRef = toValidStrongRef(subject);
    const event: CoreRepostCreatedV1 = {
      repost: {
        id:      canonicalRefId,
        actorId: mutation.canonicalAccountId,
        postId:  targetAlias?.canonicalRefId ?? subject.uri,
        createdAt: now,
      },
      actor:      { id: mutation.canonicalAccountId },
      targetPost,
      ...(subjectRef ? { subjectRef } : {}),
      ...(atRecord ? { atRecord } : {}),
      ...(bridge ? { bridge } : {}),
      emittedAt:  now,
    };

    await this.worker.onRepostCreated(event);
    return canonicalRefId;
  }

  // --------------------------------------------------------------------------
  // Delete mutations
  // --------------------------------------------------------------------------

  private async _applyPostDelete(
    mutation: CanonicalMutationEnvelope,
    now: string
  ): Promise<void> {
    const canonicalRefId = await this._resolveDeleteCanonicalRefId(mutation);
    if (!canonicalRefId) return;
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    const ownerDid = this.postMediaStore
      ? await this._resolveManagedDid(mutation)
      : null;

    const event: CorePostDeletedV1 = {
      canonicalPostId:   canonicalRefId,
      canonicalAuthorId: mutation.canonicalAccountId,
      ...(atRecord ? { atRecord } : {}),
      ...(_str(mutation.payload['_collection']) === 'site.standard.document' && !bridge
        ? { generateTeaserCompanion: true }
        : {}),
      ...(bridge ? { bridge } : {}),
      deletedAt:         now,
      emittedAt:         now,
    };
    await this.worker.onPostDeleted(event);
    if (ownerDid && this.postMediaStore) {
      await this._deleteStoredPostMediaDescriptors(canonicalRefId, ownerDid);
    }
  }

  private async _applySocialDelete(
    mutation: CanonicalMutationEnvelope,
    now: string,
    kind: 'follow' | 'like' | 'emojiReaction' | 'repost'
  ): Promise<void> {
    const canonicalRefId = await this._resolveDeleteCanonicalRefId(mutation);
    const bridge = asBridgeMetadata(mutation.payload['_bridgeMetadata']);
    const atRecord = extractAtRecordLocator(mutation.payload);
    if (!canonicalRefId) return;

    switch (kind) {
      case 'follow': {
        const followAlias = this.followObserver
          ? await this.aliasStore.getByCanonicalRefId(canonicalRefId).catch(() => null)
          : null;
        const event: CoreFollowDeletedV1 = {
          canonicalFollowId:    canonicalRefId,
          followerCanonicalId:  mutation.canonicalAccountId,
          followedCanonicalId:  '',
          ...(atRecord ? { atRecord } : {}),
          ...(bridge ? { bridge } : {}),
          deletedAt:            now,
          emittedAt:            now,
        };
        await this.worker.onFollowDeleted(event);
        await this._observeFollow({
          action: 'delete',
          followRefId: canonicalRefId,
          subjectDid: followAlias?.subjectDid ?? null,
        });
        break;
      }
      case 'like': {
        const event: CoreLikeDeletedV1 = {
          canonicalLikeId:   canonicalRefId,
          canonicalActorId:  mutation.canonicalAccountId,
          canonicalPostId:   '',  // not needed by projection worker for delete
          ...(atRecord ? { atRecord } : {}),
          ...(bridge ? { bridge } : {}),
          deletedAt:         now,
          emittedAt:         now,
        };
        await this.worker.onLikeDeleted(event);
        break;
      }
      case 'emojiReaction': {
        const event: CoreEmojiReactionDeletedV1 = {
          canonicalReactionId: canonicalRefId,
          canonicalActorId: mutation.canonicalAccountId,
          canonicalPostId: '',
          ...(atRecord ? { atRecord } : {}),
          ...(bridge ? { bridge } : {}),
          deletedAt: now,
          emittedAt: now,
        };
        await this.worker.onEmojiReactionDeleted(event);
        break;
      }
      case 'repost': {
        const event: CoreRepostDeletedV1 = {
          canonicalRepostId:  canonicalRefId,
          canonicalActorId:   mutation.canonicalAccountId,
          canonicalPostId:    '',
          ...(atRecord ? { atRecord } : {}),
          ...(bridge ? { bridge } : {}),
          deletedAt:          now,
          emittedAt:          now,
        };
        await this.worker.onRepostDeleted(event);
        break;
      }
    }
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  /**
   * Resolve alias from AT URI by parsing and scanning the alias store.
   * e.g. at://did:plc:xxx/app.bsky.feed.post/3jyxxxxxx
   */
  private async _resolveAliasByUri(atUri: string) {
    // at://<did>/<collection>/<rkey>
    const match = atUri.match(/^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/);
    if (!match) return null;
    const did = match[1]!;
    const collection = match[2]!;
    const rkey = match[3]!;
    const aliases = await this.aliasStore.listByDid(did);
    return aliases.find((a) => a.collection === collection && a.rkey === rkey && !a.deletedAt) ?? null;
  }

  /**
   * The live alias of the record a putRecord (_operation 'update') replaces, found by _atRepo + _collection +
   * _rkey; null for a create, or a put to a record key that holds no record yet.
   */
  private async _resolveReplacedAlias(mutation: CanonicalMutationEnvelope) {
    if (getNormalizedWriteOperation(mutation.payload) !== 'update') return null;
    return this._resolveAliasAtLocator(mutation);
  }

  /**
   * Resolve the live alias record at _atRepo + _collection + _rkey (deletes, and records replaced by putRecord).
   */
  private async _resolveAliasAtLocator(mutation: CanonicalMutationEnvelope) {
    const p = mutation.payload;
    const collection = _str(p['_collection']);
    const rkey       = _str(p['_rkey']);

    // Resolve DID from repo identifier via identity binding
    const atRepo = _str(p['_atRepo']);
    if (!collection || !rkey || !atRepo) return null;

    // Try to get DID from identity binding (handles both DID and handle inputs)
    let repoDid: string | null = null;
    if (atRepo.startsWith('did:')) {
      repoDid = atRepo;
    } else {
      const b = await this.identityRepo.getByAtprotoHandle(atRepo);
      repoDid = b?.atprotoDid ?? null;
    }
    if (!repoDid) return null;

    const aliases = await this.aliasStore.listByDid(repoDid);
    return aliases.find((a) => a.collection === collection && a.rkey === rkey && !a.deletedAt) ?? null;
  }

  private async _resolveDeleteCanonicalRefId(
    mutation: CanonicalMutationEnvelope,
  ): Promise<string | null> {
    const explicit = _str(mutation.payload['_bridgeCanonicalRefId']);
    if (explicit) {
      return explicit;
    }

    const alias = await this._resolveAliasAtLocator(mutation);
    if (alias) return alias.canonicalRefId;

    // A like or repost record in the caller's own repository with no alias
    // here (written before remote targets were projected, or imported): the
    // policy gate has confirmed the record exists in the caller's repo, so
    // delete it under its own at:// URI. The projection worker records a
    // placeholder alias from the locator and deletes the record.
    if (mutation.mutationType === 'like_delete' || mutation.mutationType === 'repost_delete') {
      const atRecord = extractAtRecordLocator(mutation.payload);
      const expected = mutation.mutationType === 'like_delete' ? 'app.bsky.feed.like' : 'app.bsky.feed.repost';
      if (!atRecord || atRecord.collection !== expected) return null;
      const binding = await this.identityRepo.getByCanonicalAccountId(mutation.canonicalAccountId);
      const did = binding?.atprotoDid;
      if (!did) return null;
      return `at://${did}/${atRecord.collection}/${atRecord.rkey}`;
    }
    return null;
  }

  private async _resolveCanonicalRefIdForPostUpdate(
    mutation: CanonicalMutationEnvelope,
  ): Promise<string> {
    const explicit = _str(mutation.payload['_bridgeCanonicalRefId']);
    if (explicit) {
      return explicit;
    }

    const collection = _str(mutation.payload['_collection']);
    const rkey = _str(mutation.payload['_rkey']);
    if (!collection || !rkey) {
      throw new Error('post_update: _collection and _rkey are required to resolve the canonical target');
    }

    const repoDid = await this._resolveManagedDid(mutation);
    if (!repoDid) {
      throw new Error('post_update: unable to resolve the local ATProto DID for the target account');
    }

    const aliases = await this.aliasStore.listByDid(repoDid);
    const alias = aliases.find(
      (candidate) =>
        candidate.collection === collection &&
        candidate.rkey === rkey &&
        !candidate.deletedAt,
    );

    if (!alias) {
      throw new Error(`post_update: no active alias exists for at://${repoDid}/${collection}/${rkey}`);
    }

    return alias.canonicalRefId;
  }

  private async _resolveManagedDid(mutation: CanonicalMutationEnvelope): Promise<string | null> {
    const repo = _str(mutation.payload['_atRepo']);
    if (repo?.startsWith('did:')) {
      return repo;
    }

    const binding = await this.identityRepo.getByCanonicalAccountId(mutation.canonicalAccountId);
    return binding?.atprotoDid ?? null;
  }

  private async _syncStoredPostMediaDescriptors(
    canonicalPostId: string,
    ownerDid: string,
    descriptors: BridgePostMediaDescriptor[],
  ): Promise<void> {
    if (!this.postMediaStore) {
      return;
    }

    const existingDescriptors = await this.postMediaStore.listByCanonicalPostId(canonicalPostId);
    const nextMediaIds = new Set(descriptors.map((descriptor) => descriptor.mediaId));

    for (const descriptor of descriptors) {
      await this.postMediaStore.put(descriptor);
    }

    for (const descriptor of existingDescriptors) {
      if (descriptor.ownerDid !== ownerDid || nextMediaIds.has(descriptor.mediaId)) {
        continue;
      }
      await this.postMediaStore.delete(descriptor.mediaId);
    }
  }

  private async _deleteStoredPostMediaDescriptors(
    canonicalPostId: string,
    ownerDid: string,
  ): Promise<void> {
    if (!this.postMediaStore) {
      return;
    }

    const existingDescriptors = await this.postMediaStore.listByCanonicalPostId(canonicalPostId);
    for (const descriptor of existingDescriptors) {
      if (descriptor.ownerDid !== ownerDid) {
        continue;
      }
      await this.postMediaStore.delete(descriptor.mediaId);
    }
  }
}

// ---------------------------------------------------------------------------
// Tiny helpers
// ---------------------------------------------------------------------------

function _str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function asBridgeMetadata(value: unknown): AtRepoBridgeMetadata | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const candidate = value as {
    canonicalIntentId?: unknown;
    sourceProtocol?: unknown;
    provenance?: {
      originProtocol?: unknown;
      originEventId?: unknown;
      originAccountId?: unknown;
      mirroredFromCanonicalIntentId?: unknown;
      projectionMode?: unknown;
    };
  };

  if (
    typeof candidate.canonicalIntentId !== 'string' ||
    (candidate.sourceProtocol !== 'activitypub' && candidate.sourceProtocol !== 'atproto') ||
    !candidate.provenance ||
    (candidate.provenance.originProtocol !== 'activitypub' && candidate.provenance.originProtocol !== 'atproto') ||
    typeof candidate.provenance.originEventId !== 'string' ||
    (candidate.provenance.projectionMode !== 'native' && candidate.provenance.projectionMode !== 'mirrored')
  ) {
    return undefined;
  }

  return {
    canonicalIntentId: candidate.canonicalIntentId,
    sourceProtocol: candidate.sourceProtocol,
    provenance: {
      originProtocol: candidate.provenance.originProtocol,
      originEventId: candidate.provenance.originEventId,
      originAccountId:
        typeof candidate.provenance.originAccountId === 'string'
          ? candidate.provenance.originAccountId
          : null,
      mirroredFromCanonicalIntentId:
        typeof candidate.provenance.mirroredFromCanonicalIntentId === 'string'
          ? candidate.provenance.mirroredFromCanonicalIntentId
          : null,
      projectionMode: candidate.provenance.projectionMode,
    },
  };
}

function getNormalizedWriteOperation(
  payload: Record<string, unknown>,
): 'create' | 'update' {
  return payload['_operation'] === 'update' ? 'update' : 'create';
}

function parseBridgeProfileMediaPayload(
  value: unknown,
): { avatar?: BridgeProfileMediaDraft; banner?: BridgeProfileMediaDraft } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const container = value as Record<string, unknown>;
  const avatar = asProfileMediaDraft(container['avatar'], 'avatar');
  const banner = asProfileMediaDraft(container['banner'], 'banner');
  return {
    ...(avatar ? { avatar } : {}),
    ...(banner ? { banner } : {}),
  };
}

function buildPostMediaDescriptors(
  canonicalPostId: string,
  ownerDid: string,
  record: Record<string, unknown>,
  createdAt: string,
): BridgePostMediaDescriptor[] {
  return buildPostMediaDraftsFromRecord(canonicalPostId, record).map((draft) => ({
    ...draft,
    ownerDid,
    createdAt,
  }));
}

function extractAtRecordLocator(payload: Record<string, unknown>): AtRecordLocator | undefined {
  const collection = _str(payload['_collection']);
  const rkey = _str(payload['_rkey']);
  if (!collection || !rkey || !isAtRepoCollection(collection)) {
    return undefined;
  }
  return { collection, rkey };
}

function extractNativePostRecord(
  payload: Record<string, unknown>,
  collection: string | undefined,
): Record<string, unknown> | undefined {
  if (!collection) {
    return undefined;
  }

  const recordEntries = Object.entries(payload).filter(([key]) => !key.startsWith('_'));
  if (recordEntries.length === 0) {
    return undefined;
  }

  const record = Object.fromEntries(recordEntries);
  const recordType = _str(record['$type']) ?? collection;
  if (recordType !== collection) {
    return undefined;
  }

  return JSON.parse(JSON.stringify({
    ...record,
    $type: recordType,
  })) as Record<string, unknown>;
}

function isAtRepoCollection(value: string): value is AtRepoCollection {
  return value === 'app.bsky.actor.profile'
    || value === 'app.bsky.feed.post'
    || value === 'site.standard.document'
    || value === 'app.bsky.graph.follow'
    || value === 'app.bsky.graph.block'
    || value === 'app.bsky.graph.listblock'
    || value === 'app.bsky.feed.like'
    || value === ACTIVITYPODS_EMOJI_REACTION_COLLECTION
    || value === 'app.bsky.feed.repost';
}

function extractNativeRecord(
  payload: Record<string, unknown>,
  collection: string | undefined,
): Record<string, unknown> | undefined {
  return extractNativePostRecord(payload, collection);
}

function toCanonicalCustomEmoji(emoji: ActivityPodsEmojiDefinition) {
  return {
    shortcode: emoji.shortcode,
    emojiId: _str(emoji.emojiId) ?? null,
    iconUrl: _str(emoji.icon?.uri) ?? null,
    mediaType: _str(emoji.icon?.mediaType) ?? null,
    updatedAt: _str(emoji.updatedAt) ?? null,
    alternateName: _str(emoji.alternateName) ?? null,
    domain: _str(emoji.domain) ?? null,
  };
}

function asProfileMediaDraft(
  value: unknown,
  expectedRole: 'avatar' | 'banner',
): BridgeProfileMediaDraft | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const candidate = value as {
    mediaId?: unknown;
    role?: unknown;
    sourceUrl?: unknown;
    mimeType?: unknown;
    alt?: unknown;
    width?: unknown;
    height?: unknown;
  };

  if (
    typeof candidate.mediaId !== 'string' ||
    candidate.role !== expectedRole ||
    typeof candidate.sourceUrl !== 'string' ||
    typeof candidate.mimeType !== 'string'
  ) {
    return undefined;
  }

  return {
    mediaId: candidate.mediaId,
    role: expectedRole,
    sourceUrl: candidate.sourceUrl,
    mimeType: candidate.mimeType,
    alt: typeof candidate.alt === 'string' ? candidate.alt : null,
    width: typeof candidate.width === 'number' && Number.isFinite(candidate.width) ? candidate.width : null,
    height: typeof candidate.height === 'number' && Number.isFinite(candidate.height) ? candidate.height : null,
  };
}

function asBlobRef(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const candidate = value as {
    $type?: unknown;
    ref?: {
      $link?: unknown;
    };
    mimeType?: unknown;
    size?: unknown;
  };
  if (!candidate.ref || typeof candidate.ref !== 'object' || Array.isArray(candidate.ref)) {
    return undefined;
  }
  if (typeof candidate.ref.$link !== 'string') {
    return undefined;
  }
  if (candidate.$type != null && candidate.$type !== 'blob') {
    return undefined;
  }

  const blobRef: Record<string, unknown> = {
    ref: {
      $link: candidate.ref.$link,
    },
  };
  if (candidate.$type === 'blob') {
    blobRef['$type'] = 'blob';
  }
  if (typeof candidate.mimeType === 'string') {
    blobRef['mimeType'] = candidate.mimeType;
  }
  if (typeof candidate.size === 'number' && Number.isFinite(candidate.size)) {
    blobRef['size'] = candidate.size;
  }
  return blobRef;
}
