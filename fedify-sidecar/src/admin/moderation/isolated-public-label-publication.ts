import type {Redis} from "ioredis";
import {labelPublicationKeys,RedisModerationBridgeStore} from "./store.redis.js";
import {createPublicLabelAdmission,type PublicLabelEvidenceReader} from "./public-label-admission.js";
import {LabelProjectionCoordinator} from "./label-projection-coordinator.js";
import {runLabelProjectionWorker,type ProjectionWorkerOptions} from "./label-projection-worker.js";
import {readLabelNegationCheckpoint} from "./label-negation-index.js";
import {LabelReplaySession} from "./label-replay-session.js";
import type {LabelAuthorityKey} from "./label-authority-generation.js";
import type {AtLabel,AtLabelQuery} from "./types.js";

/** One provider-owned public-only namespace using the existing atomic
 * publication/index/replay engine. The private moderation prefix is
 * supplied by provider configuration, not a request. No internal store,
 * legacy emitter, unsigned publication or implicit visibility fallback.
 *
 * The readEvidence callback must come from an independent, current
 * publication authority, not the moderation decision or the label store.
 * It must establish explicit public eligibility of the exact signed label
 * and its subject/version. This factory does not provide that authority or
 * expose a route; production key custody, authority admission and storage
 * ownership still gate activation.
 */
export function createIsolatedPublicLabelPublication(options:{
  redis:Redis;privatePrefix:string;authority:LabelAuthorityKey;readEvidence:PublicLabelEvidenceReader
}){
  if(typeof options.privatePrefix!=="string"||!/^[A-Za-z0-9:_-]{1,160}$/u.test(options.privatePrefix)||
    options.privatePrefix.endsWith(":public-labels:v1"))throw Error("Invalid private label namespace");
  const prefix=options.privatePrefix+":public-labels:v1";
  const authority=Object.freeze({did:options.authority.did,key:options.authority.key});
  const keys=labelPublicationKeys(prefix);
  const store=new RedisModerationBridgeStore(options.redis,{prefix});
  const admission=createPublicLabelAdmission(authority,options.readEvidence);
  const coordinator=new LabelProjectionCoordinator(options.redis,keys,authority);
  let worker:Promise<void>|undefined;
  async function checkpoint(){
    return readLabelNegationCheckpoint(options.redis,keys,authority,true);
  }
  async function openQuerySnapshot(){
    const before=await checkpoint();
    if(before.cursor!==before.head)throw Error("Public label projection not current");
    const head=before.head;
    async function validateCurrent(){
      const current=await checkpoint();
      if(current.head!==head||current.cursor!==head)throw Error("Public label query snapshot changed");
    }
    const queryStore=Object.freeze({
      async listAtLabels(query:AtLabelQuery={}){
        await validateCurrent();
        const page=await store.listAtLabels({...query,strict:true});
        await validateCurrent();
        return page;
      }
    });
    return Object.freeze({head,store:queryStore,validateCurrent});
  }
  // Copy only protocol fields before awaiting external authority. Never
  // store a mutable caller object or internal moderation annotations.
  function snapshot(label:AtLabel):AtLabel{
    return Object.freeze({ver:label.ver,src:label.src,uri:label.uri,val:label.val,cts:label.cts,
      ...(label.cid!==undefined?{cid:label.cid}:{}),...(label.neg!==undefined?{neg:label.neg}:{}),
      ...(label.exp!==undefined?{exp:label.exp}:{}),
      ...(label.sig instanceof Uint8Array?{sig:new Uint8Array(label.sig)}:label.sig!==undefined?{sig:label.sig}:{})});
  }
  return Object.freeze({
    // Operator-only one-way arming and closure. No automatic startup arm.
    arm:()=>store.armVerifiedLabelPublication(authority),
    close:()=>store.closeVerifiedLabelPublication(authority),
    async publish(label:AtLabel,signal:AbortSignal){
      signal.throwIfAborted();
      const candidate=snapshot(label);
      await checkpoint(); // refused before independent I/O if unarmed/closed
      if(await admission.label(candidate,signal)!==true)throw Error("Public label publication refused");
      signal.throwIfAborted();
      // Existing atomic append checks the generation at the write boundary.
      // A subsequent visibility change still requires read-side re-admission.
      const seq=await store.addIdempotentPublicLabel(candidate,authority);
      return Object.freeze({seq});
    },
    advanceProjection:()=>coordinator.advance(),
    runProjectionWorker(signal:AbortSignal,limits?:ProjectionWorkerOptions){
      if(worker)throw Error("Public label projection worker already running");
      // An offline queue or unbounded command wait can prevent orderly
      // shutdown. The provider must configure a dedicated bounded client.
      const timeout=options.redis.options.commandTimeout;
      if(typeof timeout!=="number"||!Number.isSafeInteger(timeout)||timeout<50||timeout>30000||
        options.redis.options.enableOfflineQueue!==false||
        !Number.isSafeInteger(options.redis.options.maxRetriesPerRequest)||
        options.redis.options.maxRetriesPerRequest!<0)
        throw Error("Bounded label projection Redis connection required");
      const task=runLabelProjectionWorker(()=>coordinator.advance(),signal,limits);
      worker=task;
      const release=()=>{if(worker===task)worker=undefined;};
      void task.then(release,release);
      return task;
    },
    publication:Object.freeze({admission,openQuerySnapshot}),
    async openSubscription(cursor:number|undefined,signal:AbortSignal){
      await checkpoint();
      const session=await LabelReplaySession.open(options.redis,keys,authority,{cursor,signal});
      return {session,mayDeliver:admission.frame};
    }
  });
}
