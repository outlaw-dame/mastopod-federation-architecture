/**
 * The ATProto account Bridgy Fed keeps for a remote ActivityPub actor, if there is one.
 *
 * Used by the starter-pack sync: a remote fediverse member of a pack can be listed in the pack's ATProto form only
 * through an ATProto account that is really theirs. The DID is never guessed: a candidate handle is derived from the
 * actor URL (Bridgy's shape, `<username>.<host>.ap.brid.gy`), and its DID is accepted only when every check holds:
 *  - the handle resolves to the DID (DNS or /.well-known/atproto-did);
 *  - the DID document names that handle back (the identity resolver verifies the handle both ways);
 *  - the document's PDS is on the bridge's own hosts;
 *  - the document's account links (alsoKnownAs) name this exact actor URL, as Bridgy publishes for every account it
 *    bridges.
 * A wrong candidate (an instance whose actor paths are not usernames) simply finds nothing.
 *
 * Answers are cached in Redis: a found DID for a day, "none" for an hour. A lookup that failed on the way (timeout,
 * unreachable PLC directory) is not cached and counts as "none" for this sync only.
 */

import { createHash } from 'node:crypto';
import { isValidHandle } from '../identity/HandleResolutionReader.js';
import { isRepoDid } from '../repo/PodRepoClient.js';

export interface BridgedActorDidResolverRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
}

export interface BridgedActorDidResolverDeps {
  redis: BridgedActorDidResolverRedis;
  /** One direction only (HttpAtIdentityResolver.resolveHandleToDid). */
  resolveHandleToDid(handle: string): Promise<string | null>;
  /** DID document with its handle verified both ways (HttpAtIdentityResolver.resolveDocument). */
  resolveDocument(did: string): Promise<{
    didDocument: Record<string, unknown>;
    handle: string | null;
    pdsEndpoint: string | null;
  }>;
  /**
   * The user name an actor states for itself (preferredUsername), for servers whose actor addresses hold a number
   * (Mastodon's `/ap/users/<number>`). Throws when the actor cannot be read now.
   */
  usernameOf?(actorUrl: string): Promise<string | null>;
  /** Per-step timeout in ms. Default 2500. */
  timeoutMs?: number;
  positiveTtlSeconds?: number;
  negativeTtlSeconds?: number;
  /** Hosts the bridge runs its PDS on, matched exactly or as a parent domain. Default: brid.gy. */
  bridgePdsDomains?: readonly string[];
}

export interface BridgedActorDidResult {
  did: string | null;
  /** True when the lookup failed on the way and should be tried again on a later sync. */
  transient: boolean;
}

const CACHE_PREFIX = 'at:starterpack:v1:bridged:';
const BRIDGY_AP_SUFFIX = '.ap.brid.gy';

export class BridgedActorDidResolver {
  private readonly timeoutMs: number;
  private readonly positiveTtlSeconds: number;
  private readonly negativeTtlSeconds: number;
  private readonly bridgePdsDomains: readonly string[];

  public constructor(private readonly deps: BridgedActorDidResolverDeps) {
    this.timeoutMs = deps.timeoutMs ?? 2_500;
    this.positiveTtlSeconds = deps.positiveTtlSeconds ?? 24 * 60 * 60;
    this.negativeTtlSeconds = deps.negativeTtlSeconds ?? 60 * 60;
    this.bridgePdsDomains = deps.bridgePdsDomains ?? ['brid.gy'];
  }

  /** Redis errors propagate (the caller answers 503); network failures are `transient`. */
  public async resolve(actorUrl: string): Promise<BridgedActorDidResult> {
    const key = `${CACHE_PREFIX}${createHash('sha256').update(actorUrl).digest('hex')}`;
    const cached = await this.deps.redis.get(key);
    if (cached !== null) {
      try {
        const parsed = JSON.parse(cached) as { did?: unknown };
        if (parsed.did === null || (typeof parsed.did === 'string' && isRepoDid(parsed.did))) {
          return { did: parsed.did as string | null, transient: false };
        }
      } catch {
        // Unreadable entry: look again.
      }
    }

    let outcome: BridgedActorDidResult;
    try {
      outcome = { did: await this.lookup(actorUrl), transient: false };
    } catch {
      outcome = { did: null, transient: true };
    }
    if (!outcome.transient) {
      await this.deps.redis.set(
        key,
        JSON.stringify({ did: outcome.did }),
        'EX',
        outcome.did ? this.positiveTtlSeconds : this.negativeTtlSeconds,
      );
    }
    return outcome;
  }

  private async lookup(actorUrl: string): Promise<string | null> {
    const numbered = /\/\d+\/?$/.test(actorUrl) && this.deps.usernameOf;
    const username = numbered ? await withTimeout(numbered.call(this.deps, actorUrl), this.timeoutMs) : undefined;
    const handle = username === null ? null : bridgyHandleFor(actorUrl, username);
    if (!handle) return null;
    const did = await withTimeout(this.deps.resolveHandleToDid(handle), this.timeoutMs);
    if (!did || !isRepoDid(did)) return null;
    const identity = await withTimeout(this.deps.resolveDocument(did), this.timeoutMs);
    if ((identity.handle ?? '').toLowerCase() !== handle) return null;
    const pdsHost = httpsHost(identity.pdsEndpoint);
    if (!pdsHost || !this.bridgePdsDomains.some((domain) => pdsHost === domain || pdsHost.endsWith(`.${domain}`))) {
      return null;
    }
    const links = Array.isArray(identity.didDocument['alsoKnownAs'])
      ? (identity.didDocument['alsoKnownAs'] as unknown[]).filter((value): value is string => typeof value === 'string')
      : [];
    return links.includes(actorUrl) ? did : null;
  }
}

/**
 * The handle Bridgy Fed gives the actor's ATProto account, from its URL's last path segment (`/users/alice`,
 * `/@alice`), or from `name` where that isn't one, and host; underscores and tildes become hyphens as Bridgy does. Null
 * when no valid handle results.
 */
export function bridgyHandleFor(actorUrl: string, name?: string): string | null {
  let url: URL;
  try {
    url = new URL(actorUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password || url.port) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  const last = name ?? segments[segments.length - 1];
  if (!last) return null;
  let username: string;
  try {
    username = (name ?? decodeURIComponent(last)).replace(/^@/, '');
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9_~-]{1,63}$/.test(username)) return null;
  const handle = `${username.replace(/[_~]/g, '-')}.${url.hostname}${BRIDGY_AP_SUFFIX}`.toLowerCase();
  return isValidHandle(handle) ? handle : null;
}

function httpsHost(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
