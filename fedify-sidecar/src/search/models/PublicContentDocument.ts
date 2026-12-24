import type { PublicContentSafety } from './PublicContentSafety.js';
import type { PublicContentMediaItem } from './PublicContentMedia.js';

/**
 * V6.5 Phase 5.5: Unified OpenSearch Read Stack
 *
 * OpenSearch Document Model for the unified public-content-v1 index.
 */

export interface PublicContentDocument {
  stableDocId: string;                // canonicalContentId for local content
  canonicalContentId?: string;

  protocolPresence: Array<'ap' | 'at'>;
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
    displayName?: string;
  };

  text: string;                       // normalized plaintext
  /** text after Unicode NFKC, where that differs; for matching only. */
  searchText?: string | null;
  contentKind?: 'post' | 'article';
  title?: string;
  summary?: string;
  url?: string;
  publicationUri?: string;
  /** Source-authored warning/labels, not a viewer moderation decision. */
  sourceSafety?: PublicContentSafety;
  textRaw?: string;                   // optional for debugging only
  createdAt: string;
  updatedAt?: string;
  langs?: string[];
  tags?: string[];
  emojis?: string[];

  replyToStableId?: string;
  quoteOfStableId?: string;

  hasMedia: boolean;
  mediaCount: number;
  /** Media sources (not delivery links); see PublicContentMedia.ts. */
  mediaItems?: PublicContentMediaItem[];

  engagement?: {
    likeCount?: number;
    repostCount?: number;
    replyCount?: number;
  };

  ranking?: {
    recencyBucket?: string;
    localAffinityScore?: number;
    graphAffinityScore?: number;
    qualityScore?: number;
  };

  embedding?: number[];               // semantic vector
  sparseEmbedding?: {
    indices: number[];
    values: number[];
  };
  embeddingStatus?: 'pending' | 'complete' | 'failed';
  embeddingUpdatedAt?: string;

  /**
   * Bridged copies of this content (Bridgy Fed) on the other network. They
   * are never shown as posts of their own: they are where our users'
   * interactions go on that network. standIn marks a document holding a
   * copy's content until the original arrives from its own server.
   */
  bridge?: PublicContentBridge;

  /** Searchable by the post's own searchableBy: stays when its author turns account search off. */
  searchableByPost?: boolean;

  /**
   * Its author is out of search, so only a lookup by hashtag may return it.
   * Every other query must leave it out (search/queries/HashtagOnlyPosts.ts).
   */
  hashtagOnly?: boolean;

  /** ActivityPub: when the author sent the version held here. An older version or removal does not apply. */
  sourceObservedAt?: string;

  isDeleted: boolean;
  indexedAt: string;
}

export interface PublicContentBridge {
  /**
   * cid: an ATProto copy's current CID, which a repost or like of it must name.
   * likeCount, repostCount, replyCount: the copy's own counts on its network, as last read.
   */
  copies?: Array<{
    protocol: 'ap' | 'at';
    uri: string;
    cid?: string;
    likeCount?: number;
    repostCount?: number;
    replyCount?: number;
  }>;
  /**
   * The origin server's own counts. With copies, `engagement` shows these plus the likes and
   * reposts each copy collected on the other network (design pick 3, "origin plus copy totals").
   */
  originEngagement?: { likeCount?: number; repostCount?: number; replyCount?: number };
  standIn?: boolean;
  /** For a stand-in the bridge could not trace yet: the original's web address. */
  originalUrl?: string;
}
