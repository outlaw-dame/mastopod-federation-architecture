/**
 * Serializes a CanonicalBlock into an app.bsky.graph.block record.
 *
 * Ref: https://atproto.com/blog/block-implementation
 */

import type { CanonicalBlock, CanonicalListBlock } from '../../events/AtSocialRepoEvents.js';

export interface AppBskyGraphBlockRecord {
  $type: 'app.bsky.graph.block';
  subject: string; // DID
  createdAt: string;
}

export interface BlockRecordSerializer {
  serialize(input: { block: CanonicalBlock }): AppBskyGraphBlockRecord;
}

export class DefaultBlockRecordSerializer implements BlockRecordSerializer {
  serialize(input: { block: CanonicalBlock }): AppBskyGraphBlockRecord {
    return {
      $type: 'app.bsky.graph.block',
      subject: input.block.subjectDid,
      createdAt: input.block.createdAt,
    };
  }
}

/** app.bsky.graph.listblock: subscribe to a moderation list (block every member). */
export interface AppBskyGraphListBlockRecord {
  $type: 'app.bsky.graph.listblock';
  subject: string; // at:// URI of an app.bsky.graph.list
  createdAt: string;
}

export class DefaultListBlockRecordSerializer {
  serialize(input: { listBlock: CanonicalListBlock }): AppBskyGraphListBlockRecord {
    return {
      $type: 'app.bsky.graph.listblock',
      subject: input.listBlock.listUri,
      createdAt: input.listBlock.createdAt,
    };
  }
}
