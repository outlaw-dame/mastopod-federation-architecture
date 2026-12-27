import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import { createHash } from 'node:crypto';
import { AtProjectionPolicy, CanonicalProfile, CanonicalPost } from './AtProjectionPolicy.js';
import { ProfileRecordSerializer, ProfileMediaResolver } from './serializers/ProfileRecordSerializer.js';
import { PostRecordSerializer, FacetBuilder, EmbedBuilder } from './serializers/PostRecordSerializer.js';
import { StandardDocumentRecordSerializer } from './serializers/StandardDocumentRecordSerializer.js';
import {
  DefaultEmojiReactionRecordSerializer,
  type EmojiReactionRecordSerializer,
} from './serializers/EmojiReactionRecordSerializer.js';
import {
  ArticleTeaserRecordSerializer,
  DefaultArticleTeaserRecordSerializer,
} from './serializers/ArticleTeaserRecordSerializer.js';
import { AtRecordRefResolver } from '../repo/AtRecordRefResolver.js';
import type { AtRepoCommitWriter } from '../repo/AtRepoCommitService.js';
import { AtRkeyService, articleTeaserRkey } from '../repo/AtRkeyService.js';
import { AtAliasStore, type AtAliasRecord } from '../repo/AtAliasStore.js';
import {
  AtRecordLocator,
  AtRepoBridgeMetadata,
  AtRepoCollection,
  AtRepoOpV1,
} from '../events/AtRepoEvents.js';
import { IdentityBindingRepository } from '../../core-domain/identity/IdentityBindingRepository.js';
import { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import {
  ACTIVITYPODS_CUSTOM_EMOJIS_FIELD,
  ACTIVITYPODS_EMOJI_REACTION_COLLECTION,
  parseActivityPodsEmojiReactionRecord,
  toActivityPodsEmojiDefinition,
} from '../lexicon/ActivityPodsEmojiLexicon.js';

export interface CoreProfileUpsertedV1 {
  profile: CanonicalProfile;
  identity: any; // CanonicalIdentity
  nativeRecord?: Record<string, unknown>;
  bridge?: AtRepoBridgeMetadata;
  /**
   * Bridged updates only: the profile fields this update changes. Every other field of the stored record stays as
   * it is (a pin change touches pinnedPost and nothing else). A field listed here but absent from the update is
   * removed.
   */
  patchFields?: string[];
  /**
   * With patchFields ['pinnedPost'] and no new pin: clear the pin only while it still points at this post, so
   * unpinning an older post never clears a newer pin.
   */
  unpinIfUri?: string;
  emittedAt: string;
}

/** Profile fields a bridged (ActivityPub) profile edit owns; the rest of the stored record (pinnedPost, links...) is kept. */
export const BRIDGED_PROFILE_OWNED_FIELDS: readonly string[] = [
  'displayName',
  'description',
  'avatar',
  'banner',
  ACTIVITYPODS_CUSTOM_EMOJIS_FIELD,
];

/** Fields a bridged profile patch may change. */
export const BRIDGED_PROFILE_PATCHABLE_FIELDS: readonly string[] = ['pinnedPost'];

/**
 * The profile record to write. A native ATProto write replaces the record, as putRecord does. A bridged edit keeps
 * the stored fields it does not own, so an ActivityPub profile edit never wipes a pin set from a Bluesky app.
 */
export function mergeProfileRecord(
  built: Record<string, unknown>,
  existing: Record<string, unknown> | null,
  event: Pick<CoreProfileUpsertedV1, 'bridge' | 'patchFields' | 'nativeRecord' | 'unpinIfUri'>,
): Record<string, unknown> {
  if (!event.bridge) return built;
  if (event.patchFields && event.patchFields.length > 0) {
    const merged: Record<string, unknown> = { ...(existing ?? stripNullFields(built)), $type: 'app.bsky.actor.profile' };
    for (const field of event.patchFields) {
      if (!BRIDGED_PROFILE_PATCHABLE_FIELDS.includes(field)) continue;
      const value = event.nativeRecord?.[field];
      if (value === undefined || value === null) {
        if (field === 'pinnedPost' && event.unpinIfUri && pinnedUri(merged[field]) !== event.unpinIfUri) continue;
        delete merged[field];
      } else {
        merged[field] = value;
      }
    }
    return merged;
  }
  if (!existing) return built;
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (!BRIDGED_PROFILE_OWNED_FIELDS.includes(key)) kept[key] = value;
  }
  return { ...kept, ...built };
}

/** True when a bridged patch would leave the stored record as it is (or would create a record holding nothing). */
export function isNoopProfilePatch(
  record: Record<string, unknown>,
  existing: Record<string, unknown> | null,
  event: Pick<CoreProfileUpsertedV1, 'bridge' | 'patchFields'>,
): boolean {
  if (!event.bridge || !event.patchFields || event.patchFields.length === 0) return false;
  if (!existing) return !event.patchFields.some((field) => record[field] !== undefined);
  return stableJson(record) === stableJson({ ...existing, $type: 'app.bsky.actor.profile' });
}

function pinnedUri(value: unknown): string | undefined {
  return value && typeof value === 'object' && typeof (value as Record<string, unknown>)['uri'] === 'string'
    ? (value as Record<string, unknown>)['uri'] as string
    : undefined;
}

function stripNullFields(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface CorePostCreatedV1 {
  canonicalPost: CanonicalPost;
  author: any; // CanonicalIdentity
  atRecord?: AtRecordLocator;
  nativeRecord?: Record<string, unknown>;
  generateTeaserCompanion?: boolean;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CorePostUpdatedV1 {
  canonicalPost: CanonicalPost;
  author: any; // CanonicalIdentity
  atRecord?: AtRecordLocator;
  nativeRecord?: Record<string, unknown>;
  generateTeaserCompanion?: boolean;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CorePostDeletedV1 {
  canonicalPostId: string;
  canonicalAuthorId: string;
  atRecord?: AtRecordLocator;
  generateTeaserCompanion?: boolean;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

import {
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
  AtSocialRepoOpV1
} from '../events/AtSocialRepoEvents.js';
import { AtSubjectResolver } from '../identity/AtSubjectResolver.js';
import { AtTargetAliasResolver, toValidStrongRef } from '../repo/AtTargetAliasResolver.js';
import { FollowRecordSerializer } from './serializers/FollowRecordSerializer.js';
import {
  DefaultBlockRecordSerializer,
  DefaultListBlockRecordSerializer,
  type BlockRecordSerializer,
} from './serializers/BlockRecordSerializer.js';
import { LikeRecordSerializer } from './serializers/LikeRecordSerializer.js';
import { RepostRecordSerializer } from './serializers/RepostRecordSerializer.js';

export interface AtProjectionWorker {
  onProfileUpserted(event: CoreProfileUpsertedV1): Promise<void>;
  onPostCreated(event: CorePostCreatedV1): Promise<void>;
  onPostUpdated(event: CorePostUpdatedV1): Promise<void>;
  onPostDeleted(event: CorePostDeletedV1): Promise<void>;
  
  onEmojiReactionCreated(event: CoreEmojiReactionCreatedV1): Promise<void>;
  onEmojiReactionDeleted(event: CoreEmojiReactionDeletedV1): Promise<void>;
  onFollowCreated(event: CoreFollowCreatedV1): Promise<void>;
  onFollowDeleted(event: CoreFollowDeletedV1): Promise<void>;
  onBlockCreated(event: CoreBlockCreatedV1): Promise<void>;
  onBlockDeleted(event: CoreBlockDeletedV1): Promise<void>;
  onListBlockCreated(event: CoreListBlockCreatedV1): Promise<void>;
  onListBlockDeleted(event: CoreListBlockDeletedV1): Promise<void>;
  onLikeCreated(event: CoreLikeCreatedV1): Promise<void>;
  onLikeDeleted(event: CoreLikeDeletedV1): Promise<void>;
  onRepostCreated(event: CoreRepostCreatedV1): Promise<void>;
  onRepostDeleted(event: CoreRepostDeletedV1): Promise<void>;
}

export class DefaultAtProjectionWorker implements AtProjectionWorker {
  constructor(
    private readonly policy: AtProjectionPolicy,
    private readonly identityRepo: IdentityBindingRepository,
    /** Commits to the account's real repository (its Pod repository shard). */
    private readonly repoWriter: AtRepoCommitWriter,
    private readonly profileSerializer: ProfileRecordSerializer,
    private readonly postSerializer: PostRecordSerializer,
    private readonly standardDocumentSerializer: StandardDocumentRecordSerializer,
    private readonly rkeyService: AtRkeyService,
    private readonly aliasStore: AtAliasStore,
    private readonly eventPublisher: EventPublisher,
    private readonly deps: {
      mediaResolver: ProfileMediaResolver;
      facetBuilder: FacetBuilder;
      embedBuilder: EmbedBuilder;
      articleTeaserSerializer?: ArticleTeaserRecordSerializer;
      recordRefResolver: AtRecordRefResolver;
      replyRefResolver?: any;
      subjectResolver: AtSubjectResolver;
      targetAliasResolver: AtTargetAliasResolver;
      followSerializer: FollowRecordSerializer;
      likeSerializer: LikeRecordSerializer;
      repostSerializer: RepostRecordSerializer;
      emojiReactionSerializer?: EmojiReactionRecordSerializer;
      blockSerializer?: BlockRecordSerializer;
      /** Makes referenced blobs permanent and releases dereferenced ones on each commit. */
      blobLifecycle?: AtBlobLifecycle;
    }
  ) {
    this.articleTeaserSerializer = deps.articleTeaserSerializer ?? new DefaultArticleTeaserRecordSerializer();
    this.emojiReactionSerializer = deps.emojiReactionSerializer ?? new DefaultEmojiReactionRecordSerializer();
    this.blockSerializer = deps.blockSerializer ?? new DefaultBlockRecordSerializer();
  }

  private readonly articleTeaserSerializer: ArticleTeaserRecordSerializer;
  private readonly emojiReactionSerializer: EmojiReactionRecordSerializer;
  private readonly blockSerializer: BlockRecordSerializer;
  private readonly listBlockSerializer = new DefaultListBlockRecordSerializer();

  /**
   * Commit one event's ops to the account's repository (one applyWrites), with the blob side around it.
   *
   * Blobs first: a record that references a blob this account does not hold, or with the wrong type or size, is
   * refused before anything is written (as the reference PDS does). New blobs are linked before the commit; blobs that
   * updated or deleted records stop using are released only after it landed, so a failed commit never leaves a stored
   * record pointing at deleted bytes.
   *
   * The idempotency key is derived from the event (its kind, account, time and the ops' paths), so a redelivered
   * event is answered from the shard's receipt of the first delivery instead of being committed twice.
   */
  private async commitOps(kind: string, emittedAt: string, requested: AtRepoOpV1[]): Promise<void> {
    if (requested.length === 0) return;
    // Fail closed before a blob is linked or anything is committed.
    await this.repoWriter.assertReady?.();
    // A delete of a record the repository never got (its alias was written, its first commit failed) has nothing to
    // delete: the caller clears the alias, and the shard is not asked for a delete it would refuse.
    const ops: AtRepoOpV1[] = [];
    for (const op of requested) {
      if (op.opType === 'delete' && !(await this.repoWriter.recordExists(op.did, op.collection, op.rkey))) continue;
      ops.push(op);
    }
    if (ops.length === 0) return;
    const did = ops[0]!.did;
    const lifecycle = this.deps.blobLifecycle;
    const blobPlan = lifecycle
      ? await lifecycle.prepareWrites(
          did,
          ops.map((op) => ({
            action: op.opType,
            uri: `at://${did}/${op.collection}/${op.rkey}`,
            collection: op.collection,
            ...(op.record !== undefined && op.record !== null ? { record: op.record as Record<string, unknown> } : {}),
          }))
        )
      : null;
    if (lifecycle && blobPlan) await lifecycle.linkWrites(blobPlan);

    const result = await this.repoWriter.commit(ops, {
      idempotencyKey: projectionIdempotencyKey(kind, emittedAt, ops),
    });

    if (lifecycle && blobPlan) {
      try {
        await lifecycle.releaseWrites(blobPlan);
      } catch (error) {
        // The commit is saved; failing here only keeps bytes longer than
        // needed. Do not fail (and so retry) a projection that already landed.
        console.warn('[AtProjectionWorker] releasing unreferenced blobs failed', {
          did,
          rev: result.rev,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * The record key for a create: the one a pending (not yet deleted) alias of the same canonical record already
   * holds, so a redelivered create writes the same path (and so the same request) as the first delivery.
   */
  private async createRkey(canonicalRefId: string, collection: string, fallback: () => string): Promise<string> {
    const alias = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    if (alias && !alias.deletedAt && alias.collection === collection) return alias.rkey;
    return fallback();
  }

  async onProfileUpserted(event: CoreProfileUpsertedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.profile.id);
    if (!binding) return;

    const decision = this.policy.canProjectProfile(event.profile, binding);
    if (!decision.allowed) return;


    const serializedRecord = await this.profileSerializer.serialize(event.profile, binding, this.deps.mediaResolver);
    const builtRecord: Record<string, unknown> = event.nativeRecord && this.isNativeRecordForCollection(event.nativeRecord, 'app.bsky.actor.profile')
      ? {
          ...serializedRecord,
          ...cloneNativeRecord(event.nativeRecord),
        }
      : { ...serializedRecord };
    const rkey = this.rkeyService.profileRkey();
    const collection = 'app.bsky.actor.profile';

    const existingAlias = await this.aliasStore.getByCanonicalRefId(event.profile.id);
    // The repository, not the alias store, says whether the profile record exists (the alias may predate it).
    // One read either way: the stored value also lets a bridged edit keep the fields it does not own.
    let existingRecord: Record<string, unknown> | null;
    if (this.repoWriter.getRecordValue) {
      existingRecord = await this.repoWriter.getRecordValue(binding.atprotoDid!, collection, rkey);
    } else {
      existingRecord = await this.repoWriter.recordExists(binding.atprotoDid!, collection, rkey) ? {} : null;
    }
    const opType = existingRecord ? 'update' : 'create';
    const record = mergeProfileRecord(builtRecord, existingRecord, event);
    // A pin change that changes nothing (unpinning a post that is no longer the pin) writes nothing.
    if (isNoopProfilePatch(record, existingRecord, event)) return;

    const op: AtRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType,
      collection,
      rkey,
      canonicalRefId: event.profile.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);

    const pendingOps: AtRepoOpV1[] = [op];

    const now = new Date().toISOString();
    await this.aliasStore.put({
      canonicalRefId: event.profile.id,
      canonicalType: 'profile',
      did: binding.atprotoDid!,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      cid: existingAlias?.cid ?? null,
      lastRev: existingAlias?.lastRev ?? null,
      createdAt: existingAlias?.createdAt ?? now,
      updatedAt: now,
      deletedAt: null,
    });

    await this.commitOps('onProfileUpserted', event.emittedAt, pendingOps);
  }

  async onPostCreated(event: CorePostCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.canonicalPost.authorId);
    if (!binding) return;

    const decision = this.policy.canProjectPost(event.canonicalPost, binding);
    if (!decision.allowed) return;


    const isArticle = event.canonicalPost.kind === 'article';
    const collection = isArticle ? 'site.standard.document' : 'app.bsky.feed.post';
    const record = event.nativeRecord && this.isNativeRecordForCollection(event.nativeRecord, collection)
      ? cloneNativeRecord(event.nativeRecord)
      : isArticle
        ? await this.standardDocumentSerializer.serialize(event.canonicalPost, binding)
        : await this.postSerializer.serialize(event.canonicalPost, binding, this.deps);
    const rkey = this.getRequestedRkey(event.atRecord, collection)
      ?? await this.createRkey(event.canonicalPost.id, collection, () => this.rkeyService.postRkey(event.canonicalPost.publishedAt));

    const op: AtRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'create',
      collection,
      rkey,
      canonicalRefId: event.canonicalPost.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };
    const ops: AtRepoOpV1[] = [op];
    const teaserAlias = isArticle && event.generateTeaserCompanion
      ? await this.teaserAliasFor(event.canonicalPost.id, binding.atprotoDid!, rkey)
      : null;
    if (teaserAlias) {
      ops.push({
        did: binding.atprotoDid!,
        canonicalAccountId: binding.canonicalAccountId,
        opId: `op-${Date.now()}-teaser`,
        opType: 'create',
        collection: 'app.bsky.feed.post',
        rkey: teaserAlias.rkey,
        canonicalRefId: teaserAlias.canonicalRefId,
        record: await this.articleTeaserSerializer.serialize(event.canonicalPost, binding, {
          embedBuilder: this.deps.embedBuilder,
        }),
        ...(event.bridge ? { bridge: event.bridge } : {}),
        emittedAt: new Date().toISOString(),
      });
    }

    for (const pendingOp of ops) {
      await this.eventPublisher.publish('at.repo.op.v1', pendingOp as any);
    }

    const pendingOps: AtRepoOpV1[] = ops;
    
    // Save alias before persist so it has the right URI
    await this.aliasStore.put({
      canonicalRefId: event.canonicalPost.id,
      canonicalType: isArticle ? 'article' : 'post',
      did: binding.atprotoDid!,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      canonicalUrl: event.canonicalPost.canonicalUrl ?? this.defaultCanonicalUrl(collection, binding.atprotoDid!, rkey),
      activityPubObjectId: activityPubOriginObjectId(event),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    if (teaserAlias) {
      await this.aliasStore.put({
        canonicalRefId: teaserAlias.canonicalRefId,
        canonicalType: 'post',
        did: binding.atprotoDid!,
        collection: 'app.bsky.feed.post',
        rkey: teaserAlias.rkey,
        atUri: teaserAlias.atUri,
        canonicalUrl: teaserAlias.canonicalUrl,
        activityPubObjectId: activityPubOriginObjectId(event),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }

    await this.commitOps('onPostCreated', event.emittedAt, pendingOps);
  }

  async onPostUpdated(event: CorePostUpdatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.canonicalPost.authorId);
    if (!binding) return;

    const decision = this.policy.canProjectPost(event.canonicalPost, binding);
    if (!decision.allowed) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalPost.id,
      event.canonicalPost.kind === 'article' ? 'site.standard.document' : 'app.bsky.feed.post',
      event.canonicalPost.kind === 'article' ? 'article' : 'post',
      binding.atprotoDid!,
      event.atRecord,
    );
    if (!alias) return;

    const record = event.nativeRecord && this.isNativeRecordForCollection(event.nativeRecord, alias.collection)
      ? cloneNativeRecord(event.nativeRecord)
      : alias.collection === 'site.standard.document'
        ? await this.standardDocumentSerializer.serialize(event.canonicalPost, binding)
        : await this.postSerializer.serialize(event.canonicalPost, binding, this.deps);

    const op: AtRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'update',
      collection: alias.collection,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalPost.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };
    const ops: AtRepoOpV1[] = [op];
    let teaserAlias: AtAliasRecord | null = null;
    if (alias.collection === 'site.standard.document' && event.generateTeaserCompanion) {
      teaserAlias = await this.ensureArticleTeaserAlias(
        event.canonicalPost.id,
        binding.atprotoDid!,
        alias.rkey,
      );
      if (teaserAlias) {
        ops.push({
          did: binding.atprotoDid!,
          canonicalAccountId: binding.canonicalAccountId,
          opId: `op-${Date.now()}-teaser`,
          opType: 'update',
          collection: 'app.bsky.feed.post',
          rkey: teaserAlias.rkey,
          canonicalRefId: teaserAlias.canonicalRefId,
          record: await this.articleTeaserSerializer.serialize(event.canonicalPost, binding, {
            embedBuilder: this.deps.embedBuilder,
          }),
          ...(event.bridge ? { bridge: event.bridge } : {}),
          emittedAt: new Date().toISOString(),
        });
      }
    }

    for (const pendingOp of ops) {
      await this.eventPublisher.publish('at.repo.op.v1', pendingOp as any);
    }

    const pendingOps: AtRepoOpV1[] = ops;
    await this.aliasStore.put({
      ...alias,
      canonicalUrl: event.canonicalPost.canonicalUrl
        ?? alias.canonicalUrl
        ?? this.defaultCanonicalUrl(alias.collection, binding.atprotoDid!, alias.rkey),
      updatedAt: new Date().toISOString(),
    });
    if (teaserAlias) {
      await this.aliasStore.put({
        ...teaserAlias,
        updatedAt: new Date().toISOString(),
      });
    }
    await this.commitOps('onPostUpdated', event.emittedAt, pendingOps);
  }

  async onPostDeleted(event: CorePostDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.canonicalAuthorId);
    if (!binding) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalPostId,
      event.atRecord?.collection,
      this.canonicalTypeForCollection(event.atRecord?.collection),
      binding.atprotoDid!,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalPostId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };
    const ops: AtRepoOpV1[] = [op];
    let teaserAlias: AtAliasRecord | null = null;
    if (alias.collection === 'site.standard.document' && event.generateTeaserCompanion) {
      teaserAlias = await this.ensureArticleTeaserAlias(
        event.canonicalPostId,
        binding.atprotoDid!,
        alias.rkey,
      );
      if (teaserAlias) {
        ops.push({
          did: binding.atprotoDid!,
          canonicalAccountId: binding.canonicalAccountId,
          opId: `op-${Date.now()}-teaser`,
          opType: 'delete',
          collection: 'app.bsky.feed.post',
          rkey: teaserAlias.rkey,
          canonicalRefId: teaserAlias.canonicalRefId,
          record: null,
          ...(event.bridge ? { bridge: event.bridge } : {}),
          emittedAt: new Date().toISOString(),
        });
      }
    }

    for (const pendingOp of ops) {
      await this.eventPublisher.publish('at.repo.op.v1', pendingOp as any);
    }

    const pendingOps: AtRepoOpV1[] = ops;
    await this.commitOps('onPostDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalPostId, event.deletedAt);
    if (teaserAlias) {
      await this.aliasStore.markDeleted(teaserAlias.canonicalRefId, event.deletedAt);
    }
  }

  // ---------------------------------------------------------------------------
  // Social Actions (Phase 5)
  // ---------------------------------------------------------------------------

  async onFollowCreated(event: CoreFollowCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.follower.id);
    if (!binding) return;
    
    const decision = this.policy.canProjectSocialAction(binding);
    if (!decision.allowed) return;

    const subjectDid = await this.deps.subjectResolver.resolveDidForIdentity(event.followed);
    if (!subjectDid) return;


    const record = this.deps.followSerializer.serialize({
      follow: event.follow,
      subjectDid
    });

    const collection = 'app.bsky.graph.follow';
    const rkey = this.getRequestedRkey(event.atRecord, collection)
      ?? await this.createRkey(event.follow.id, collection, () => this.rkeyService.postRkey(event.follow.createdAt));

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'create',
      collection,
      rkey,
      canonicalRefId: event.follow.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.aliasStore.put({
      canonicalRefId: event.follow.id,
      canonicalType: 'follow',
      did: binding.atprotoDid!,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      subjectDid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await this.commitOps('onFollowCreated', event.emittedAt, pendingOps);
  }

  async onFollowDeleted(event: CoreFollowDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.followerCanonicalId);
    if (!binding) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalFollowId,
      'app.bsky.graph.follow',
      'follow',
      binding.atprotoDid!,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection as any,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalFollowId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];
    
    await this.commitOps('onFollowDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalFollowId, event.deletedAt);
  }

  /**
   * app.bsky.graph.block in the blocker's own repo. Follows are left as they
   * are: on ATProto a block only stops interactions (see
   * atproto.com/blog/block-implementation).
   */
  async onBlockCreated(event: CoreBlockCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.blocker.id);
    if (!binding?.atprotoDid) return;

    const decision = this.policy.canProjectSocialAction(binding);
    if (!decision.allowed) return;


    const record = this.blockSerializer.serialize({ block: event.block });
    const collection = 'app.bsky.graph.block';
    // The same canonical block again (putRecord over its record key): the record is updated in place.
    const replaced = await this.liveAliasOf(event.block.id, collection, this.getRequestedRkey(event.atRecord, collection));
    const rkey = replaced?.rkey
      ?? this.getRequestedRkey(event.atRecord, collection)
      ?? this.rkeyService.postRkey(event.block.createdAt);
    // An update only when the repository holds the record: a live alias whose first commit failed has none.
    const opType = replaced && await this.repoWriter.recordExists(binding.atprotoDid, collection, rkey) ? 'update' : 'create';

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType,
      collection,
      rkey,
      canonicalRefId: event.block.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString(),
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.aliasStore.put({
      canonicalRefId: event.block.id,
      canonicalType: 'block',
      did: binding.atprotoDid,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      subjectDid: event.block.subjectDid,
      cid: replaced?.cid ?? null,
      lastRev: replaced?.lastRev ?? null,
      createdAt: replaced?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deletedAt: null,
    });

    await this.commitOps('onBlockCreated', event.emittedAt, pendingOps);
  }

  async onBlockDeleted(event: CoreBlockDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.blockerCanonicalId);
    if (!binding?.atprotoDid) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalBlockId,
      'app.bsky.graph.block',
      'block',
      binding.atprotoDid,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection as any,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalBlockId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString(),
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.commitOps('onBlockDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalBlockId, event.deletedAt);
  }

  /**
   * app.bsky.graph.listblock in the subscriber's own repo: every member of
   * the named moderation list is blocked by the subscriber (the list owner
   * excepted). Like a block, it leaves follows as they are.
   */
  async onListBlockCreated(event: CoreListBlockCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.subscriber.id);
    if (!binding?.atprotoDid) return;

    const decision = this.policy.canProjectSocialAction(binding);
    if (!decision.allowed) return;


    const record = this.listBlockSerializer.serialize({ listBlock: event.listBlock });
    const collection = 'app.bsky.graph.listblock';
    // The same canonical subscription again (putRecord over its record key): the record is updated in place.
    const replaced = await this.liveAliasOf(event.listBlock.id, collection, this.getRequestedRkey(event.atRecord, collection));
    const rkey = replaced?.rkey
      ?? this.getRequestedRkey(event.atRecord, collection)
      ?? this.rkeyService.postRkey(event.listBlock.createdAt);
    // An update only when the repository holds the record: a live alias whose first commit failed has none.
    const opType = replaced && await this.repoWriter.recordExists(binding.atprotoDid, collection, rkey) ? 'update' : 'create';

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType,
      collection,
      rkey,
      canonicalRefId: event.listBlock.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString(),
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.aliasStore.put({
      canonicalRefId: event.listBlock.id,
      canonicalType: 'listblock',
      did: binding.atprotoDid,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      subjectUri: event.listBlock.listUri,
      cid: replaced?.cid ?? null,
      lastRev: replaced?.lastRev ?? null,
      createdAt: replaced?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      deletedAt: null,
    });

    await this.commitOps('onListBlockCreated', event.emittedAt, pendingOps);
  }

  async onListBlockDeleted(event: CoreListBlockDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.subscriberCanonicalId);
    if (!binding?.atprotoDid) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalListBlockId,
      'app.bsky.graph.listblock',
      'listblock',
      binding.atprotoDid,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection as any,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalListBlockId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString(),
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.commitOps('onListBlockDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalListBlockId, event.deletedAt);
  }

  async onEmojiReactionCreated(event: CoreEmojiReactionCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.actor.id);
    if (!binding) return;

    const decision = this.policy.canProjectSocialAction(binding);
    if (!decision.allowed) return;


    const targetRecord = event.nativeRecord
      ? parseActivityPodsEmojiReactionRecord(event.nativeRecord)
      : null;
    const targetRef = targetRecord?.subject?.uri
      ? {
          uri: targetRecord.subject.uri,
          cid: targetRecord.subject.cid ?? null,
        }
      : await this.deps.targetAliasResolver.resolvePostStrongRef(event.targetPost.id);
    if (!targetRef?.uri) return;

    const record = targetRecord ?? this.emojiReactionSerializer.serialize({
      reaction: event.reaction,
      target: targetRef,
    });

    const collection = ACTIVITYPODS_EMOJI_REACTION_COLLECTION;
    const rkey = this.getRequestedRkey(event.atRecord, collection)
      ?? await this.createRkey(event.reaction.id, collection, () => this.rkeyService.postRkey(event.reaction.createdAt));

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'create',
      collection,
      rkey,
      canonicalRefId: event.reaction.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString(),
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.aliasStore.put({
      canonicalRefId: event.reaction.id,
      canonicalType: 'emojiReaction',
      did: binding.atprotoDid!,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      ...(targetRef.uri ? { subjectUri: targetRef.uri } : {}),
      ...(targetRef.cid ? { subjectCid: targetRef.cid } : {}),
      reactionContent: event.reaction.content,
      reactionEmoji: event.reaction.emoji
        ? toActivityPodsEmojiDefinition(event.reaction.emoji)
        : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    await this.commitOps('onEmojiReactionCreated', event.emittedAt, pendingOps);
  }

  async onEmojiReactionDeleted(event: CoreEmojiReactionDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.canonicalActorId);
    if (!binding) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalReactionId,
      ACTIVITYPODS_EMOJI_REACTION_COLLECTION,
      'emojiReaction',
      binding.atprotoDid!,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection as any,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalReactionId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString(),
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.commitOps('onEmojiReactionDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalReactionId, event.deletedAt);
  }

  async onLikeCreated(event: CoreLikeCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.actor.id);
    if (!binding) return;
    
    const decision = this.policy.canProjectSocialAction(binding);
    if (!decision.allowed) return;

    // A post this server holds an alias for resolves to its own StrongRef; a
    // remote post (no alias) uses the record's own validated subject, as the
    // emoji-reaction path does, so the record is still written.
    const targetRef = (await this.deps.targetAliasResolver.resolvePostStrongRef(event.targetPost.id))
      ?? toValidStrongRef(event.subjectRef);
    if (!targetRef) return;


    const record = this.deps.likeSerializer.serialize({
      like: event.like,
      target: targetRef
    });

    const collection = 'app.bsky.feed.like';
    const rkey = this.getRequestedRkey(event.atRecord, collection)
      ?? await this.createRkey(event.like.id, collection, () => this.rkeyService.postRkey(event.like.createdAt));

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'create',
      collection,
      rkey,
      canonicalRefId: event.like.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.aliasStore.put({
      canonicalRefId: event.like.id,
      canonicalType: 'like',
      did: binding.atprotoDid!,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      subjectUri: targetRef.uri,
      subjectCid: targetRef.cid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await this.commitOps('onLikeCreated', event.emittedAt, pendingOps);
  }

  async onLikeDeleted(event: CoreLikeDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.canonicalActorId);
    if (!binding) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalLikeId,
      'app.bsky.feed.like',
      'like',
      binding.atprotoDid!,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection as any,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalLikeId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];
    
    await this.commitOps('onLikeDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalLikeId, event.deletedAt);
  }

  async onRepostCreated(event: CoreRepostCreatedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.actor.id);
    if (!binding) return;
    
    const decision = this.policy.canProjectSocialAction(binding);
    if (!decision.allowed) return;

    // A post this server holds an alias for resolves to its own StrongRef; a
    // remote post (no alias) uses the record's own validated subject, as the
    // emoji-reaction path does, so the record is still written.
    const targetRef = (await this.deps.targetAliasResolver.resolvePostStrongRef(event.targetPost.id))
      ?? toValidStrongRef(event.subjectRef);
    if (!targetRef) return;


    const record = this.deps.repostSerializer.serialize({
      repost: event.repost,
      target: targetRef
    });

    const collection = 'app.bsky.feed.repost';
    const rkey = this.getRequestedRkey(event.atRecord, collection)
      ?? await this.createRkey(event.repost.id, collection, () => this.rkeyService.postRkey(event.repost.createdAt));

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'create',
      collection,
      rkey,
      canonicalRefId: event.repost.id,
      record,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];

    await this.aliasStore.put({
      canonicalRefId: event.repost.id,
      canonicalType: 'repost',
      did: binding.atprotoDid!,
      collection,
      rkey,
      atUri: `at://${binding.atprotoDid}/${collection}/${rkey}`,
      subjectUri: targetRef.uri,
      subjectCid: targetRef.cid,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    await this.commitOps('onRepostCreated', event.emittedAt, pendingOps);
  }

  async onRepostDeleted(event: CoreRepostDeletedV1): Promise<void> {
    const binding = await this.identityRepo.getByCanonicalAccountId(event.canonicalActorId);
    if (!binding) return;


    const alias = await this.ensureAliasForLocator(
      event.canonicalRepostId,
      'app.bsky.feed.repost',
      'repost',
      binding.atprotoDid!,
      event.atRecord,
    );
    if (!alias) return;

    const op: AtSocialRepoOpV1 = {
      did: binding.atprotoDid!,
      canonicalAccountId: binding.canonicalAccountId,
      opId: `op-${Date.now()}`,
      opType: 'delete',
      collection: alias.collection as any,
      rkey: alias.rkey,
      canonicalRefId: event.canonicalRepostId,
      record: null,
      ...(event.bridge ? { bridge: event.bridge } : {}),
      emittedAt: new Date().toISOString()
    };

    await this.eventPublisher.publish('at.repo.op.v1', op as any);
    const pendingOps: AtRepoOpV1[] = [op as AtRepoOpV1];
    
    await this.commitOps('onRepostDeleted', event.emittedAt, pendingOps);
    await this.aliasStore.markDeleted(event.canonicalRepostId, event.deletedAt);
  }

  /** The live alias of a canonical record in `collection` (at `rkey`, when one is asked for), or null. */
  private async liveAliasOf(canonicalRefId: string, collection: string, rkey: string | null): Promise<AtAliasRecord | null> {
    const alias = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    if (!alias || alias.deletedAt || alias.collection !== collection) return null;
    return rkey === null || alias.rkey === rkey ? alias : null;
  }

  private getRequestedRkey(
    atRecord: AtRecordLocator | undefined,
    expectedCollection: AtRepoCollection,
  ): string | null {
    if (!atRecord || atRecord.collection !== expectedCollection) {
      return null;
    }
    return atRecord.rkey;
  }

  private canonicalTypeForCollection(
    collection: AtRepoCollection | undefined,
  ): AtAliasRecord['canonicalType'] | null {
    switch (collection) {
      case 'app.bsky.actor.profile':
        return 'profile';
      case 'site.standard.document':
        return 'article';
      case 'app.bsky.graph.follow':
        return 'follow';
      case 'app.bsky.graph.block':
        return 'block';
      case 'app.bsky.graph.listblock':
        return 'listblock';
      case 'app.bsky.feed.like':
        return 'like';
      case 'app.bsky.feed.repost':
        return 'repost';
      case ACTIVITYPODS_EMOJI_REACTION_COLLECTION:
        return 'emojiReaction';
      case 'app.bsky.feed.post':
        return 'post';
      default:
        return null;
    }
  }

  private async ensureAliasForLocator(
    canonicalRefId: string,
    expectedCollection: AtRepoCollection | undefined,
    canonicalType: AtAliasRecord['canonicalType'] | null,
    did: string,
    atRecord?: AtRecordLocator,
  ): Promise<AtAliasRecord | null> {
    const existingAlias = await this.aliasStore.getByCanonicalRefId(canonicalRefId);
    if (existingAlias && !existingAlias.deletedAt) {
      return existingAlias;
    }
    if (!expectedCollection || !canonicalType || !atRecord || atRecord.collection !== expectedCollection) {
      return null;
    }

    const now = new Date().toISOString();
    const placeholder: AtAliasRecord = {
      canonicalRefId,
      canonicalType,
      did,
      collection: expectedCollection,
      rkey: atRecord.rkey,
      atUri: `at://${did}/${expectedCollection}/${atRecord.rkey}`,
      cid: existingAlias?.cid ?? null,
      lastRev: existingAlias?.lastRev ?? null,
      createdAt: existingAlias?.createdAt ?? now,
      updatedAt: now,
      deletedAt: null,
      subjectDid: existingAlias?.subjectDid ?? null,
      subjectUri: existingAlias?.subjectUri ?? null,
      subjectCid: existingAlias?.subjectCid ?? null,
      reactionContent: existingAlias?.reactionContent ?? null,
      reactionEmoji: existingAlias?.reactionEmoji ?? null,
      canonicalUrl: existingAlias?.canonicalUrl ?? null,
      activityPubObjectId: existingAlias?.activityPubObjectId ?? null,
    };
    await this.aliasStore.put(placeholder);
    return placeholder;
  }

  /**
   * The teaser of an article being written: the one already stored, when a redelivered create meets it (its key
   * may come from an older derivation), otherwise a new one derived from the article's key.
   */
  private async teaserAliasFor(
    articleCanonicalRefId: string,
    did: string,
    articleRkey: string,
  ): Promise<Pick<AtAliasRecord, 'canonicalRefId' | 'rkey' | 'atUri' | 'canonicalUrl'>> {
    const derived = buildArticleTeaserAlias(articleCanonicalRefId, did, articleRkey);
    const existing = await this.aliasStore.getByCanonicalRefId(derived.canonicalRefId);
    if (existing && !existing.deletedAt && existing.collection === 'app.bsky.feed.post' && existing.did === did) {
      return {
        canonicalRefId: existing.canonicalRefId,
        rkey: existing.rkey,
        atUri: existing.atUri,
        canonicalUrl: existing.canonicalUrl ?? derived.canonicalUrl,
      };
    }
    return derived;
  }

  private async ensureArticleTeaserAlias(
    articleCanonicalRefId: string,
    did: string,
    articleRkey: string,
  ): Promise<AtAliasRecord | null> {
    const teaserAlias = buildArticleTeaserAlias(articleCanonicalRefId, did, articleRkey);
    const existingAlias = await this.aliasStore.getByCanonicalRefId(teaserAlias.canonicalRefId);
    if (existingAlias && !existingAlias.deletedAt) {
      return existingAlias;
    }

    const now = new Date().toISOString();
    await this.aliasStore.put({
      canonicalRefId: teaserAlias.canonicalRefId,
      canonicalType: 'post',
      did,
      collection: 'app.bsky.feed.post',
      rkey: teaserAlias.rkey,
      atUri: teaserAlias.atUri,
      cid: existingAlias?.cid ?? null,
      lastRev: existingAlias?.lastRev ?? null,
      createdAt: existingAlias?.createdAt ?? now,
      updatedAt: now,
      deletedAt: null,
      subjectDid: existingAlias?.subjectDid ?? null,
      subjectUri: existingAlias?.subjectUri ?? null,
      subjectCid: existingAlias?.subjectCid ?? null,
      reactionContent: existingAlias?.reactionContent ?? null,
      reactionEmoji: existingAlias?.reactionEmoji ?? null,
      canonicalUrl: existingAlias?.canonicalUrl ?? teaserAlias.canonicalUrl,
      activityPubObjectId: existingAlias?.activityPubObjectId ?? null,
    });
    return await this.aliasStore.getByCanonicalRefId(teaserAlias.canonicalRefId);
  }

  private defaultCanonicalUrl(
    collection: AtRepoCollection,
    did: string,
    rkey: string,
  ): string | null {
    if (collection !== 'app.bsky.feed.post') {
      return null;
    }
    return `https://bsky.app/profile/${did}/post/${rkey}`;
  }

  private isNativeRecordForCollection(
    record: Record<string, unknown>,
    collection: AtRepoCollection,
  ): boolean {
    const type = typeof record['$type'] === 'string' ? record['$type'] : null;
    return (
      (collection === 'app.bsky.actor.profile' && type === 'app.bsky.actor.profile') ||
      (collection === 'app.bsky.feed.post' && type === 'app.bsky.feed.post') ||
      (collection === 'site.standard.document' && type === 'site.standard.document') ||
      (collection === ACTIVITYPODS_EMOJI_REACTION_COLLECTION && type === ACTIVITYPODS_EMOJI_REACTION_COLLECTION)
    );
  }
}

/** Idempotency key of one projected event: same event, same key (see commitOps). At most 200 characters. */
function projectionIdempotencyKey(kind: string, emittedAt: string, ops: AtRepoOpV1[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify({
      kind,
      emittedAt,
      did: ops[0]?.did ?? null,
      ops: ops.map((op) => [op.opType, op.collection, op.rkey, op.canonicalRefId]),
    }))
    .digest('hex');
  return `projection:${kind}:${digest}`.slice(0, 200);
}

function cloneNativeRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
}

function buildArticleTeaserAlias(
  articleCanonicalRefId: string,
  did: string,
  articleRkey: string,
): Pick<AtAliasRecord, 'canonicalRefId' | 'rkey' | 'atUri' | 'canonicalUrl'> {
  const teaserRkey = articleTeaserRkey(articleRkey);
  return {
    canonicalRefId: `${articleCanonicalRefId}::teaser`,
    rkey: teaserRkey,
    atUri: `at://${did}/app.bsky.feed.post/${teaserRkey}`,
    canonicalUrl: `https://bsky.app/profile/${did}/post/${teaserRkey}`,
  };
}

/**
 * The ActivityPub id of a post that was written on ActivityPub and copied to
 * ATProto. An ATProto reply, like or repost of the copy is pointed back at this
 * id, so ActivityPub servers see it on the original post rather than on a
 * bsky.app page. Posts written on ATProto have none.
 */
function activityPubOriginObjectId(event: CorePostCreatedV1): string | null {
  if (event.bridge?.provenance.originProtocol !== 'activitypub') return null;
  const id = event.canonicalPost.id;
  try {
    const parsed = new URL(id);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? id : null;
  } catch {
    return null;
  }
}
