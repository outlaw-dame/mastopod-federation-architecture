/**
 * The person behind a bridged copy, for starter packs: Bridgy Fed keeps an account for someone on the network they are
 * not on, and a pack should name the person, not the copy.
 *
 *  - `https://bsky.brid.gy/ap/<did>` is the ATProto account `<did>`: its address says so.
 *  - An ATProto account whose handle is the bridge's (`<user>.<host>.ap.brid.gy`) is the ActivityPub actor its DID
 *    document links, when that actor's bridged account (BridgedActorDidResolver) is this very DID.
 *
 * Whatever cannot be shown to be a copy, or could not be looked up just now, stays as it is.
 */

import { didOfBridgedActor } from '../discovery/CrossNetwork.js';
import type { BridgedActorDidResolver } from '../at-adapter/starterpacks/BridgedActorDidResolver.js';

const BRIDGED_HANDLE = /\.ap\.brid\.gy$/iu;
const DID = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})$/u;
const PROFILE_BATCH = 25;
const LOOKUPS_AT_ONCE = 6;

export interface OriginalAccountsDeps {
  /** The public AppView. */
  appView(method: string, params: Record<string, string | string[]>): Promise<unknown>;
  resolveDocument(did: string): Promise<{ didDocument: Record<string, unknown> }>;
  bridged: Pick<BridgedActorDidResolver, 'resolve'>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export class OriginalAccounts {
  public constructor(private readonly deps: OriginalAccountsDeps) {}

  /** Those of these accounts (actor URLs and DIDs) that are copies, each with the person's own account. */
  public async originals(ids: readonly string[]): Promise<Map<string, string>> {
    return (await this.lookup(ids)).originals;
  }

  /** The same, and whether every account could be looked up (`complete`). */
  public async lookup(ids: readonly string[]): Promise<{ originals: Map<string, string>; complete: boolean }> {
    let complete = true;
    const found = new Map<string, string>();
    const dids: string[] = [];
    for (const id of new Set(ids)) {
      const did = DID.test(id) ? null : didOfBridgedActor(id);
      if (did) found.set(id, did);
      else if (DID.test(id)) dids.push(id);
    }
    const copies: string[] = [];
    for (let start = 0; start < dids.length; start += PROFILE_BATCH) {
      const batch = dids.slice(start, start + PROFILE_BATCH);
      try {
        const body = await this.deps.appView('app.bsky.actor.getProfiles', { actors: batch }) as { profiles?: unknown } | null;
        for (const profile of Array.isArray(body?.profiles) ? body.profiles as Array<{ did?: unknown; handle?: unknown } | null> : []) {
          if (typeof profile?.did === 'string' && batch.includes(profile.did) && typeof profile.handle === 'string' && BRIDGED_HANDLE.test(profile.handle)) copies.push(profile.did);
        }
      } catch (error) {
        complete = false;
        this.failed(error);
      }
    }
    for (let start = 0; start < copies.length; start += LOOKUPS_AT_ONCE) {
      await Promise.all(copies.slice(start, start + LOOKUPS_AT_ONCE).map(async (did) => {
        try {
          const original = await this.originalOf(did);
          if (original) found.set(did, original);
        } catch (error) {
          complete = false;
          this.failed(error);
        }
      }));
    }
    return { originals: found, complete };
  }

  private async originalOf(did: string): Promise<string | null> {
    const { didDocument } = await this.deps.resolveDocument(did);
    const links = Array.isArray(didDocument['alsoKnownAs']) ? didDocument['alsoKnownAs'] as unknown[] : [];
    for (const link of links.slice(0, 5)) {
      if (typeof link !== 'string' || !link.startsWith('https://')) continue;
      const answer = await this.deps.bridged.resolve(link);
      if (answer.did === did) return link;
      if (answer.transient) throw new Error('the bridged account could not be checked');
    }
    return null;
  }

  private failed(error: unknown): void {
    this.deps.logger?.warn('Whether accounts are bridged copies could not be looked up', { error: error instanceof Error ? error.message : String(error) });
  }
}
