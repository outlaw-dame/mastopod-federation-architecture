/**
 * The person behind a bridged copy, for starter packs: Bridgy Fed keeps an account for someone on the network they are
 * not on, and a pack should name the person, not the copy.
 *
 *  - `https://bsky.brid.gy/ap/<did>` is the ATProto account `<did>`: its address says so.
 *  - An ATProto account that is the bridge's (its handle or its label says so) names the fediverse account it stands for
 *    in its DID document or as its website. Either is only a hint: the actor is read from its own server, and the bridge
 *    must keep this very DID for it (BridgedActorDidResolver).
 *
 * Whatever cannot be shown to be a copy, or could not be looked up just now, stays as it is.
 *
 * A pack may still have to name the copy (`members`). A server without pack approvals (FEP-7aa9; it states no
 * `canFeature`, as Bonfire and Akkoma today) never answers a request, so its account would wait for ever. Someone there
 * who bridged their account is in the pack through that account, as anyone may list it on Bluesky, unless their own
 * profile says they do not want to be found. A server that does state `canFeature` always has the last word.
 */

import { isBridgedFromFediverse } from '../discovery/BridgedReactions.js';
import { didOfBridgedActor } from '../discovery/CrossNetwork.js';
import { getIndexableValue } from '../utils/searchConsent.js';
import type { BridgedActorDidResolver } from '../at-adapter/starterpacks/BridgedActorDidResolver.js';

const DID = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]{1,253})$/u;
const PROFILE_BATCH = 25;
const LOOKUPS_AT_ONCE = 6;

type Actor = Record<string, unknown>;

export interface OriginalAccountsDeps {
  /** The public AppView. */
  appView(method: string, params: Record<string, string | string[]>): Promise<unknown>;
  resolveDocument(did: string): Promise<{ didDocument: Record<string, unknown> }>;
  /** An actor from its own server; null when there is none. Throws when it cannot be read now. */
  readActor(url: string): Promise<Actor | null>;
  bridged: Pick<BridgedActorDidResolver, 'resolve'>;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

export interface AccountsLookup {
  /** The copies, each with the person's own account. */
  originals: Map<string, string>;
  /** Fediverse accounts, each with the ATProto account the bridge keeps for it. */
  copies: Map<string, string>;
  /** Accounts a pack must name differently than given, with the address to use. */
  members: Map<string, string>;
  /** ATProto accounts that may be copies, and actors that may have one, which could not be looked up now. */
  unknown: string[];
}

export class OriginalAccounts {
  public constructor(private readonly deps: OriginalAccountsDeps) {}

  /** Those of these accounts (actor URLs and DIDs) that are copies, each with the person's own account. */
  public async originals(ids: readonly string[]): Promise<Map<string, string>> {
    return (await this.lookup(ids.filter((id) => DID.test(id) || didOfBridgedActor(id)))).originals;
  }

  public async lookup(ids: readonly string[]): Promise<AccountsLookup> {
    const found: AccountsLookup = { originals: new Map(), copies: new Map(), members: new Map(), unknown: [] };
    const failed = (error: unknown): void => {
      this.deps.logger?.warn('Whether accounts are bridged copies could not be looked up', { error: error instanceof Error ? error.message : String(error) });
    };
    const dids: string[] = [];
    const actors: string[] = [];
    for (const id of new Set(ids)) {
      const did = DID.test(id) ? null : didOfBridgedActor(id);
      if (did) {
        found.originals.set(id, did);
        found.members.set(id, did);
      } else if (DID.test(id)) dids.push(id);
      else actors.push(id);
    }

    const copies = await this.bridgeProfiles(dids).catch((error: unknown) => {
      failed(error);
      found.unknown.push(...dids);
      return [];
    });
    await eachOf(copies, async (profile) => {
      const did = profile['did'] as string;
      const original = await this.originalOf(did, profile).catch((error: unknown) => {
        found.unknown.push(did);
        throw error;
      });
      if (!original) return;
      found.originals.set(did, original.id);
      if (answersForPacks(original.actor)) found.members.set(did, original.id);
    }, failed);

    await eachOf(actors, async (id) => {
      const copy = await this.deps.bridged.resolve(id);
      if (copy.transient) {
        found.unknown.push(id);
        throw new Error('the bridge could not be asked');
      }
      if (!copy.did) return;
      found.copies.set(id, copy.did);
      const actor = await this.deps.readActor(id);
      if (!actor || actor['id'] !== id || answersForPacks(actor)) return;
      // Only while Bluesky shows the bridged account: someone may have turned it off again.
      if ((await this.bridgeProfiles([copy.did])).length) found.members.set(id, copy.did);
    }, failed);
    return found;
  }

  /** The profiles of those of these accounts that the bridge keeps. */
  private async bridgeProfiles(dids: readonly string[]): Promise<Actor[]> {
    const batches: string[][] = [];
    for (let start = 0; start < dids.length; start += PROFILE_BATCH) batches.push(dids.slice(start, start + PROFILE_BATCH));
    return (await Promise.all(batches.map(async (batch) => {
      const kept: Actor[] = [];
      const body = await this.deps.appView('app.bsky.actor.getProfiles', { actors: batch }) as { profiles?: unknown } | null;
      for (const profile of Array.isArray(body?.profiles) ? body.profiles as Array<Actor | null> : []) {
        if (batch.includes(String(profile?.['did'])) && isBridgedFromFediverse(profile)) kept.push(profile!);
      }
      return kept;
    }))).flat();
  }

  private async originalOf(did: string, profile: Actor): Promise<{ id: string; actor: Actor } | null> {
    const { didDocument } = await this.deps.resolveDocument(did);
    const links = [didDocument['alsoKnownAs'], profile['website']].flat()
      .filter((link): link is string => typeof link === 'string' && link.startsWith('https://') && URL.canParse(link));
    for (const link of [...new Set(links)].slice(0, 4)) {
      // The link may be the page people open; the actor there says its own address.
      const actor = await this.deps.readActor(link);
      const id = actor?.['id'];
      if (typeof id !== 'string' || !URL.canParse(id) || new URL(id).origin !== new URL(link).origin) continue;
      const answer = await this.deps.bridged.resolve(id);
      if (answer.did === did) return { id, actor: actor! };
      if (answer.transient) throw new Error('the bridge could not be asked');
    }
    return null;
  }
}

/** Whether a pack has to ask for this account at its own server: it answers requests, or its profile says no already. */
function answersForPacks(actor: Actor): boolean {
  const policy = actor['interactionPolicy'] as { canFeature?: unknown } | null | undefined;
  return Boolean(policy?.canFeature) || actor['discoverable'] === false || getIndexableValue(actor) === false;
}

async function eachOf<T>(items: readonly T[], work: (item: T) => Promise<void>, failed: (error: unknown) => void): Promise<void> {
  for (let start = 0; start < items.length; start += LOOKUPS_AT_ONCE) {
    await Promise.all(items.slice(start, start + LOOKUPS_AT_ONCE).map((item) => work(item).catch(failed)));
  }
}
