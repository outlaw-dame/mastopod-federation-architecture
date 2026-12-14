import type { Pool } from 'pg';
export interface AtProjectionWriteReservation {
  readonly did:string;
  readonly writeId:string;
  readonly generation:string;
}
const validDid=(v:unknown):v is string=>typeof v==='string'&&Buffer.byteLength(v)<=2048&&/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(v);
const validRev=(v:unknown):v is string=>typeof v==='string'&&/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u.test(v);
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
const validGeneration=(v:unknown):v is string=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/u.test(v)&&(v.length<19||v<='9223372036854775807');

/** Candidate restricted writer capability, not a lease or current origin check.
 * Caller must provide independently verified source revision and current origin
 * eligibility. Never settle on timeout, transport ambiguity or an incomplete
 * OpenSearch receipt. A lost reservation response also requires reconciliation.
 * Recovery must not expire reservations by wall clock. No runtime wiring here.
 */
export class PostgresAtProjectionWriteReservations {
  constructor(private readonly pool:Pool){}
  async reserve(did:string,revision:string,writeId:string):Promise<AtProjectionWriteReservation|null>{
    if(!validDid(did)||!validRev(revision)||!validId(writeId))throw Error('Invalid projection reservation');
    const result=await this.pool.query<{generation:string|null}>(
      'SELECT papel_search_consent.reserve_projection_write($1,$2,$3::uuid) AS generation',[did,revision,writeId]);
    if(result.rows.length!==1)throw Error('Incomplete projection reservation evidence');
    const generation=result.rows[0]?.generation;
    if(generation===null)return null;
    if(!validGeneration(generation))throw Error('Invalid projection reservation evidence');
    return Object.freeze({did,writeId,generation});
  }
  async settleConfirmed(reservation:AtProjectionWriteReservation):Promise<boolean>{
    if(!reservation||!validDid(reservation.did)||!validId(reservation.writeId)||!validGeneration(reservation.generation))
      throw Error('Invalid projection reservation');
    const result=await this.pool.query<{changed:boolean}>(
      'SELECT papel_search_consent.settle_projection_write($1,$2::uuid,$3::bigint) AS changed',
      [reservation.did,reservation.writeId,reservation.generation]);
    if(result.rows.length!==1||typeof result.rows[0]?.changed!=='boolean')throw Error('Incomplete projection settlement evidence');
    return result.rows[0].changed;
  }
}
