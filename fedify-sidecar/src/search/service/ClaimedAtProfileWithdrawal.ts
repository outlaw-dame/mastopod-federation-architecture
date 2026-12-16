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
  await purger.authors.deleteByDid(did);
  const outcome=await claims.finishConfirmed(claim);
  if(outcome!=='acknowledged'&&outcome!=='pending')throw invalid();
  return outcome;
}
