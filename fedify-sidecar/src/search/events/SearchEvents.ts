import type { PublicContentSafety } from '../models/PublicContentSafety.js';
import type { PublicContentMediaItem } from '../models/PublicContentMedia.js';
/**
 * V6.5 Phase 5.25: Unified Public Indexing Addendum
 *
 * Event contracts for the search indexing pipeline.
 */

import type { PublicSearchConsentSource } from "../../utils/searchConsent.js";

/**
 * search.public.upsert.v1
 *
 * Emitted by protocol-specific projectors (ApSearchProjector, AtSearchProjector)
 * to request an upsert into the unified OpenSearch index.
 */
export interface SearchPublicUpsertV1 {
  upsertKind: 'full' | 'partial';
  stableDocId: string;
  canonicalContentId?: string;

  protocolSource: 'ap' | 'at';
  sourceKind: 'local' | 'remote';

  ap?: {
    objectUri: string;
    activityUri?: string;
  };

  at?: {
    uri: string;
    cid?: string;
    did: string;
  };

  author: {
    canonicalId?: string;
    apUri?: string;
    did?: string;
    handle?: string;
  };

  content: {
    text: string;
    createdAt: string;
    langs?: string[];
    tags?: string[];
    emojis?: string[];
    /** 'article' for long-form documents (standard.site); posts leave it out. */
    kind?: 'post' | 'article';
    title?: string;
    summary?: string;
    sourceSafety?: PublicContentSafety;
    /** Public web address of the document, when known. */
    url?: string;
    /** at-uri of the standard.site publication the document belongs to. */
    publicationUri?: string;
  };

  /** ActivityPub: epoch ms this version was sent, on the same clock as its removals (removedAt). */
  observedAt?: number;
  /** ActivityPub: sent by its own author, so observedAt dates this version of the post. */
  authorSent?: 'create' | 'edit';

  /** The post itself says it is searchable, whatever its author's account says (FEP-268d). */
  searchableByPost?: boolean;

  /** Its author is out of search: the post may be found by its hashtags and nothing else. */
  hashtagOnly?: boolean;
  /**
   * With hashtagOnly: the author's own edit says so. Without it, a searchable
   * document is left as it is, because a relayed or replayed copy is no withdrawal.
   */
  searchWithdrawn?: boolean;

  relations?: {
    replyToStableId?: string;
    quoteOfStableId?: string;
  };

  /** What a bridge wrote into the record about the content's origin (Bridgy Fed's bridgyOriginalUrl). */
  bridge?: {
    originalUrl?: string;
  };

  /**
   * Counts as the post's own server states them (ActivityPub `likes`,
   * `shares`, `replies` totalItems). Each given count replaces the stored
   * one; counts left out are kept.
   */
  engagement?: {
    likeCount?: number;
    repostCount?: number;
    replyCount?: number;
  };

  media?: {
    hasMedia: boolean;
    mediaCount: number;
    items?: PublicContentMediaItem[];
  };

  indexedAt: string;
}

/**
 * search.public.partial_update.v1
 *
 * Emitted for engagement counters, author patches, etc.
 */
export interface SearchPublicPartialUpdateV1 {
  stableDocId: string;
  updateKind: 'engagement_delta' | 'author_patch' | 'protocol_alias_patch';
  deltas?: {
    likeCount?: number;
    repostCount?: number;
    replyCount?: number;
  };
  partialFields?: Record<string, unknown>;
  indexedAt: string;
}

/**
 * search.public.delete.v1
 *
 * Emitted by protocol-specific projectors when content is deleted or tombstoned.
 */
export interface SearchPublicDeleteV1 {
  stableDocId: string;
  /** Exact AP ownership guard for a consent-withdrawing edit. */
  apOwner?: { objectUri: string; actorUri: string };
  /**
   * The actor that sent an ActivityPub Delete. The writer removes the document
   * only when this actor wrote it (or, for a bridged copy, when the actor is on
   * the copy's own server), so nobody can hide someone else's post.
   */
  apDeleter?: string;
  reason:
    | 'ap_tombstone'
    | 'at_delete'
    | 'moderation'
    | 'account_deactivated'
    | 'search_consent_revoked'
    | 'visibility_narrowed';
  deleteMode: 'soft' | 'hard';
  deletedAt: string;
  /**
   * With apOwner or apDeleter: epoch ms the author removed it, on the same clock
   * as observedAt. Versions up to then stay out, even when read later.
   */
  removedAt?: number;
}

/**
 * search.public.delete-by-publication.v1
 *
 * A standard.site publication was deleted or opted out of discovery:
 * remove its documents.
 */
export interface SearchPublicDeleteByPublicationV1 {
  publicationUri: string;
  deletedAt: string;
}

export interface SearchPublicDeleteByAuthorV1 {
  author: {
    canonicalId?: string;
    apUri?: string;
    did?: string;
    handle?: string;
  };
  /** Keep the posts whose own searchableBy made them searchable. */
  keepSearchableByPost?: boolean;
  /** Keep the posts with hashtags too, to be found by those only. */
  keepHashtagged?: boolean;
  reason: 'search_consent_revoked' | 'account_deactivated' | 'moderation';
  deleteMode: 'soft' | 'hard';
  deletedAt: string;
}

/**
 * search.author.upsert.v1
 */
export interface SearchAuthorUpsertV1 {
  stableAuthorId: string;
  canonicalAccountId?: string;
  protocolSource: 'ap' | 'at';
  sourceKind: 'local' | 'remote';
  apUri?: string;
  did?: string;
  handle?: string;
  displayName?: string;
  summaryText?: string;
  labels?: string[];
  langs?: string[];
  searchConsent?: {
    publicSearchable: boolean;
    explicitlySet: boolean;
    source: Exclude<PublicSearchConsentSource, "object_searchableBy">;
    searchableBy?: string[];
    indexable?: boolean | null;
  };
  updatedAt: string;
}

/**
 * search.author.delete.v1
 */
export interface SearchAuthorDeleteV1 {
  stableAuthorId: string;
  reason: 'ap_tombstone' | 'at_delete' | 'moderation' | 'account_deactivated' | 'search_consent_revoked';
  deleteMode: 'soft' | 'hard';
  deletedAt: string;
}
