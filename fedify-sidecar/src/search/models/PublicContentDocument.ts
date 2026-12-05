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
  contentKind?: 'post' | 'article';
  title?: string;
  summary?: string;
  url?: string;
  publicationUri?: string;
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

  isDeleted: boolean;
  indexedAt: string;
}
