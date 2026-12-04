/**
 * Serializes a CanonicalBlock into an app.bsky.graph.block record.
 *
 * Ref: https://atproto.com/blog/block-implementation
 */

import type { CanonicalBlock } from '../../events/AtSocialRepoEvents.js';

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
