/**
 * V6.5 Phase 5: AT Social Repo Events
 *
 * Defines the canonical events and AT repo operations for social actions
 * (follow, like, repost).
 */

import type { CanonicalPost } from '../projection/AtProjectionPolicy.js';
import type { AtRecordLocator, AtRepoBridgeMetadata } from './AtRepoEvents.js';
import type { CanonicalCustomEmoji } from '../../protocol-bridge/canonical/CanonicalContent.js';

export interface CanonicalIdentity {
  id: string;
  atprotoDid?: string | null;
}

// ---------------------------------------------------------------------------
// Canonical Social Entities
// ---------------------------------------------------------------------------

export interface CanonicalFollow {
  id: string;
  followerId: string;
  followedId: string;
  createdAt: string;
}

/**
 * An ATProto block (app.bsky.graph.block): the blocker's repo holds a public
 * record naming the blocked account's DID. Unlike an ActivityPub Block it does
 * not touch follows; it only stops interactions between the two accounts.
 */
export interface CanonicalBlock {
  id: string;
  blockerId: string;
  subjectDid: string;
  createdAt: string;
}

/**
 * An ATProto block-list subscription (app.bsky.graph.listblock): the
 * subscriber's repo holds a public record naming the at:// URI of a moderation
 * list (app.bsky.graph.list, purpose modlist); every member of that list is
 * blocked by the subscriber, the list owner excepted.
 */
export interface CanonicalListBlock {
  id: string;
  subscriberId: string;
  listUri: string;
  createdAt: string;
}

export interface CanonicalLike {
  id: string;
  actorId: string;
  postId: string;
  createdAt: string;
}

export interface CanonicalRepost {
  id: string;
  actorId: string;
  postId: string;
  createdAt: string;
}

export interface CanonicalEmojiReaction {
  id: string;
  actorId: string;
  postId: string;
  content: string;
  emoji?: CanonicalCustomEmoji | null;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Canonical Social Events
// ---------------------------------------------------------------------------

export interface CoreFollowCreatedV1 {
  follow: CanonicalFollow;
  follower: CanonicalIdentity;
  followed: CanonicalIdentity;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CoreFollowDeletedV1 {
  canonicalFollowId: string;
  followerCanonicalId: string;
  followedCanonicalId: string;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

export interface CoreBlockCreatedV1 {
  block: CanonicalBlock;
  blocker: CanonicalIdentity;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CoreBlockDeletedV1 {
  canonicalBlockId: string;
  blockerCanonicalId: string;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

export interface CoreListBlockCreatedV1 {
  listBlock: CanonicalListBlock;
  subscriber: CanonicalIdentity;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CoreListBlockDeletedV1 {
  canonicalListBlockId: string;
  subscriberCanonicalId: string;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

export interface CoreLikeCreatedV1 {
  like: CanonicalLike;
  actor: CanonicalIdentity;
  targetPost: CanonicalPost;
  /**
   * The record's own subject {uri, cid} as the client wrote it, when it is a
   * valid StrongRef. Used when the target post has no alias here (a remote
   * post), so the record is still written and the write completes.
   */
  subjectRef?: { uri: string; cid: string };
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CoreLikeDeletedV1 {
  canonicalLikeId: string;
  canonicalActorId: string;
  canonicalPostId: string;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

export interface CoreRepostCreatedV1 {
  repost: CanonicalRepost;
  actor: CanonicalIdentity;
  targetPost: CanonicalPost;
  /**
   * The record's own subject {uri, cid} as the client wrote it, when it is a
   * valid StrongRef. Used when the target post has no alias here (a remote
   * post), so the record is still written and the write completes.
   */
  subjectRef?: { uri: string; cid: string };
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CoreRepostDeletedV1 {
  canonicalRepostId: string;
  canonicalActorId: string;
  canonicalPostId: string;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

export interface CoreEmojiReactionCreatedV1 {
  reaction: CanonicalEmojiReaction;
  actor: CanonicalIdentity;
  targetPost: CanonicalPost;
  atRecord?: AtRecordLocator;
  nativeRecord?: Record<string, unknown>;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface CoreEmojiReactionDeletedV1 {
  canonicalReactionId: string;
  canonicalActorId: string;
  canonicalPostId: string;
  atRecord?: AtRecordLocator;
  bridge?: AtRepoBridgeMetadata;
  deletedAt: string;
  emittedAt: string;
}

// ---------------------------------------------------------------------------
// AT Repo Social Operations
// ---------------------------------------------------------------------------

export type AtSocialCollection =
  | 'app.bsky.graph.follow'
  | 'app.bsky.graph.block'
  | 'app.bsky.graph.listblock'
  | 'app.bsky.feed.like'
  | 'app.bsky.feed.repost'
  | 'org.activitypods.emojiReaction';

export interface AtSocialRepoOpV1 {
  did: string;
  canonicalAccountId: string;
  opId: string;
  opType: 'create' | 'update' | 'delete';
  collection: AtSocialCollection;
  rkey: string;
  canonicalRefId: string;
  record: unknown | null;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}
