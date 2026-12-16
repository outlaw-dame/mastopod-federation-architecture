import { reconcileAtProfileWithdrawal, type AtProfileWithdrawalStore, type AtProfileProjectionPurger } from './AtProfileWithdrawalReconciler.js';
import { isAtProfileConsentState, type AtProfileConsentState } from './PostgresAtProfileConsentFence.js';

export interface AtProfileRecoveryStore extends AtProfileWithdrawalStore {
  listPending(after: string|null, limit: number): Promise<AtProfileConsentState[]>;
}
export interface AtProfileRecoveryPage {
  examined: number;
  acknowledged: number;
  superseded: number;
  noLongerPending: number;
  failed: number;
  nextAfter: string|null;
  stopped: boolean;
}
const validDid=(value:unknown):value is string=>typeof value==='string' &&
  Buffer.byteLength(value)<=2048 && /^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(value);

/**
 * Process one bounded keyset page from the durable withdrawal store.
 * Sequential operations intentionally limit index pressure. A failure is
 * counted but never acknowledged, and the next full sweep can revisit it.
 * The cursor is internal and must NOT be exposed to search clients.
 * No scheduling, live ingestion, or disclosure authority is added here.
 * Dependencies must enforce their own bounded connection/request deadlines.
 */
export async function recoverAtProfileWithdrawalPage(
  store:AtProfileRecoveryStore,
  purger:AtProfileProjectionPurger,
  options:{after:string|null;limit:number;signal?:AbortSignal},
):Promise<AtProfileRecoveryPage>{
  const {after,limit,signal}=options;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||(after!==null&&!validDid(after))) {
    throw new Error('Invalid withdrawal recovery page');
  }
  const result:AtProfileRecoveryPage={examined:0,acknowledged:0,superseded:0,noLongerPending:0,failed:0,nextAfter:after,stopped:false};
  if(signal?.aborted) return {...result,stopped:true};
  const rows=await store.listPending(after,limit);
  if(!Array.isArray(rows)||rows.length>limit) throw new Error('Invalid withdrawal recovery response');
  const identities:string[]=[];
  let previous=after;
  // Validate the entire page before any mutation; use the same ASCII ordering
  // as the PostgreSQL C-collated identity key.
  for(const row of rows){
    if(!isAtProfileConsentState(row)||row.purge_pending!==true||(previous!==null&&row.did<=previous)) {
      throw new Error('Invalid withdrawal recovery response');
    }
    previous=row.did;
    identities.push(row.did);
  }
  // Retain only validated immutable string identities across asynchronous work.
  for(const did of identities){
    if(signal?.aborted) return {...result,stopped:true};
    try{
      const outcome=await reconcileAtProfileWithdrawal(did,store,purger);
      if(outcome==='acknowledged') result.acknowledged++;
      else if(outcome==='superseded') result.superseded++;
      else result.noLongerPending++;
    }catch{
      // Retain pending state. Do not log DIDs or backend response bodies.
      result.failed++;
    }
    result.examined++;
    result.nextAfter=did;
  }
  // An exhausted page ends this sweep; restart from null on the next sweep.
  // A failed item is revisited in that sweep, not in an unbounded tight loop.
  if(signal?.aborted) return {...result,stopped:true};
  if(identities.length<limit) result.nextAfter=null;
  return result;
}
