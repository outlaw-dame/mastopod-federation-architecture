import { randomUUID } from 'node:crypto';
import type { SearchPublicUpsertV1 } from '../events/SearchEvents.js';
import type { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import type { AtProjectionWriteReservation } from './PostgresAtProjectionWriteReservations.js';

interface ReservationStore {
  reserve(did:string, revision:string, writeId:string):Promise<AtProjectionWriteReservation|null>;
  settleConfirmed(reservation:AtProjectionWriteReservation):Promise<boolean>;
}
export interface VerifiedAtContentEvidence {
  readonly did:string;
  readonly revision:string;
  readonly uri:string;
  readonly cid:string;
}
type CurrentEligibility=(evidence:Readonly<VerifiedAtContentEvidence>,signal:AbortSignal)=>Promise<boolean>;
const validDid=(s:unknown):s is string=>typeof s==='string'&&Buffer.byteLength(s)<=2048&&/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(s);
const validRev=(s:unknown):s is string=>typeof s==='string'&&/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u.test(s);
const validText=(s:unknown,max:number):s is string=>typeof s==='string'&&s.length>0&&Buffer.byteLength(s)<=max;
const refused=()=>new Error('AT content projection admission unavailable');

/**
 * Composes the canonical content writer with the durable reservation store.
 * The evidence MUST come from trusted verified source processing, never a
 * client request, a receipt timestamp, an alias or an unsigned origin fetch.
 * The eligibility callback independently verifies current source state.
 * This candidate covers a single content upsert; bulk and author writes,
 * cross-protocol aliases and recovery scheduling need separate qualification.
 * Do not attach it to a live consumer until all write paths are fenced.
 */
export class FencedAtContentWriter {
  constructor(private readonly reservations:ReservationStore,
    private readonly writer:Pick<PublicContentIndexWriter,'onUpsert'>,
    private readonly currentEligibility:CurrentEligibility){}
  async onUpsert(event:SearchPublicUpsertV1,evidence:VerifiedAtContentEvidence,signal:AbortSignal):Promise<void>{
    signal.throwIfAborted();
    if(!evidence||!validDid(evidence.did)||!validRev(evidence.revision)||!validText(evidence.uri,2048)||
      !evidence.uri.startsWith('at://'+evidence.did+'/')||!validText(evidence.cid,512)||
      !event||event.protocolSource!=='at'||event.upsertKind!=='full'||event.sourceKind!=='remote'||
      event.canonicalContentId!==undefined||event.bridge!==undefined||event.author?.apUri!==undefined||
      event.author?.canonicalId!==undefined||event.at?.did!==evidence.did||event.author?.did!==evidence.did||
      event.at?.uri!==evidence.uri||event.at?.cid!==evidence.cid||event.stableDocId!=='at:'+evidence.uri)throw refused();
    const snapshot=structuredClone(event);
    const source=Object.freeze({...evidence});
    if(await this.currentEligibility(source,signal)!==true)throw refused();
    signal.throwIfAborted();
    const writeId=randomUUID();
    const reservation=await this.reservations.reserve(source.did,source.revision,writeId);
    if(!reservation)throw refused();
    if(reservation.did!==source.did||reservation.writeId!==writeId)throw refused();
    // No write was started: exact settlement is safe on a failed second check.
    // A failure to settle is itself ambiguous and must remain outstanding.
    try{
      signal.throwIfAborted();
      if(await this.currentEligibility(source,signal)!==true)throw refused();
      signal.throwIfAborted();
    }catch(error){
      if(await this.reservations.settleConfirmed(reservation)!==true)throw refused();
      throw error;
    }
    // Never settle on writer failure or a timed-out caller. The writer can
    // have completed a partial operation, so leave its durable record intact.
    // Await the actual operation, not a race against a caller deadline.
    await this.writer.onUpsert(snapshot);
    if(await this.reservations.settleConfirmed(reservation)!==true)throw refused();
    signal.throwIfAborted();
  }
}
