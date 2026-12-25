/**
 * V6.5 Phase 7: Default AT Write Alias Resolver
 *
 * Resolves an AT record (DID + collection + rkey) to its canonical object,
 * enabling the write path to find what to delete when the caller provides
 * AT repo coordinates rather than a canonical ID.
 */

import type { AtAliasStore } from '../repo/AtAliasStore.js';
import type { AtWriteAliasResolver } from './AtWriteTypes.js';

export class DefaultAtWriteAliasResolver implements AtWriteAliasResolver {
  constructor(private readonly aliasStore: AtAliasStore) {}

  async resolveCanonicalFromAtRecord(
    repoDid: string,
    collection: string,
    rkey: string
  ): Promise<{
    canonicalRefId: string;
    canonicalType: 'profile' | 'post' | 'article' | 'follow' | 'block' | 'listblock' | 'like' | 'repost' | 'emojiReaction';
  } | null> {
    const match = await this.aliasStore.getByRecord(repoDid, collection, rkey);
    if (!match) return null;
    return {
      canonicalRefId: match.canonicalRefId,
      canonicalType:  match.canonicalType,
    };
  }
}
