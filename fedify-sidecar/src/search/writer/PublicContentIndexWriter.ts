/**
 * PublicContentIndexWriter
 * Consumes: search.public.upsert.v1, search.public.delete.v1
 * Writes: canonical Tier-3 public content projection.
 *
 * OS4b adds a conservative bulk fast path for fresh, unique full upserts. Any
 * existing document, duplicate target ID, merge case, delete, or partial update
 * stays on the original ordered path. Alias state is published only after the
 * corresponding OpenSearch write succeeds.
 */

import {
  SearchPublicUpsertV1,
  SearchPublicDeleteV1,
  SearchPublicDeleteByAuthorV1,
  SearchPublicPartialUpdateV1,
} from '../events/SearchEvents.js';
import { PublicContentDocument } from '../models/PublicContentDocument.js';
import { SearchDocAliasCache } from './SearchDocAliasCache.js';
import { InMemoryRemovalMarkerStore, type RemovalMarker, type RemovalMarkerStore } from './RemovalMarkerStore.js';
import { SearchDedupService } from '../aliases/SearchDedupService.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';
import {
  detectBridgedCopy,
  originalDocIdOf,
  type BridgedCopyClaim,
  type BridgedOriginLocator,
} from '../aliases/BridgedCopy.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';
import { originalRefOfDocId, type BridgedCopyStore } from '../aliases/BridgedCopyStore.js';

export interface BridgedCopyOptions {
  /** Checks ATProto copies of fediverse posts and finds the original. Without it they stay stand-ins. */
  locator?: BridgedOriginLocator;
  /** Told when a copy arrived before its original, so the original can be pulled from its own server. */
  onStandIn?: (claim: BridgedCopyClaim, originalDocId: string) => void;
  /**
   * Told when a known ATProto copy of an indexed original comes back with a new CID (the
   * original was edited and the bridge passed the edit on), so the edited original can be
   * pulled from its own server rather than taking the copy's word for it.
   */
  onCopyEdited?: (claim: BridgedCopyClaim, originalDocId: string) => void;
  /** Shared with the protocol bridge, which sends our users' interactions to the copy. */
  copyStore?: BridgedCopyStore;
}

export interface BulkUpsertResult {
  ok: boolean;
  error?: unknown;
}

export interface PublicContentStore {
  get(id: string): Promise<PublicContentDocument | null>;
  upsert(id: string, doc: Partial<PublicContentDocument>): Promise<void>;
  getMany?(ids: string[]): Promise<Map<string, PublicContentDocument | null>>;
  upsertMany?(entries: Array<{ id: string; doc: Partial<PublicContentDocument> }>): Promise<BulkUpsertResult[]>;
  updateScripted(id: string, script: string, params: Record<string, any>): Promise<void>;
  delete(id: string): Promise<void>;
  /** Write the whole document in place of what is stored, dropping fields it leaves out. */
  replace?(id: string, doc: PublicContentDocument): Promise<void>;
  deleteByAuthor(author: {
    canonicalId?: string;
    apUri?: string;
    did?: string;
    handle?: string;
  }, options?: { keepSearchableByPost?: boolean; keepHashtagged?: boolean }): Promise<void>;
  /** Remove every document of a standard.site publication. */
  deleteByPublication?(publicationUri: string): Promise<void>;
}

export type OpenSearchClient = PublicContentStore;

export class PublicContentBatchError extends Error {
  constructor(
    message: string,
    readonly failedIndex: number,
    readonly causeValue?: unknown,
  ) {
    super(message);
    this.name = 'PublicContentBatchError';
  }
}

export class PublicContentIndexWriter {
  constructor(
    private readonly osClient: PublicContentStore,
    private readonly aliasCache: SearchDocAliasCache,
    private readonly dedupService: SearchDedupService,
    private readonly bridged: BridgedCopyOptions = {},
    private readonly removals: RemovalMarkerStore = new InMemoryRemovalMarkerStore(),
  ) {}

  async onUpsert(event: SearchPublicUpsertV1): Promise<void> {
    if (event.upsertKind === 'partial') return;
    if (await this.applyRemoval(event)) return;
    await this.writeUpsert(event);
    // A removal read during the write found nothing to remove yet.
    await this.applyRemoval(event);
  }

  /** The author's removal of this version, if there was one. A version of unknown age counts as older. */
  private async removalOf(event: SearchPublicUpsertV1): Promise<RemovalMarker | null> {
    if (!event.ap || !event.author.apUri) return null;
    const marker = await this.removals.get(event.ap.objectUri, event.author.apUri);
    if (marker?.kind === 'hidden' && event.observedAt !== undefined && event.observedAt > marker.at) return null;
    return marker;
  }

  /**
   * Whether the author has removed this version. Then nothing of it may stay,
   * not even from an earlier attempt that stopped halfway.
   */
  private async applyRemoval(event: SearchPublicUpsertV1): Promise<boolean> {
    const marker = await this.removalOf(event);
    if (!marker) return false;
    const objectUri = event.ap!.objectUri;
    const actorUri = event.author.apUri!;
    await this.removeDocument({
      stableDocId: SearchDocIdStrategy.forRemoteAp(objectUri),
      deletedAt: new Date().toISOString(),
      removedAt: marker.at,
      ...(marker.kind === 'deleted'
        ? { reason: 'ap_tombstone', deleteMode: 'soft', apDeleter: actorUri }
        : { reason: 'visibility_narrowed', deleteMode: 'hard', apOwner: { objectUri, actorUri } }),
    });
    return true;
  }

  private async writeUpsert(event: SearchPublicUpsertV1): Promise<void> {
    const claim = detectBridgedCopy(event);
    if (claim) {
      await this.onBridgedCopy(event, claim);
      return;
    }

    const targetDocId = await this.dedupService.resolveStableDocId(event);
    const existingDoc = await this.osClient.get(targetDocId);

    if (event.hashtagOnly && existingDoc && !existingDoc.isDeleted && existingDoc.hashtagOnly !== true) {
      // Only the author's own edit takes a searchable post out of search.
      if (!event.searchWithdrawn) return;
      if (existingDoc.bridge?.standIn || !isSameObject(existingDoc, event)) {
        // Also written from the other network, so it can't be narrowed in
        // place: remove it, if it is this author's.
        if (event.ap && event.author.apUri) {
          await this.onDelete({
            stableDocId: event.stableDocId,
            reason: 'search_consent_revoked',
            deleteMode: 'hard',
            deletedAt: new Date().toISOString(),
            ...(event.observedAt !== undefined ? { removedAt: event.observedAt } : {}),
            apOwner: { objectUri: event.ap.objectUri, actorUri: event.author.apUri },
          });
        }
        return;
      }
    }

    // The original arrived where a bridged copy was standing in for it: the
    // original's own content replaces the copy's, and the copy stays linked.
    if (existingDoc?.bridge?.standIn && !existingDoc.isDeleted) {
      const doc = replacingStandIn(this.buildDocument(event, targetDocId, null), event);
      const origin = withIncomingCounts(ZERO_COUNTS, event.engagement);
      doc.bridge = { ...withoutStandIn(existingDoc.bridge), originEngagement: origin };
      doc.engagement = withCopyCounts(origin, doc.bridge);
      await this.osClient.upsert(targetDocId, doc);
      await this.publishAliases(event, targetDocId);
      return;
    }

    // An upsert for the object the document already holds (same at-uri or
    // same ActivityPub id) is an edit, not a duplicate from another protocol.
    const sameObject = !!existingDoc && isSameObject(existingDoc, event);
    // A deleted document stays deleted: a late or retried edit must not
    // bring it back.
    if (existingDoc && sameObject && existingDoc.isDeleted) {
      await this.publishAliases(event, targetDocId);
      return;
    }
    const heldSince = existingDoc?.sourceObservedAt ? Date.parse(existingDoc.sourceObservedAt) : undefined;
    if (existingDoc && sameObject && event.observedAt !== undefined && heldSince !== undefined && event.observedAt < heldSince) {
      // The document already holds a newer version.
      await this.publishAliases(event, targetDocId);
      return;
    }
    if (existingDoc && sameObject && !existingDoc.isDeleted && sameContent(existingDoc, event)) {
      if (event.authorSent === 'edit' && event.observedAt !== undefined && event.observedAt > (heldSince ?? 0)) {
        // Nothing to rewrite, but the author has said again that it is public:
        // a removal from before this edit must not take it out.
        await this.osClient.upsert(targetDocId, { sourceObservedAt: new Date(event.observedAt).toISOString() });
      }
      // A replay of what is already indexed: only heal the aliases, and take
      // any newer counts its origin states.
      if (hasCopies(existingDoc)) {
        // Bridged: the origin's new counts plus what each copy collected.
        const origin = withIncomingCounts(originCountsOf(existingDoc), event.engagement);
        const engagement = withCopyCounts(origin, existingDoc.bridge);
        if (!sameCounts(origin, originCountsOf(existingDoc)) || !sameCounts(engagement, existingDoc.engagement)) {
          await this.osClient.upsert(targetDocId, {
            engagement,
            bridge: { ...existingDoc.bridge, originEngagement: origin },
            indexedAt: new Date().toISOString(),
          });
        }
      } else {
        const engagement = changedEngagement(existingDoc.engagement, event.engagement);
        if (engagement) {
          await this.osClient.upsert(targetDocId, { engagement, indexedAt: new Date().toISOString() });
        }
      }
      await this.publishAliases(event, targetDocId);
      return;
    }
    if (existingDoc && !sameObject && existingDoc.sourceKind === 'remote' && event.sourceKind === 'remote') {
      const shouldMerge = await this.dedupService.shouldMergeRemoteDuplicate(existingDoc, event);
      if (!shouldMerge) {
        // A prior non-transactional bulk request may have persisted the document
        // while alias publication failed. Replay must heal those aliases even
        // when the duplicate itself does not require a document merge.
        await this.publishAliases(event, targetDocId);
        console.warn(`Skipping merge for remote duplicate after alias reconciliation: ${targetDocId}`);
        return;
      }
    }

    const doc = this.buildDocument(event, targetDocId, existingDoc, sameObject);
    if (existingDoc && hasCopies(existingDoc)) {
      // The stored engagement holds the copies' counts too: rebuild it from the origin's.
      const origin = withIncomingCounts(originCountsOf(existingDoc), event.engagement);
      doc.bridge = { ...existingDoc.bridge, originEngagement: origin };
      doc.engagement = withCopyCounts(origin, doc.bridge);
    }
    await this.osClient.upsert(targetDocId, doc);
    await this.publishAliases(event, targetDocId);
  }

  /**
   * Ordered bulk fast path used by OS4b.
   *
   * Fresh unique documents are grouped into `_bulk` requests. Existing IDs and
   * duplicate IDs stay sequential so merge/dedup semantics do not change.
   * OpenSearch bulk requests are non-transactional: when an item fails, later
   * items may still succeed. We therefore publish aliases for every successful
   * item before throwing the earliest source-index failure. Successful items
   * whose alias publication fails are healed by the sequential replay path,
   * including suffixes hidden behind an earlier source-index failure.
   */
  async onUpsertBatch(events: SearchPublicUpsertV1[]): Promise<void> {
    // A bridged copy can create or move the document another event in the same
    // batch writes to, which the existence lookup below cannot see. Such
    // batches are rare: write them in order.
    if (
      events.length <= 1 ||
      !this.osClient.getMany ||
      !this.osClient.upsertMany ||
      events.some((event) => detectBridgedCopy(event) !== null)
    ) {
      for (let i = 0; i < events.length; i++) {
        try {
          await this.onUpsert(events[i]!);
        } catch (error) {
          throw new PublicContentBatchError('Sequential upsert failed', i, error);
        }
      }
      return;
    }

    const targetIds: string[] = [];
    for (let i = 0; i < events.length; i++) {
      try {
        targetIds.push(await this.dedupService.resolveStableDocId(events[i]!));
      } catch (error) {
        throw new PublicContentBatchError('Stable document ID resolution failed', i, error);
      }
    }

    const counts = new Map<string, number>();
    for (const id of targetIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    const uniqueFreshCandidates = targetIds.filter((id) => counts.get(id) === 1);

    let existingById: Map<string, PublicContentDocument | null>;
    let removed: Array<RemovalMarker | null>;
    try {
      removed = await Promise.all(events.map((event) => this.removalOf(event)));
      existingById = await this.osClient.getMany(uniqueFreshCandidates);
    } catch (error) {
      throw new PublicContentBatchError('Bulk existence lookup failed', 0, error);
    }

    let i = 0;
    while (i < events.length) {
      const event = events[i]!;
      const targetId = targetIds[i]!;
      const mustStaySequential =
        event.upsertKind === 'partial' ||
        removed[i] ||
        detectBridgedCopy(event) !== null ||
        (counts.get(targetId) ?? 0) > 1 ||
        existingById.get(targetId) != null;

      if (mustStaySequential) {
        try {
          await this.onUpsert(event);
        } catch (error) {
          throw new PublicContentBatchError('Ordered fallback upsert failed', i, error);
        }
        i += 1;
        continue;
      }

      const start = i;
      const entries: Array<{ id: string; doc: Partial<PublicContentDocument> }> = [];
      while (i < events.length) {
        const candidate = events[i]!;
        const candidateId = targetIds[i]!;
        if (
          candidate.upsertKind === 'partial' ||
          removed[i] ||
          detectBridgedCopy(candidate) !== null ||
          (counts.get(candidateId) ?? 0) > 1 ||
          existingById.get(candidateId) != null
        ) break;
        entries.push({ id: candidateId, doc: this.buildDocument(candidate, candidateId, null) });
        i += 1;
      }

      let results: BulkUpsertResult[];
      try {
        results = await this.osClient.upsertMany(entries);
      } catch (error) {
        throw new PublicContentBatchError('OpenSearch bulk request failed', start, error);
      }
      if (results.length !== entries.length) {
        throw new PublicContentBatchError('OpenSearch bulk result cardinality mismatch', start);
      }

      let earliestFailure: PublicContentBatchError | null = null;
      for (let j = 0; j < entries.length; j++) {
        const sourceIndex = start + j;
        const result = results[j]!;
        if (!result.ok) {
          if (!earliestFailure) {
            earliestFailure = new PublicContentBatchError(
              'OpenSearch bulk item failed',
              sourceIndex,
              result.error,
            );
          }
          continue;
        }

        try {
          await this.publishAliases(events[sourceIndex]!, entries[j]!.id);
          await this.applyRemoval(events[sourceIndex]!);
        } catch (error) {
          if (!earliestFailure || sourceIndex < earliestFailure.failedIndex) {
            earliestFailure = new PublicContentBatchError(
              'Alias publication failed after bulk write',
              sourceIndex,
              error,
            );
          }
        }
      }

      if (earliestFailure) throw earliestFailure;
    }
  }

  async onPartialUpdate(event: SearchPublicPartialUpdateV1): Promise<void> {
    if (event.updateKind === 'engagement_delta' && event.deltas) {
      const script = `
        if (ctx._source.engagement == null) {
          ctx._source.engagement = ['likeCount': 0, 'repostCount': 0, 'replyCount': 0];
        }
        if (params.likeDelta != null) ctx._source.engagement.likeCount += params.likeDelta;
        if (params.repostDelta != null) ctx._source.engagement.repostCount += params.repostDelta;
        if (params.replyDelta != null) ctx._source.engagement.replyCount += params.replyDelta;
        // A bridged post's engagement is the origin's counts plus its copies': a delta is the
        // origin's, so its own part moves too, or the next delivery would rebuild without it.
        if (ctx._source.bridge != null && ctx._source.bridge.originEngagement != null) {
          def origin = ctx._source.bridge.originEngagement;
          if (params.likeDelta != null) origin.likeCount = (origin.likeCount == null ? 0 : origin.likeCount) + params.likeDelta;
          if (params.repostDelta != null) origin.repostCount = (origin.repostCount == null ? 0 : origin.repostCount) + params.repostDelta;
          if (params.replyDelta != null) origin.replyCount = (origin.replyCount == null ? 0 : origin.replyCount) + params.replyDelta;
        }
        ctx._source.indexedAt = params.indexedAt;
      `;

      await this.osClient.updateScripted(event.stableDocId, script, {
        likeDelta: event.deltas.likeCount,
        repostDelta: event.deltas.repostCount,
        replyDelta: event.deltas.replyCount,
        indexedAt: event.indexedAt,
      });
    } else if (event.partialFields) {
      const partialFields = { ...event.partialFields } as Partial<PublicContentDocument>;
      delete partialFields.embedding;
      delete partialFields.sparseEmbedding;
      delete partialFields.embeddingStatus;
      delete partialFields.embeddingUpdatedAt;
      await this.osClient.upsert(event.stableDocId, {
        ...partialFields,
        indexedAt: event.indexedAt,
      });
    }
  }

  async onDelete(event: SearchPublicDeleteV1): Promise<void> {
    await this.recordRemoval(event);
    await this.removeDocument(event);
  }

  /**
   * Noted before the document is looked at: a version being written meanwhile
   * then either is there to remove, or finds the note once written.
   */
  private async recordRemoval(event: SearchPublicDeleteV1): Promise<void> {
    if (event.apDeleter) {
      const objectUri = event.stableDocId.replace(/^ap:/, '');
      // Only an actor on the post's own server can be its author, and the
      // Delete of an account names no post.
      if (event.apDeleter === objectUri || !sameOrigin(event.apDeleter, objectUri)) return;
      await this.removals.record(objectUri, event.apDeleter, { kind: 'deleted', at: event.removedAt ?? 0 });
    } else if (event.apOwner && event.removedAt !== undefined) {
      const { objectUri, actorUri } = event.apOwner;
      if (!sameOrigin(actorUri, objectUri)) return;
      await this.removals.record(objectUri, actorUri, { kind: 'hidden', at: event.removedAt });
    }
  }

  private async removeDocument(event: SearchPublicDeleteV1): Promise<void> {
    const resolvedId = await this.resolveDeleteStableDocId(event.stableDocId);

    if (event.apOwner) {
      // An alias alone does not establish authority to remove another
      // author's indexed document, especially a cross-protocol stand-in.
      const existing = await this.osClient.get(resolvedId);
      if (existing?.ap?.objectUri !== event.apOwner.objectUri ||
          existing.author?.apUri !== event.apOwner.actorUri) return;
      // Since then the author has made it public again.
      if (event.removedAt !== undefined && existing.sourceObservedAt &&
          Date.parse(existing.sourceObservedAt) > event.removedAt) return;
    }

    // A bridged copy going away removes only that copy; the original stays.
    const copyUri = event.stableDocId.replace(/^(ap|at):/, '');
    if (event.apDeleter) {
      const existing = await this.osClient.get(resolvedId);
      if (existing) {
        const isThisPost = resolvedId === event.stableDocId || existing.ap?.objectUri === copyUri;
        // A bridged copy records no author of its own: its server is its owner.
        const allowed = isThisPost
          ? deleterOwns(event.apDeleter, existing, copyUri)
          : sameOrigin(event.apDeleter, copyUri);
        if (!allowed) return;
      }
    }
    if (resolvedId !== event.stableDocId) {
      const holder = await this.osClient.get(resolvedId);
      const copies = holder?.bridge?.copies ?? [];
      if (holder && copies.some((copy) => copy.uri === copyUri)) {
        const remaining = copies.filter((copy) => copy.uri !== copyUri);
        const originalRef = originalRefOfDocId(resolvedId);
        if (this.bridged.copyStore && originalRef) await this.bridged.copyStore.removeCopy(originalRef, copyUri);
        if (holder.bridge?.standIn && remaining.length === 0) {
          if (event.deleteMode === 'hard') await this.osClient.delete(resolvedId);
          else await this.writeTombstone(resolvedId, holder);
        } else {
          const bridge = { ...holder.bridge, copies: remaining, originEngagement: originCountsOf(holder) };
          await this.osClient.upsert(resolvedId, {
            bridge,
            engagement: withCopyCounts(bridge.originEngagement, bridge),
            indexedAt: new Date().toISOString(),
          });
        }
        // Point the copy's alias back at its own (empty) id, so a replayed or
        // retried delete of the same copy finds nothing and leaves the original.
        await this.publishCopyAlias(
          { protocol: event.stableDocId.startsWith('at:') ? 'at' : 'ap', uri: copyUri },
          event.stableDocId,
        );
        return;
      }
    }

    if (event.deleteMode === 'hard') {
      await this.osClient.delete(resolvedId);
    } else {
      const existingDoc = await this.osClient.get(resolvedId);
      if (existingDoc) await this.writeTombstone(resolvedId, existingDoc);
    }
  }

  /**
   * A deleted post keeps only what stops a late or replayed copy of it from
   * coming back (its ids, author and bridged copies' ids), not its text, tags
   * or media, so a
   * deletion frees its storage and its words are no longer held.
   */
  private async writeTombstone(id: string, doc: PublicContentDocument): Promise<void> {
    const tombstone = tombstoneOf(doc, new Date().toISOString());
    if (this.osClient.replace) await this.osClient.replace(id, tombstone);
    else await this.osClient.upsert(id, { isDeleted: true, indexedAt: tombstone.indexedAt });
  }

  async onDeleteByPublication(event: { publicationUri: string }): Promise<void> {
    await this.osClient.deleteByPublication?.(event.publicationUri);
  }

  async onDeleteByAuthor(event: SearchPublicDeleteByAuthorV1): Promise<void> {
    await this.osClient.deleteByAuthor(event.author, {
      keepSearchableByPost: event.keepSearchableByPost === true,
      keepHashtagged: event.keepHashtagged === true,
    });
  }

  /**
   * A bridge's copy of content that lives on the other network. It is never
   * indexed as a post of its own: it becomes an alias of the original's
   * document, or stands in for the original until that arrives.
   */
  private async onBridgedCopy(event: SearchPublicUpsertV1, claim: BridgedCopyClaim): Promise<void> {
    const copy: CopyEntry = {
      protocol: claim.copy.protocol,
      uri: claim.copy.uri,
      ...(claim.copy.protocol === 'at' && event.at?.cid ? { cid: event.at.cid } : {}),
      ...countFields(event.engagement),
    };
    let originalDocId = originalDocIdOf(claim);
    if (!originalDocId && !claim.verified && this.bridged.locator) {
      originalDocId = (await this.bridged.locator.locate(claim))?.docId ?? null;
    }

    if (!originalDocId) {
      // Not traced to its original (yet): keep it under its own id, marked as
      // a bridged stand-in, rather than lose it or show it as native.
      const ownId = event.stableDocId;
      const existing = await this.osClient.get(ownId);
      if (existing?.isDeleted) {
        await this.publishAliases(event, ownId);
        return;
      }
      const doc = this.buildDocument(event, ownId, existing, !!existing && isSameObject(existing, event));
      doc.bridge = {
        ...existing?.bridge,
        standIn: true,
        copies: addCopy(existing?.bridge?.copies, copy),
        ...(claim.original.protocol === 'ap' ? { originalUrl: claim.original.url } : {}),
      };
      await this.osClient.upsert(ownId, doc);
      await this.publishAliases(event, ownId);
      return;
    }

    // The original may itself be merged into another document (our own users' posts).
    const targetDocId = await this.resolveDeleteStableDocId(originalDocId);
    const existing = await this.osClient.get(targetDocId);
    // An earlier delivery that could not be traced left the copy under its own id.
    await this.dropUntracedStandIn(event.stableDocId, copy, targetDocId);

    const originalRef = originalRefOfDocId(originalDocId);
    if (this.bridged.copyStore && originalRef) {
      await this.bridged.copyStore.setCopy(originalRef, copy);
      if (claim.original.protocol === 'at') {
        await this.bridged.copyStore.markAccountBridged({ protocol: 'at', id: claim.original.did });
      }
    }

    if (existing && !existing.bridge?.standIn) {
      // The original is indexed: remember the copy and add what it collected to the counts.
      const previousCopy = existing.bridge?.copies?.find((entry) => entry.uri === copy.uri);
      if (
        copy.protocol === 'at'
        && event.upsertKind === 'full'
        && previousCopy?.cid
        && copy.cid
        && previousCopy.cid !== copy.cid
      ) {
        this.bridged.onCopyEdited?.(claim, originalDocId);
      }
      const origin = originCountsOf(existing);
      const bridge = { ...existing.bridge, copies: addCopy(existing.bridge?.copies, copy), originEngagement: origin };
      const engagement = withCopyCounts(origin, bridge);
      if (
        JSON.stringify(bridge.copies) !== JSON.stringify(existing.bridge?.copies ?? []) ||
        !sameCounts(engagement, existing.engagement) ||
        !existing.bridge?.originEngagement
      ) {
        await this.osClient.upsert(targetDocId, { bridge, engagement, indexedAt: new Date().toISOString() });
      }
      await this.publishCopyAlias(copy, targetDocId);
      return;
    }
    if (existing?.isDeleted) {
      await this.publishCopyAlias(copy, targetDocId);
      return;
    }

    // The copy came first: it stands in, under the original's id, until the
    // original arrives from its own server and replaces it.
    const doc = this.buildDocument(event, targetDocId, null);
    delete doc.ap;
    delete doc.at;
    doc.protocolPresence = [claim.original.protocol];
    if (claim.original.protocol === 'at') {
      doc.at = { uri: claim.original.uri, did: claim.original.did };
      doc.author = { did: claim.original.did };
    } else {
      doc.author = { ...event.author };
    }
    doc.bridge = {
      ...existing?.bridge,
      standIn: true,
      copies: addCopy(existing?.bridge?.copies, copy),
      originEngagement: ZERO_COUNTS,
    };
    doc.engagement = withCopyCounts(ZERO_COUNTS, doc.bridge);
    await this.osClient.upsert(targetDocId, doc);
    await this.publishCopyAlias(copy, targetDocId);
    if (!existing) this.bridged.onStandIn?.(claim, targetDocId);
  }

  /**
   * Remove the stand-in an untraced copy left under its own id, once the copy
   * is traced to its original. A traced copy's alias points at the original, so
   * it costs one alias read; only a copy with no such alias yet costs a search
   * request.
   */
  private async dropUntracedStandIn(
    ownId: string,
    copy: { protocol: 'ap' | 'at'; uri: string },
    targetDocId: string,
  ): Promise<void> {
    if (ownId === targetDocId) return;
    const aliased =
      copy.protocol === 'ap' ? await this.aliasCache.getByApUri(copy.uri) : await this.aliasCache.getByAtUri(copy.uri);
    if (aliased && aliased !== ownId) return;
    const stray = await this.osClient.get(ownId);
    if (stray?.bridge?.standIn && (stray.bridge.copies ?? []).every((entry) => entry.uri === copy.uri)) {
      await this.osClient.delete(ownId);
    }
  }

  private async publishCopyAlias(copy: CopyEntry, targetDocId: string): Promise<void> {
    if (copy.protocol === 'ap') await this.aliasCache.setApUri(copy.uri, targetDocId);
    else await this.aliasCache.setAtUri(copy.uri, targetDocId);
  }

  private buildDocument(
    event: SearchPublicUpsertV1,
    targetDocId: string,
    existingDoc: PublicContentDocument | null,
    sameObject = false,
  ): Partial<PublicContentDocument> {
    const doc: Partial<PublicContentDocument> = existingDoc
      ? { ...existingDoc }
      : {
          stableDocId: targetDocId,
          canonicalContentId: event.canonicalContentId,
          protocolPresence: [],
          sourceKind: event.sourceKind,
          author: event.author,
          text: event.content.text,
          ...(foldedText(event.content.text) ? { searchText: foldedText(event.content.text)! } : {}),
          createdAt: event.content.createdAt,
          langs: event.content.langs,
          tags: event.content.tags,
          emojis: event.content.emojis,
          replyToStableId: event.relations?.replyToStableId,
          quoteOfStableId: event.relations?.quoteOfStableId,
          hasMedia: event.media?.hasMedia || false,
          mediaCount: event.media?.mediaCount || 0,
          ...(event.media?.items?.length ? { mediaItems: event.media.items } : {}),
          ...articleFields(event),
          isDeleted: false,
          indexedAt: new Date().toISOString(),
        };

    if (existingDoc && sameObject) {
      // An edit replaces what the author can change; first-seen time,
      // engagement and protocol presence stay.
      const folded = foldedText(event.content.text);
      if (folded || doc.searchText) doc.searchText = folded;
      doc.text = event.content.text;
      doc.langs = event.content.langs;
      doc.tags = event.content.tags;
      doc.emojis = event.content.emojis;
      doc.replyToStableId = event.relations?.replyToStableId;
      doc.quoteOfStableId = event.relations?.quoteOfStableId;
      delete doc.contentKind;
      delete doc.title;
      delete doc.summary;
      delete doc.url;
      delete doc.publicationUri;
      Object.assign(doc, articleFields(event));
      doc.updatedAt = new Date().toISOString();
      doc.indexedAt = doc.updatedAt;
    }

    delete doc.embedding;
    delete doc.sparseEmbedding;
    delete doc.embeddingStatus;
    delete doc.embeddingUpdatedAt;

    if (!doc.protocolPresence) doc.protocolPresence = [];
    if (!doc.protocolPresence.includes(event.protocolSource)) doc.protocolPresence.push(event.protocolSource);
    // An edit can change a post's media; the newest upsert wins.
    if (existingDoc && event.media) {
      doc.hasMedia = event.media.hasMedia;
      doc.mediaCount = event.media.mediaCount;
      // OpenSearch merges partial documents; omission does not remove a field.
      // An explicit empty array clears previously indexed attachments.
      doc.mediaItems = event.media.items ?? [];
    }
    // Written even when false: an edit can take the post's own choice back.
    if (event.searchableByPost !== undefined) doc.searchableByPost = event.searchableByPost;
    // Always written: a post whose author joins search must lose the mark.
    doc.hashtagOnly = event.hashtagOnly === true;
    if (event.authorSent && event.observedAt !== undefined) {
      doc.sourceObservedAt = new Date(event.observedAt).toISOString();
    }
    if (event.ap) doc.ap = { ...doc.ap, ...event.ap };
    if (event.at) doc.at = { ...doc.at, ...event.at };
    if (!existingDoc) {
      doc.engagement = { likeCount: 0, repostCount: 0, replyCount: 0 };
    }
    // The origin's own counts replace ours, count by count.
    if (event.engagement) {
      const current = doc.engagement ?? { likeCount: 0, repostCount: 0, replyCount: 0 };
      doc.engagement = {
        likeCount: event.engagement.likeCount ?? current.likeCount,
        repostCount: event.engagement.repostCount ?? current.repostCount,
        replyCount: event.engagement.replyCount ?? current.replyCount,
      };
    }
    return doc;
  }

  private async publishAliases(event: SearchPublicUpsertV1, targetDocId: string): Promise<void> {
    if (event.canonicalContentId) await this.aliasCache.setCanonicalId(event.canonicalContentId, targetDocId);
    // A document filed under its own address needs no alias: that id is what a lookup falls back to. Nearly every post
    // in search is one of these, and an entry for each, kept for good, filled Redis.
    const { ap, at } = event;
    if (ap?.objectUri && targetDocId !== SearchDocIdStrategy.forRemoteAp(ap.objectUri)) {
      await this.aliasCache.setApUri(ap.objectUri, targetDocId);
    }
    if (at?.uri && targetDocId !== SearchDocIdStrategy.forRemoteAt(at.uri)) {
      await this.aliasCache.setAtUri(at.uri, targetDocId);
    }
  }

  private async resolveDeleteStableDocId(stableDocId: string): Promise<string> {
    if (stableDocId.startsWith('ap:')) {
      const resolved = await this.aliasCache.getByApUri(stableDocId.slice(3));
      if (resolved) return resolved;
    } else if (stableDocId.startsWith('at:')) {
      const resolved = await this.aliasCache.getByAtUri(stableDocId.slice(3));
      if (resolved) return resolved;
    }
    return stableDocId;
  }
}

/**
 * Whether an upsert is the author editing the object the document holds.
 * For ATProto the at-uri names the repo whose signature the commit carried.
 * For ActivityPub the object must still belong to the same author, on the
 * author's own host, so a server can't rewrite another server's post by
 * reusing its id.
 */
function isSameObject(existing: PublicContentDocument, event: SearchPublicUpsertV1): boolean {
  // A document both protocols wrote (a local post published on both) keeps
  // its first text: the two copies differ in length and markup, and letting
  // each delivery overwrite the other would make it flip back and forth.
  const presence = existing.protocolPresence ?? [];
  if (presence.length !== 1 || presence[0] !== event.protocolSource) return false;
  if (event.at?.uri && existing.at?.uri === event.at.uri) {
    return !!event.at.did && existing.at.did === event.at.did && event.at.uri.startsWith(`at://${event.at.did}/`);
  }
  if (event.ap?.objectUri && existing.ap?.objectUri === event.ap.objectUri) {
    const author = event.author.apUri;
    if (!author || existing.author.apUri !== author) return false;
    return sameHost(event.ap.objectUri, author);
  }
  return false;
}

function sameHost(a: string, b: string): boolean {
  try {
    return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();
  } catch {
    return false;
  }
}

function articleFields(event: SearchPublicUpsertV1): Partial<PublicContentDocument> {
  const c = event.content;
  return {
    ...(c.kind ? { contentKind: c.kind } : {}),
    ...(c.sourceSafety ? { sourceSafety: c.sourceSafety } : {}),
    ...(c.title ? { title: c.title } : {}),
    ...(c.summary ? { summary: c.summary } : {}),
    ...(c.url ? { url: c.url } : {}),
    ...(c.publicationUri ? { publicationUri: c.publicationUri } : {}),
  };
}

/** True when an upsert carries nothing the indexed document lacks. */
/** The counts after taking the origin's, or null when nothing changes. */
function changedEngagement(
  current: PublicContentDocument['engagement'] | undefined,
  incoming: SearchPublicUpsertV1['engagement'],
): PublicContentDocument['engagement'] | null {
  if (!incoming) return null;
  const base = current ?? { likeCount: 0, repostCount: 0, replyCount: 0 };
  const next = {
    likeCount: incoming.likeCount ?? base.likeCount,
    repostCount: incoming.repostCount ?? base.repostCount,
    replyCount: incoming.replyCount ?? base.replyCount,
  };
  return next.likeCount === base.likeCount && next.repostCount === base.repostCount && next.replyCount === base.replyCount
    ? null
    : next;
}

function sameContent(existing: PublicContentDocument, event: SearchPublicUpsertV1): boolean {
  const c = event.content;
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return existing.text === c.text &&
    same(existing.contentKind, c.kind) &&
    (c.sourceSafety === undefined || same(existing.sourceSafety, c.sourceSafety)) &&
    (event.searchableByPost === undefined || (existing.searchableByPost === true) === event.searchableByPost) &&
    (existing.hashtagOnly === true) === (event.hashtagOnly === true) &&
    (event.at?.cid === undefined || existing.at?.cid === event.at.cid) &&
    same(existing.title, c.title) &&
    same(existing.summary, c.summary) &&
    same(existing.url, c.url) &&
    same(existing.publicationUri, c.publicationUri) &&
    same(existing.tags, c.tags) &&
    same(existing.langs, c.langs) &&
    same(existing.replyToStableId, event.relations?.replyToStableId) &&
    same(existing.quoteOfStableId, event.relations?.quoteOfStableId) &&
    (!event.media || (existing.hasMedia === event.media.hasMedia && existing.mediaCount === event.media.mediaCount && same(existing.mediaItems ?? [], event.media.items ?? [])));
}

/** The text after Unicode NFKC when that changes it, else null. */
function foldedText(text: string): string | null {
  const folded = text.normalize('NFKC');
  return folded === text ? null : folded;
}

type CopyEntry = NonNullable<NonNullable<PublicContentDocument['bridge']>['copies']>[number];
type Counts = { likeCount: number; repostCount: number; replyCount: number };

const ZERO_COUNTS: Counts = { likeCount: 0, repostCount: 0, replyCount: 0 };

function addCopy(copies: CopyEntry[] | undefined, copy: CopyEntry): CopyEntry[] {
  const list = copies ?? [];
  const index = list.findIndex((existing) => existing.uri === copy.uri);
  if (index === -1) return [...list, copy];
  // An edited copy has a new CID, which a repost must name; newer counts replace older ones. A
  // delivery that states no counts keeps the last ones read.
  const merged: CopyEntry = { ...list[index]!, ...copy };
  return JSON.stringify(merged) === JSON.stringify(list[index]) ? list : list.map((entry, i) => (i === index ? merged : entry));
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The counts a delivery states, as fields of a copy entry (absent when it states none). */
function countFields(engagement: SearchPublicUpsertV1['engagement']): Partial<Counts> {
  if (!engagement) return {};
  return {
    ...(engagement.likeCount !== undefined ? { likeCount: count(engagement.likeCount) } : {}),
    ...(engagement.repostCount !== undefined ? { repostCount: count(engagement.repostCount) } : {}),
    ...(engagement.replyCount !== undefined ? { replyCount: count(engagement.replyCount) } : {}),
  };
}

function hasCopies(doc: PublicContentDocument): boolean {
  return (doc.bridge?.copies?.length ?? 0) > 0 || !!doc.bridge?.originEngagement;
}

/**
 * The origin server's own counts for a document. Until a copy's counts were first added, the
 * document's engagement is the origin's.
 */
function originCountsOf(doc: PublicContentDocument): Counts {
  const source = doc.bridge?.originEngagement ?? doc.engagement;
  return {
    likeCount: count(source?.likeCount),
    repostCount: count(source?.repostCount),
    replyCount: count(source?.replyCount),
  };
}

function withIncomingCounts(base: Counts, incoming: SearchPublicUpsertV1['engagement']): Counts {
  return { ...base, ...countFields(incoming) };
}

/**
 * Shown counts: the origin's, plus the likes and reposts each copy collected from people on the
 * other network, whom the origin never hears of. Replies are posts of their own and keep the
 * origin's count, except while a copy stands in and the origin is not read yet.
 */
function withCopyCounts(origin: Counts, bridge: PublicContentDocument['bridge'] | undefined): Counts {
  const copies = bridge?.copies ?? [];
  return {
    likeCount: origin.likeCount + copies.reduce((sum, copy) => sum + count(copy.likeCount), 0),
    repostCount: origin.repostCount + copies.reduce((sum, copy) => sum + count(copy.repostCount), 0),
    replyCount: bridge?.standIn
      ? Math.max(origin.replyCount, ...copies.map((copy) => count(copy.replyCount)))
      : origin.replyCount,
  };
}

function sameCounts(a: Partial<Counts> | undefined, b: Partial<Counts> | undefined): boolean {
  return count(a?.likeCount) === count(b?.likeCount) &&
    count(a?.repostCount) === count(b?.repostCount) &&
    count(a?.replyCount) === count(b?.replyCount);
}

function withoutStandIn(bridge: PublicContentDocument['bridge']): PublicContentDocument['bridge'] {
  const { standIn: _standIn, originalUrl: _originalUrl, ...rest } = bridge ?? {};
  return { ...rest, standIn: false };
}

/**
 * The store merges a written document into the stored one field by field, so
 * the original replacing a stand-in clears every field the copy set and the
 * original leaves out, the author included.
 */
function replacingStandIn(
  doc: Partial<PublicContentDocument>,
  event: SearchPublicUpsertV1,
): Partial<PublicContentDocument> {
  const cleared = doc as Record<string, unknown>;
  for (const key of [
    'contentKind', 'title', 'summary', 'url', 'publicationUri', 'langs', 'tags', 'emojis', 'searchText',
    'replyToStableId', 'quoteOfStableId', 'canonicalContentId',
  ]) {
    if (cleared[key] === undefined) cleared[key] = null;
  }
  cleared['mediaItems'] = event.media?.items ?? [];
  cleared['sourceSafety'] = event.content.sourceSafety ?? null;
  cleared['author'] = {
    canonicalId: event.author.canonicalId ?? null,
    apUri: event.author.apUri ?? null,
    did: event.author.did ?? null,
    handle: event.author.handle ?? null,
  };
  return doc;
}

/** The parts of a deleted document a tombstone keeps. */
export function tombstoneOf(doc: PublicContentDocument, indexedAt: string): PublicContentDocument {
  const author: PublicContentDocument['author'] = {};
  if (doc.author?.canonicalId) author.canonicalId = doc.author.canonicalId;
  if (doc.author?.apUri) author.apUri = doc.author.apUri;
  if (doc.author?.did) author.did = doc.author.did;
  return {
    stableDocId: doc.stableDocId,
    ...(doc.canonicalContentId ? { canonicalContentId: doc.canonicalContentId } : {}),
    protocolPresence: doc.protocolPresence ?? [],
    sourceKind: doc.sourceKind,
    ...(doc.ap ? { ap: doc.ap } : {}),
    ...(doc.at ? { at: doc.at } : {}),
    ...(doc.publicationUri ? { publicationUri: doc.publicationUri } : {}),
    // Bridged copies still route their own deletes here through their aliases.
    ...(doc.bridge?.copies?.length || doc.bridge?.standIn
      ? {
          bridge: {
            ...(doc.bridge.copies?.length
              ? { copies: doc.bridge.copies.map((copy) => ({ protocol: copy.protocol, uri: copy.uri })) }
              : {}),
            ...(doc.bridge.standIn ? { standIn: true } : {}),
          },
        }
      : {}),
    author,
    // An author's later account-search opt-out spares these, as before the delete.
    ...(doc.searchableByPost === true ? { searchableByPost: true } : {}),
    ...(doc.hashtagOnly === true ? { hashtagOnly: true } : {}),
    text: '',
    createdAt: doc.createdAt,
    hasMedia: false,
    mediaCount: 0,
    isDeleted: true,
    indexedAt,
  };
}

function originOf(uri: string | undefined): string | null {
  if (!uri) return null;
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

function sameOrigin(a: string | undefined, b: string | undefined): boolean {
  const left = originOf(a);
  return left !== null && left === originOf(b);
}

/**
 * Whether an ActivityPub Delete's sender may remove this document: it wrote
 * the post, or the document names no ActivityPub author and the sender is on
 * the post's own server (the rule Mastodon applies to Deletes).
 */
export function deleterOwns(deleter: string, doc: PublicContentDocument, objectUri: string): boolean {
  const author = doc.author?.apUri;
  if (author) return author === deleter;
  return sameOrigin(deleter, doc.ap?.objectUri ?? objectUri);
}
