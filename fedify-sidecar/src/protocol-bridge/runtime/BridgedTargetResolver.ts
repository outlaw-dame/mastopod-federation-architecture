/**
 * Sends our users' interactions to the right copy on each network.
 *
 * Our users are on both networks natively, so a repost, like, reply or quote
 * goes out once on each, from the user's own identity there. On each network
 * the target is the original if it lives there, otherwise the bridge's copy
 * if its author is bridged, otherwise nothing (design: "Bridged content: one
 * post, every network", pick 1):
 *  - Dave's fediverse post, bridged: the ATProto side targets Bridgy's
 *    at:// copy, as indexed by search (BridgedCopyStore), with its CID.
 *  - Erin's Bluesky post, bridged: the ActivityPub side targets Bridgy's copy,
 *    https://bsky.brid.gy/convert/ap/<at-uri>, once her account is known to
 *    be bridged (a copy we indexed, or Bridgy's WebFinger answering for her).
 *  - Chelsea or Fay, not bridged: the other network's side has no target, and
 *    the projectors send nothing there.
 *
 * Only the projection side uses this; translation keeps refs as they came.
 */

import type { CanonicalObjectRef } from "../canonical/CanonicalObjectRef.js";
import type { BridgedCopyStore } from "../../search/aliases/BridgedCopyStore.js";
import { BoundedTtlCache } from "../../utils/BoundedTtlCache.js";

export const BRIDGY_AP_HOST = "bsky.brid.gy";
const AT_POST = /^at:\/\/(did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9.%-]{1,253}))\/app\.bsky\.feed\.post\/[A-Za-z0-9._~:-]{1,512}$/;

export interface BridgedAccountCheckerDeps {
  store: BridgedCopyStore;
  /** The DID's verified handle, or null. */
  resolveHandle(did: string): Promise<string | null>;
  /** GET JSON from a public URL; null on any failure. */
  getJson(url: string): Promise<Record<string, unknown> | null>;
  now?: () => number;
}

const BRIDGED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NOT_BRIDGED_TTL_MS = 24 * 60 * 60 * 1000;

/** Whether a Bluesky account is bridged to the fediverse by Bridgy Fed. */
export class BridgedAccountChecker {
  private readonly cache: BoundedTtlCache<string, boolean>;

  constructor(private readonly deps: BridgedAccountCheckerDeps) {
    this.cache = new BoundedTtlCache<string, boolean>({
      maxEntries: 20_000,
      maxWeight: 20_000,
      weigh: () => 1,
      now: deps.now,
    });
  }

  async isBlueskyAccountBridged(did: string): Promise<boolean> {
    const cached = this.cache.get(did);
    if (cached === true) return true;
    // A cached "no" only spares asking Bridgy again: a copy indexed since then (search marks the
    // account in the shared store) still wins, so the shared marker is read every time.
    let bridged = await this.deps.store.isAccountMarkedBridged({ protocol: "at", id: did }).catch(() => false);
    if (!bridged && cached === false) return false;
    if (!bridged) {
      try {
        bridged = await this.askBridgy(did);
      } catch {
        // Unknown: not bridged for now, asked again after the shorter wait.
        bridged = false;
      }
      if (bridged) await this.deps.store.markAccountBridged({ protocol: "at", id: did }).catch(() => undefined);
    }
    this.cache.set(did, bridged, bridged ? BRIDGED_TTL_MS : NOT_BRIDGED_TTL_MS);
    return bridged;
  }

  // Bridgy serves @handle@bsky.brid.gy only for accounts that opted in, and
  // names their actor bsky.brid.gy/ap/<did>.
  private async askBridgy(did: string): Promise<boolean> {
    const handle = await this.deps.resolveHandle(did);
    if (!handle || !/^[a-z0-9.-]{1,253}$/i.test(handle)) return false;
    const url = new URL(`https://${BRIDGY_AP_HOST}/.well-known/webfinger`);
    url.searchParams.set("resource", `acct:${handle}@${BRIDGY_AP_HOST}`);
    const answer = await this.deps.getJson(url.toString());
    const links = Array.isArray(answer?.["links"]) ? (answer!["links"] as unknown[]) : [];
    const actor = `https://${BRIDGY_AP_HOST}/ap/${did}`;
    return links.some(
      (link) => !!link && typeof link === "object" &&
        (link as Record<string, unknown>)["rel"] === "self" &&
        (link as Record<string, unknown>)["href"] === actor,
    );
  }
}

export function createBridgedTargetResolver(deps: {
  store: BridgedCopyStore;
  checker?: BridgedAccountChecker;
  /** True when the DID is one of our own accounts, whose posts are on both networks already. */
  isLocalDid(did: string): Promise<boolean>;
}): (ref: CanonicalObjectRef) => Promise<CanonicalObjectRef> {
  return async (ref) => {
    try {
      if (!ref.atUri && ref.activityPubObjectId) {
        const copy = await deps.store.getCopy({ protocol: "ap", id: ref.activityPubObjectId });
        if (copy?.protocol === "at" && copy.cid) return { ...ref, atUri: copy.uri, cid: copy.cid };
        return ref;
      }
      if (!ref.activityPubObjectId && ref.atUri) {
        const copy = await deps.store.getCopy({ protocol: "at", id: ref.atUri });
        if (copy?.protocol === "ap") return { ...ref, activityPubObjectId: copy.uri };
        const match = AT_POST.exec(ref.atUri);
        if (!match || (await deps.isLocalDid(match[1]!))) return ref;
        if (deps.checker && (await deps.checker.isBlueskyAccountBridged(match[1]!))) {
          return { ...ref, activityPubObjectId: `https://${BRIDGY_AP_HOST}/convert/ap/${ref.atUri}` };
        }
        return { ...ref, onlyOnAtproto: true };
      }
    } catch {
      // Without the bridge lookup the ref stays as it was: the projectors then
      // send nothing to the network the post isn't on.
    }
    return ref;
  };
}


/**
 * A post's reply and quote targets, with each one's missing side filled from a bridge's copy, so a
 * reply to Dave's bridged fediverse post threads under Bridgy's at:// copy on Bluesky, and a reply
 * or quote of Erin's bridged Bluesky post points at Bridgy's copy on the fediverse. A ref whose
 * lookup fails stays as it was.
 */
export async function withBridgedPostRefs<
  T extends { inReplyTo?: CanonicalObjectRef | null; replyRoot?: CanonicalObjectRef | null; quoteOf?: CanonicalObjectRef | null },
>(intent: T, ctx: { resolveBridgedObjectRef?(ref: CanonicalObjectRef): Promise<CanonicalObjectRef> }): Promise<T> {
  const resolve = ctx.resolveBridgedObjectRef;
  if (!resolve || (!intent.inReplyTo && !intent.replyRoot && !intent.quoteOf)) return intent;
  const fill = async (ref: CanonicalObjectRef | null | undefined) => {
    if (!ref) return ref;
    try {
      return await resolve(ref);
    } catch {
      return ref;
    }
  };
  const [inReplyTo, replyRoot, quoteOf] = await Promise.all([
    fill(intent.inReplyTo),
    fill(intent.replyRoot),
    fill(intent.quoteOf),
  ]);
  return {
    ...intent,
    ...(intent.inReplyTo !== undefined ? { inReplyTo } : {}),
    ...(intent.replyRoot !== undefined ? { replyRoot } : {}),
    ...(intent.quoteOf !== undefined ? { quoteOf } : {}),
  };
}
