import type {RedisModerationBridgeStore} from "./store.redis.js";
import {createAtLabelEmitter} from "./label-emitter.js";
import type {LabelAuthorityKey} from "./label-authority-generation.js";

/** Signed-only publisher, deliberately not wired to moderation routes.
 * Signer custody can remain external: no private key export/import here.
 * The caller must authorize signer access, provide a fresh authenticated
 * labeler authority and establish the empty-namespace fence separately.
 * Every signature is verified before the atomic publication fence check.
 */
export function createFencedLabelEmitter(store:RedisModerationBridgeStore,authority:LabelAuthorityKey,
  signPayload:(payload:Uint8Array)=>Promise<Uint8Array>,now?:()=>string){
  const stable=Object.freeze({did:authority.did,key:authority.key});
  return createAtLabelEmitter({addAtLabel:label=>store.addVerifiedAtLabel(label,stable)},
    {labelerDid:stable.did,signPayload,now});
}
