/**
 * The ATProto account Bridgy Fed keeps for a remote ActivityPub actor, if there is one.
 *
 * Used by starter packs and moderation lists: a remote fediverse account can be in their ATProto form only through an
 * ATProto account that is really theirs. The bridge itself is asked, at the address it has servers use to resolve its
 * users' handles (https://fed.brid.gy/docs, "custom Atmosphere domain handles"), with the actor's public address and
 * nothing else. Nothing is guessed from handles or DID documents: people give their bridged account a handle of their
 * own, many servers' actor addresses hold no user name, and older bridged accounts' DID documents don't name the actor.
 *
 * Answers are cached in Redis: a found DID for a day, "none" for an hour. A lookup that failed on the way (timeout,
 * the bridge down) is not cached and counts as "none" for this sync only.
 */

import { createHash } from 'node:crypto';
import { isRepoDid } from '../repo/PodRepoClient.js';

export interface BridgedActorDidResolverRedis {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
}

export interface BridgedActorDidResolverDeps {
  redis: BridgedActorDidResolverRedis;
  fetchImpl?: typeof fetch;
  userAgent?: string;
  /** Default 4000. */
  timeoutMs?: number;
  positiveTtlSeconds?: number;
  negativeTtlSeconds?: number;
  /** Default https://fed.brid.gy. */
  bridge?: string;
}

export interface BridgedActorDidResult {
  did: string | null;
  /** True when the lookup failed on the way and should be tried again on a later sync. */
  transient: boolean;
}

const CACHE_PREFIX = 'at:starterpack:v2:bridged:';
const MAX_ANSWER_BYTES = 2_048;

export class BridgedActorDidResolver {
  public constructor(private readonly deps: BridgedActorDidResolverDeps) {}

  /** Redis errors propagate (the caller answers 503); network failures are `transient`. */
  public async resolve(actorUrl: string): Promise<BridgedActorDidResult> {
    if (!URL.canParse(actorUrl) || new URL(actorUrl).protocol !== 'https:') return { did: null, transient: false };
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

    let did: string | null;
    try {
      did = await this.lookup(actorUrl);
    } catch {
      return { did: null, transient: true };
    }
    const ttl = did ? this.deps.positiveTtlSeconds ?? 24 * 60 * 60 : this.deps.negativeTtlSeconds ?? 60 * 60;
    await this.deps.redis.set(key, JSON.stringify({ did }), 'EX', ttl);
    return { did, transient: false };
  }

  private async lookup(actorUrl: string): Promise<string | null> {
    const url = new URL('/.well-known/atproto-did', this.deps.bridge ?? 'https://fed.brid.gy');
    url.searchParams.set('protocol', 'ap');
    url.searchParams.set('id', actorUrl);
    const response = await (this.deps.fetchImpl ?? fetch)(url, {
      headers: { accept: 'text/plain', ...(this.deps.userAgent ? { 'user-agent': this.deps.userAgent } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(this.deps.timeoutMs ?? 4_000),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!response.ok || Number(response.headers.get('content-length') ?? 0) > MAX_ANSWER_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`the bridge answered ${response.status}`);
    }
    const did = (await response.text()).trim();
    if (!isRepoDid(did)) throw new Error('the bridge answered something else than a DID');
    return did;
  }
}
