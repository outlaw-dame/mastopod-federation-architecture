import type { ActivityPodsEmojiDefinition } from "../lexicon/ActivityPodsEmojiLexicon.js";

export type AtRepoCollection =
  | 'app.bsky.actor.profile'
  | 'app.bsky.feed.post'
  | 'site.standard.document'
  | 'app.bsky.graph.follow'
  | 'app.bsky.graph.block'
  | 'app.bsky.graph.listblock'
  | 'app.bsky.feed.like'
  | 'app.bsky.feed.repost'
  | 'org.activitypods.emojiReaction';

/**
 * A starter pack's ATProto form (at-adapter/starterpacks), and a moderation list's (at-adapter/moderationlists, list
 * and items only): written straight to the repo by the list sync, never through the projection worker or the alias
 * store, so kept apart from AtRepoCollection.
 */
export type AtStarterPackCollection =
  | 'app.bsky.graph.list'
  | 'app.bsky.graph.listitem'
  | 'app.bsky.graph.starterpack'
  | 'app.bsky.graph.referencelistoptout';

export interface AtRepoBridgeMetadata {
  canonicalIntentId: string;
  sourceProtocol: 'activitypub' | 'atproto';
  provenance: {
    originProtocol: 'activitypub' | 'atproto';
    originEventId: string;
    originAccountId?: string | null;
    mirroredFromCanonicalIntentId?: string | null;
    projectionMode: 'native' | 'mirrored';
  };
}

export interface AtRecordLocator {
  collection: AtRepoCollection;
  rkey: string;
}

export interface AtRepoOpV1 {
  did: string;
  canonicalAccountId: string;
  opId: string;
  opType: 'create' | 'update' | 'delete';
  collection: AtRepoCollection | AtStarterPackCollection;
  rkey: string;
  canonicalRefId: string;
  record: unknown | null;
  bridge?: AtRepoBridgeMetadata;
  emittedAt: string;
}

export interface AtCommitV1 {
  did: string;
  canonicalAccountId: string;
  rev: string;
  commitCid: string;
  prevCommitCid: string | null;
  repoVersion: 3;
  ops: Array<{
    action: 'create' | 'update' | 'delete';
    collection: string;
    rkey: string;
    canonicalRefId?: string;
    uri?: string;
    cid?: string;
    subjectDid?: string | null;
    subjectUri?: string | null;
    subjectCid?: string | null;
    reactionContent?: string | null;
    reactionEmoji?: ActivityPodsEmojiDefinition | null;
    record?: Record<string, unknown> | null;
    bridge?: AtRepoBridgeMetadata;
  }>;
  emittedAt: string;
}

export interface AtEgressV1 {
  did: string;
  canonicalAccountId: string;
  kind:
    | 'profile' | 'post' | 'article' | 'follow' | 'block' | 'listblock' | 'like' | 'repost' | 'emojiReaction'
    | 'list' | 'listitem' | 'starterpack' | 'referencelistoptout';
  canonicalRefId: string;
  atUri?: string;
  cid?: string;
  emittedAt: string;
}
