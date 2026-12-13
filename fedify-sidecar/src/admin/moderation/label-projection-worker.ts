import {randomInt} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import type {ProjectionAdvance} from "./label-projection-coordinator.js";

export interface ProjectionWorkerOptions {
  idleMs?:number;catchUpMs?:number;retryBaseMs?:number;retryMaxMs?:number;maxConsecutiveErrors?:number;
}
const transientCodes=new Set(["ECONNRESET","ETIMEDOUT","EPIPE","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH"]);
function transient(error:unknown){
  return error instanceof Error&&(error.name==="MaxRetriesPerRequestError"||
    transientCodes.has(String((error as NodeJS.ErrnoException).code)));
}
function bounded(value:number|undefined,fallback:number,min:number,max:number){
  const n=value??fallback;
  if(!Number.isSafeInteger(n)||n<min||n>max)throw Error("Invalid label projection worker limit");
  return n;
}
/** Provider-owned single asynchronous loop. No setInterval, no detached
 * callbacks, no automatic startup or restart. Each retry begins a fresh
 * coordinator tick with its authoritative checkpoint; integrity/unknown
 * errors are terminal. The caller MUST await the returned lifecycle task
 * and supply bounded Redis command I/O. Abort stops waits immediately and
 * joins any in-flight tick; it cannot cancel a committed store command.
 */
export async function runLabelProjectionWorker(advance:()=>Promise<ProjectionAdvance>,
  signal:AbortSignal,options:ProjectionWorkerOptions={}):Promise<void>{
  const idle=bounded(options.idleMs,1000,100,60000);
  const catchUp=bounded(options.catchUpMs,100,10,idle);
  const retryBase=bounded(options.retryBaseMs,250,50,10000);
  const retryMax=bounded(options.retryMaxMs,10000,retryBase,60000);
  const maxErrors=bounded(options.maxConsecutiveErrors,5,1,10);
  let failures=0;
  while(!signal.aborted){
    let wait:number;
    try{
      const state=await advance();
      failures=0;
      wait=state.caughtUp?idle:catchUp;
    }catch(error){
      if(signal.aborted)return;
      if(!transient(error)||++failures>=maxErrors)throw error;
      const backoff=Math.min(retryMax,retryBase*2**(failures-1));
      // Bounded jitter; no tight retries and no unbounded retry queue.
      wait=Math.min(retryMax,backoff+randomInt(0,Math.max(1,Math.floor(backoff/4))));
    }
    if(signal.aborted)return;
    try{await delay(wait,undefined,{signal});}
    catch(error){if(signal.aborted)return;throw error;}
  }
}
