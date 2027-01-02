/**
 * V6.5 Phase 5: AT Target Alias Resolver
 *
 * Resolves canonical post IDs to ATProto StrongRefs (URI + CID) for likes,
 * reposts, and reply threading.
 */

import { CID } from 'multiformats/cid';
import type { AtAliasStore } from './AtAliasStore.js';

export interface StrongRef {
  uri: string;
  cid: string;
}

export interface AtTargetAliasResolver {
  resolvePostStrongRef(canonicalPostId: string): Promise<StrongRef | null>;
}

export class DefaultAtTargetAliasResolver implements AtTargetAliasResolver {
  constructor(private readonly aliasStore: AtAliasStore) {}

  async resolvePostStrongRef(canonicalPostId: string): Promise<StrongRef | null> {
    const alias = await this.aliasStore.getByCanonicalRefId(canonicalPostId);
    
    if (!alias) return null;
    if (alias.canonicalType !== 'post') return null;
    if (alias.deletedAt) return null;
    
    // Both URI and CID are required for a valid StrongRef
    if (!alias.atUri || !alias.cid) return null;

    return {
      uri: alias.atUri,
      cid: alias.cid
    };
  }
}

/** at://<did>/<nsid>/<rkey> with a did:plc or did:web authority. */
const STRONG_REF_AT_URI =
  /^at:\/\/did:(?:plc:[a-z2-7]{24}|web:[a-zA-Z0-9.:%-]{1,253})\/[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9-]+){2,}\/[a-zA-Z0-9._:~-]{1,512}$/u;

/**
 * A record's own `subject {uri, cid}` as a StrongRef, or null unless the URI
 * is an at:// record URI (DID authority, NSID collection, rkey) and the CID
 * parses. Used for a like or repost of a post this server holds no alias
 * for (a remote Bluesky post): the client already named the exact target.
 */
export function toValidStrongRef(value: unknown): StrongRef | null {
  if (!value || typeof value !== 'object') return null;
  const { uri, cid } = value as { uri?: unknown; cid?: unknown };
  if (typeof uri !== 'string' || uri.length > 1024 || !STRONG_REF_AT_URI.test(uri)) return null;
  if (typeof cid !== 'string' || cid.length === 0 || cid.length > 256) return null;
  try {
    CID.parse(cid);
  } catch {
    return null;
  }
  return { uri, cid };
}
