/**
 * Checks an ATProto copy's claim to come from a fediverse post, and finds the
 * original's ActivityPub id, pulling it from its own server.
 *
 * A claim holds when all of these do:
 *  - the copy's DID document names a PDS on the bridge's own hosts;
 *  - its handle, verified both ways by the identity resolver, is one the
 *    bridge gives (user.instance.ap.brid.gy);
 *  - its account links (alsoKnownAs) name an account on the original's
 *    server, as Bridgy publishes for every account it bridges;
 *  - the original, fetched from its own server, has an id on that server and
 *    is by the account the links name.
 *
 * Answers are cached, a found original for a day and a miss for ten minutes,
 * so a busy bridged account costs one lookup, not one per post.
 */

import { BoundedTtlCache } from '../../utils/BoundedTtlCache.js';
import {
  BRIDGY_AT_HANDLE_SUFFIXES,
  type BridgedCopyClaim,
  type BridgedOriginLocator,
} from './BridgedCopy.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';

export interface BridgedOriginLocatorDeps {
  resolveDidDocument(did: string): Promise<{
    didDocument: Record<string, unknown>;
    handle: string | null;
    pdsEndpoint: string | null;
  }>;
  fetchActivityPubObject(url: string): Promise<Record<string, unknown> | null>;
  /** Hosts the bridge runs its PDS on, matched exactly or as a parent domain. Default: brid.gy. */
  bridgePdsDomains?: readonly string[];
  now?: () => number;
}

const FOUND_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 10 * 60 * 1000;

export class HttpBridgedOriginLocator implements BridgedOriginLocator {
  private readonly cache: BoundedTtlCache<string, string | null>;
  private readonly bridgePdsDomains: readonly string[];

  constructor(private readonly deps: BridgedOriginLocatorDeps) {
    this.bridgePdsDomains = deps.bridgePdsDomains ?? ['brid.gy'];
    this.cache = new BoundedTtlCache<string, string | null>({
      maxEntries: 10_000,
      maxWeight: 10_000,
      weigh: () => 1,
      now: deps.now,
    });
  }

  async locate(claim: Extract<BridgedCopyClaim, { verified: false }>): Promise<{ docId: string } | null> {
    const key = `${claim.copy.did} ${claim.original.url}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached ? { docId: cached } : null;

    let docId: string | null = null;
    try {
      docId = await this.check(claim);
    } catch {
      docId = null;
    }
    this.cache.set(key, docId, docId ? FOUND_TTL_MS : MISS_TTL_MS);
    return docId ? { docId } : null;
  }

  private async check(claim: Extract<BridgedCopyClaim, { verified: false }>): Promise<string | null> {
    const originalHost = new URL(claim.original.url).host.toLowerCase();
    const identity = await this.deps.resolveDidDocument(claim.copy.did);

    const pdsHost = hostOf(identity.pdsEndpoint);
    if (!pdsHost || !this.bridgePdsDomains.some((domain) => pdsHost === domain || pdsHost.endsWith(`.${domain}`))) {
      return null;
    }
    const handle = (identity.handle ?? '').toLowerCase();
    if (!BRIDGY_AT_HANDLE_SUFFIXES.some((suffix) => handle.endsWith(suffix))) return null;

    const links = Array.isArray(identity.didDocument['alsoKnownAs'])
      ? (identity.didDocument['alsoKnownAs'] as unknown[]).filter((value): value is string => typeof value === 'string')
      : [];
    if (!links.some((link) => hostOf(link) === originalHost)) return null;

    const original = await this.deps.fetchActivityPubObject(claim.original.url);
    const id = original && typeof original['id'] === 'string' ? original['id'] : null;
    if (!id || hostOf(id) !== originalHost) return null;
    // Bridgy links the bridged account to the author's actor, so the post must be by that author.
    const attributedTo = idOf(original!['attributedTo']);
    if (!attributedTo || !links.includes(attributedTo)) return null;
    return SearchDocIdStrategy.forRemoteAp(id);
  }
}

function hostOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return idOf(value[0]);
  if (value && typeof value === 'object' && typeof (value as Record<string, unknown>)['id'] === 'string') {
    return (value as Record<string, unknown>)['id'] as string;
  }
  return null;
}
