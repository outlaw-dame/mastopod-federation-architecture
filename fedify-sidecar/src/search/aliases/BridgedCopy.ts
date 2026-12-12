/**
 * Bridged copies: one post, every network.
 *
 * Apps on this architecture show each piece of content once, as its origin
 * post. A copy that a bridge (Bridgy Fed) made of it on the other network is
 * never a second post: it is kept as an alias of the original, so the
 * original's document records where else the content can be reached and our
 * users' interactions can be sent to that copy (design: "Bridged content: one
 * post, every network", Dec 12, 2026).
 *
 * Only signals that come from the bridge's own servers may fold a post into
 * another, so nobody can make someone else's post disappear by pointing a
 * link at it:
 *  - ActivityPub copies of Bluesky posts live on bsky.brid.gy, under
 *    /convert/ap/<at-uri>, by an actor at bsky.brid.gy/ap/<did>. The sidecar
 *    only indexes an object whose id is on the server that signed it, so the
 *    host alone proves Bridgy made it, and the at-uri in the id is the
 *    original's address.
 *  - ATProto copies of fediverse posts carry bridgyOriginalUrl, written by
 *    Bridgy into a repo on its own PDS. Anyone can write that field into a
 *    record, so these are only a claim until BridgedOriginLocator has checked
 *    the author's DID document (a PDS run by the bridge, and an account link
 *    to the original's server) and fetched the original from its own server.
 */

import type { SearchPublicUpsertV1 } from '../events/SearchEvents.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';

export const BRIDGY_BSKY_HOST = 'bsky.brid.gy';
/** Handle suffixes Bridgy gives the fediverse accounts and web sites it bridges into ATProto. */
export const BRIDGY_AT_HANDLE_SUFFIXES = ['.ap.brid.gy', '.web.brid.gy'] as const;

const DID = '(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%-]{1,253}))';
const AT_POST_URI = new RegExp(`^at://${DID}/app\\.bsky\\.feed\\.post/([A-Za-z0-9._~:-]{1,512})$`);

export type BridgedCopyClaim =
  | {
      bridge: 'bridgy';
      copy: { protocol: 'ap'; uri: string };
      /** Native Bluesky post the copy was made from. */
      original: { protocol: 'at'; uri: string; did: string };
      /** True when the signal itself proves the bridge made the copy. */
      verified: true;
    }
  | {
      bridge: 'bridgy';
      copy: { protocol: 'at'; uri: string; did: string };
      /** Web address Bridgy recorded for the fediverse original; its ActivityPub id is found by fetching it. */
      original: { protocol: 'ap'; url: string };
      verified: false;
    };

/** The bridge's claim about where an upsert's content came from, or null for native content. */
export function detectBridgedCopy(event: SearchPublicUpsertV1): BridgedCopyClaim | null {
  if (event.sourceKind !== 'remote') return null;
  if (event.protocolSource === 'ap' && event.ap?.objectUri) return detectApCopy(event.ap.objectUri, event.author.apUri);
  if (event.protocolSource === 'at' && event.at?.uri && event.bridge?.originalUrl) {
    return detectAtCopy(event.at.uri, event.at.did, event.author.handle, event.bridge.originalUrl);
  }
  return null;
}

function detectApCopy(objectUri: string, authorUri: string | undefined): BridgedCopyClaim | null {
  const object = parseHttps(objectUri);
  if (!object || object.host !== BRIDGY_BSKY_HOST) return null;
  const prefix = '/convert/ap/';
  if (!object.pathname.startsWith(prefix) || object.search || object.hash) return null;
  let atUri: string;
  try {
    atUri = decodeURIComponent(object.pathname.slice(prefix.length));
  } catch {
    return null;
  }
  const match = AT_POST_URI.exec(atUri);
  if (!match) return null;
  const did = match[1]!;
  // The copy's author must be Bridgy's actor for that same DID.
  const author = authorUri ? parseHttps(authorUri) : null;
  if (!author || author.host !== BRIDGY_BSKY_HOST) return null;
  let authorPath: string;
  try {
    authorPath = decodeURIComponent(author.pathname);
  } catch {
    return null;
  }
  if (authorPath !== `/ap/${did}`) return null;
  return {
    bridge: 'bridgy',
    copy: { protocol: 'ap', uri: objectUri },
    original: { protocol: 'at', uri: atUri, did },
    verified: true,
  };
}

function detectAtCopy(
  atUri: string,
  did: string,
  handle: string | undefined,
  originalUrl: string,
): BridgedCopyClaim | null {
  if (!atUri.startsWith(`at://${did}/`)) return null;
  // The handle may not be known here; when it is, it must be one Bridgy gives.
  // BridgedOriginLocator checks the verified handle either way.
  const normalizedHandle = (handle ?? '').toLowerCase();
  if (normalizedHandle && !BRIDGY_AT_HANDLE_SUFFIXES.some((suffix) => normalizedHandle.endsWith(suffix))) return null;
  const url = parseHttps(originalUrl);
  if (!url) return null;
  return {
    bridge: 'bridgy',
    copy: { protocol: 'at', uri: atUri, did },
    original: { protocol: 'ap', url: url.toString() },
    verified: false,
  };
}

/** The original's document id, when the claim already names its address. */
export function originalDocIdOf(claim: BridgedCopyClaim): string | null {
  return claim.original.protocol === 'at' ? SearchDocIdStrategy.forRemoteAt(claim.original.uri) : null;
}

/** Reads the field Bridgy writes into the ATProto records it makes from fediverse posts. */
export function bridgyOriginalUrlOf(record: unknown): string | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const value = (record as Record<string, unknown>)['bridgyOriginalUrl'];
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  return parseHttps(value) ? value : undefined;
}

function parseHttps(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Turns an unverified claim (an ATProto copy of a fediverse post) into the
 * original's document id, after checking it. Returns null when the claim does
 * not hold or the original can't be reached yet.
 */
export interface BridgedOriginLocator {
  locate(claim: Extract<BridgedCopyClaim, { verified: false }>): Promise<{ docId: string } | null>;
}
