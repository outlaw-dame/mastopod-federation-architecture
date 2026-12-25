import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { AtProfileProjectionPurger } from './AtProfileWithdrawalReconciler.js';

export interface AtPurgeClaim {
  readonly did:string;
  readonly claimId:string;
  readonly generation:string;
}
export type AtPurgeOutcome='acknowledged'|'pending'|'not_claimed';
export interface AtPurgeClaims {
  claim(did:string,claimId:string):Promise<AtPurgeClaim|null>;
  recordConfirmed(claim:AtPurgeClaim,step:'content'|'authors'):Promise<boolean>;
  finishConfirmed(claim:AtPurgeClaim):Promise<AtPurgeOutcome>;
}
const validDid=(v:unknown):v is string=>typeof v==='string'&&Buffer.byteLength(v)<=2048&&/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(v);
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
const validGeneration=(v:unknown):v is string=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/u.test(v)&&(v.length<19||v<='9223372036854775807');
const invalid=()=>new Error('Invalid durable purge claim evidence');

export class PostgresAtPurgeClaims implements AtPurgeClaims {
  constructor(private readonly pool:Pool){}
  async claim(did:string,claimId:string):Promise<AtPurgeClaim|null>{
    if(!validDid(did)||!validId(claimId))throw invalid();
    const result=await this.pool.query<{generation:string|null}>(
      'SELECT papel_search_consent.claim_profile_purge($1,$2::uuid) AS generation',[did,claimId]);
    if(result.rows.length!==1)throw invalid();
    const generation=result.rows[0]?.generation;
    if(generation===null)return null;
    if(!validGeneration(generation))throw invalid();
    return Object.freeze({did,claimId,generation});
  }
  async recordConfirmed(claim:AtPurgeClaim,step:'content'|'authors'):Promise<boolean>{
    if(!claim||!validDid(claim.did)||!validId(claim.claimId)||!validGeneration(claim.generation)||
      (step!=='content'&&step!=='authors'))throw invalid();
    const result=await this.pool.query<{recorded:boolean}>(
      'SELECT papel_search_consent.record_profile_purge_step($1,$2::uuid,$3::bigint,$4) AS recorded',
      [claim.did,claim.claimId,claim.generation,step]);
    if(result.rows.length!==1||typeof result.rows[0]?.recorded!=='boolean')throw invalid();
    return result.rows[0].recorded;
  }
  async listConfirmed(after:string|null,limit:number):Promise<AtPurgeClaim[]>{
    if((after!==null&&!validDid(after))||!Number.isSafeInteger(limit)||limit<1||limit>100)throw invalid();
    const result=await this.pool.query<{did:string;claim_id:string;generation:string}>(
      'SELECT * FROM papel_search_consent.list_confirmed_profile_purges($1,$2)',[after,limit]);
    if(result.rows.length>limit)throw invalid();
    let previous=after;
    return result.rows.map(row=>{
      if(!validDid(row.did)||!validId(row.claim_id)||!validGeneration(row.generation)||(previous!==null&&row.did<=previous))throw invalid();
      previous=row.did;
      return Object.freeze({did:row.did,claimId:row.claim_id,generation:row.generation});
    });
  }
  async finishConfirmed(claim:AtPurgeClaim):Promise<AtPurgeOutcome>{
    if(!claim||!validDid(claim.did)||!validId(claim.claimId)||!validGeneration(claim.generation))throw invalid();
    const result=await this.pool.query<{outcome:AtPurgeOutcome}>(
      'SELECT papel_search_consent.finish_profile_purge($1,$2::uuid,$3::bigint,true) AS outcome',
      [claim.did,claim.claimId,claim.generation]);
    const outcome=result.rows[0]?.outcome;
    if(result.rows.length!==1||(outcome!=='acknowledged'&&outcome!=='pending'&&outcome!=='not_claimed'))throw invalid();
    return outcome;
  }
}

/** Internal candidate. No automatic retry or release after an uncertain claim
 * or deletion. Once admitted, await both actual operations even on cancellation.
 * A failed or missing receipt retains the claim for independent reconciliation.
 * Requires isolated schema cutover and definitive deletion-receipt semantics. */
export async function reconcileClaimedAtProfileWithdrawal(
  did:string,claims:AtPurgeClaims,purger:AtProfileProjectionPurger,signal:AbortSignal,
):Promise<AtPurgeOutcome>{
  signal.throwIfAborted();
  if(!validDid(did))throw invalid();
  const claimId=randomUUID();
  const response=await claims.claim(did,claimId);
  if(response===null)return 'not_claimed';
  if(!response||response.did!==did||response.claimId!==claimId||!validGeneration(response.generation))throw invalid();
  const claim=Object.freeze({...response});
  // An admitted claim must not be abandoned just because the caller cancelled.
  // Do not race a timeout against a dispatched deletion.
  await purger.content.deleteByAuthor({did});
  if(await claims.recordConfirmed(claim,'content')!==true)throw invalid();
  await purger.authors.deleteByDid(did);
  if(await claims.recordConfirmed(claim,'authors')!==true)throw invalid();
  const outcome=await claims.finishConfirmed(claim);
  if(outcome!=='acknowledged'&&outcome!=='pending')throw invalid();
  return outcome;
}

/** Recover only fully recorded completions. No OpenSearch operations are
 * dispatched here, and the database independently checks both receipts.
 * Unknown or partially recorded operations remain blocked for reconciliation. */
export async function settleRecordedPurgePage(
  store:Pick<PostgresAtPurgeClaims,'listConfirmed'|'finishConfirmed'>,
  after:string|null,limit:number,signal:AbortSignal,
):Promise<{examined:number;acknowledged:number;pending:number;unavailable:number;nextAfter:string|null}>{
  if((after!==null&&!validDid(after))||!Number.isSafeInteger(limit)||limit<1||limit>100)throw invalid();
  signal.throwIfAborted();
  const rows=await store.listConfirmed(after,limit);
  if(!Array.isArray(rows)||rows.length>limit)throw invalid();
  let previous=after;
  const claims=rows.map(row=>{
    if(!row||!validDid(row.did)||!validId(row.claimId)||!validGeneration(row.generation)||
      (previous!==null&&row.did<=previous))throw invalid();
    previous=row.did;
    return Object.freeze({did:row.did,claimId:row.claimId,generation:row.generation});
  });
  const result={examined:0,acknowledged:0,pending:0,unavailable:0,nextAfter:after};
  for(const claim of claims){
    if(signal.aborted)return result;
    try{
      const outcome=await store.finishConfirmed(claim);
      if(outcome==='acknowledged')result.acknowledged++;
      else if(outcome==='pending'||outcome==='not_claimed')result.pending++;
      else result.unavailable++;
    }catch{result.unavailable++;}
    result.examined++;
    result.nextAfter=claim.did;
  }
  if(!signal.aborted&&claims.length<limit)result.nextAfter=null;
  return result;
}
