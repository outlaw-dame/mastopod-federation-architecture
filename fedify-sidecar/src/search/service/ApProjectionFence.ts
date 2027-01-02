import type { Pool } from 'pg';
import { matchesApOriginConsent, PostgresApOriginConsentReader, type ApOriginEvidence, type ApOriginIdentity, type ApOriginState } from './ApOriginConsent.js';

export interface ApProjectionWriteReservation extends ApOriginIdentity {
  readonly digest:string;
  readonly generation:string;
  readonly writeId:string;
  readonly writeEpoch:string;
}
export interface ApPurgeReceipt extends ApOriginIdentity { readonly epoch:string; }
const invalid=()=>Error('Invalid AP projection fence evidence');
const validEpoch=(v:unknown):v is string=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/u.test(v)&&(v.length<19||v<='9223372036854775807');
const validId=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
const validDigest=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
function scope(identity:ApOriginIdentity):ApOriginIdentity{
  if(!identity||typeof identity.actorUri!=='string'||typeof identity.objectUri!=='string'||
    Buffer.byteLength(identity.actorUri)>2048||Buffer.byteLength(identity.objectUri)>2048)throw invalid();
  // The observer established canonical identity. SQL matches both exact keys.
  return {actorUri:identity.actorUri,objectUri:identity.objectUri};
}

/** Inactive restricted writer. Caller must independently verify current source
 * and exact projection binding before reserve and again before dispatch.
 * Never settle on timeout, uncertain/partial effect or lost receipt. A known
 * no-dispatch is a definitive outcome. No lease expiry or implicit recovery.
 */
export class PostgresApProjectionWriteReservations {
  constructor(private readonly pool:Pool){}
  async reserve(state:ApOriginState,evidence:ApOriginEvidence|null,writeId:string):Promise<ApProjectionWriteReservation|null>{
    if(!validId(writeId))throw invalid();
    if(!matchesApOriginConsent(state,evidence))return null;
    const {actorUri,objectUri,digest,generation}=state;
    const result=await this.pool.query<{epoch:unknown}>(
      'SELECT papel_search_consent.reserve_ap_projection_write($1,$2,$3,$4::bigint,$5::uuid) AS epoch',
      [actorUri,objectUri,digest,generation,writeId]);
    if(result.rows.length!==1)throw invalid();
    const epoch=result.rows[0]?.epoch;
    if(epoch===null)return null;
    if(!validEpoch(epoch))throw invalid();
    return Object.freeze({actorUri,objectUri,digest,generation,writeId,writeEpoch:epoch});
  }
  async settleConfirmed(reservation:ApProjectionWriteReservation):Promise<boolean>{
    const {actorUri,objectUri}=scope(reservation);
    if(!validDigest(reservation.digest)||!validEpoch(reservation.generation)||
      !validId(reservation.writeId)||!validEpoch(reservation.writeEpoch))throw invalid();
    const result=await this.pool.query<{changed:unknown}>(
      'SELECT papel_search_consent.settle_ap_projection_write($1,$2,$3,$4::bigint,$5::uuid,$6::bigint) AS changed',
      [actorUri,objectUri,reservation.digest,reservation.generation,reservation.writeId,reservation.writeEpoch]);
    if(result.rows.length!==1||typeof result.rows[0]?.changed!=='boolean')throw invalid();
    return result.rows[0].changed;
  }
}

/** Exact pending purge epoch. Acknowledge ONLY after definitive deletion and
 * verified absence of the canonical projection(s). Scope is AP object-only;
 * an alias, bridged copy, or another protocol's document is NOT a binding.
 * Unknown or incomplete physical deletion must never acknowledge. This
 * primitive is only for sticky denial, not regrant or actor-wide purge.
 */
export class PostgresApProjectionPurge {
  constructor(private readonly pool:Pool){}
  async pending(identity:ApOriginIdentity):Promise<ApPurgeReceipt|null>{
    const {actorUri,objectUri}=scope(identity);
    const result=await this.pool.query<{epoch:unknown}>(
      'SELECT papel_search_consent.read_ap_pending_purge($1,$2) AS epoch',[actorUri,objectUri]);
    if(result.rows.length!==1)throw invalid();
    const epoch=result.rows[0]?.epoch;
    if(epoch===null)return null;
    if(!validEpoch(epoch))throw invalid();
    return Object.freeze({actorUri,objectUri,epoch});
  }
  async acknowledgeConfirmed(receipt:ApPurgeReceipt):Promise<boolean>{
    const {actorUri,objectUri}=scope(receipt);
    if(!validEpoch(receipt.epoch))throw invalid();
    const result=await this.pool.query<{changed:unknown}>(
      'SELECT papel_search_consent.acknowledge_ap_purge($1,$2,$3::bigint) AS changed',[actorUri,objectUri,receipt.epoch]);
    if(result.rows.length!==1||typeof result.rows[0]?.changed!=='boolean')throw invalid();
    return result.rows[0].changed;
  }
}

/** Candidate eligibility predicate for an exact projection stamp and fresh
 * verified origin evidence. Not a lease: call at the eventual disclosure
 * boundary. Unavailable/unknown evidence (null) refuses; DB errors propagate
 * so the caller MUST fail closed. This is not wired to search/read surfaces.
 * A caller must bind the stamp to the actual document, not to a stale cache,
 * alias or event. No document stamping or batch integration in this phase.
 */
export async function apProjectionReadEligible(reader:PostgresApOriginConsentReader,projection:ApOriginState,
  currentEvidence:ApOriginEvidence|null):Promise<boolean>{
  if(!matchesApOriginConsent(projection,currentEvidence))return false;
  const current=await reader.read(projection);
  return matchesApOriginConsent(current,currentEvidence)&&current?.generation===projection.generation;
}
