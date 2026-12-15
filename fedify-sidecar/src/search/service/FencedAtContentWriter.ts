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
 * This candidate covers single and bounded bulk remote content upserts;
 * author writes, cross-protocol aliases and recovery scheduling remain gates.
 * Do not attach it to a live consumer until all write paths are fenced.
 */
export class FencedAtContentWriter {
  constructor(private readonly reservations:ReservationStore,
    private readonly writer:Pick<PublicContentIndexWriter,'onUpsert'>&Partial<Pick<PublicContentIndexWriter,'onUpsertBatch'>>,
    private readonly currentEligibility:CurrentEligibility){}
  async onUpsert(event:SearchPublicUpsertV1,evidence:VerifiedAtContentEvidence,signal:AbortSignal):Promise<void>{
    await this.run([{event,evidence}],signal,async rows=>this.writer.onUpsert(rows[0]!));
  }

  /** Use the existing bulk writer. A non-transactional failure can leave any
   * subset committed, so no reservation is settled on an ambiguous batch. */
  async onUpsertBatch(items:readonly {event:SearchPublicUpsertV1;evidence:VerifiedAtContentEvidence}[],
    signal:AbortSignal):Promise<void>{
    if(!this.writer.onUpsertBatch)throw refused();
    await this.run(items,signal,async rows=>this.writer.onUpsertBatch!(rows));
  }

  private validate(event:SearchPublicUpsertV1,evidence:VerifiedAtContentEvidence):void{
    if(!evidence||!validDid(evidence.did)||!validRev(evidence.revision)||!validText(evidence.uri,2048)||
      !evidence.uri.startsWith('at://'+evidence.did+'/')||!validText(evidence.cid,512)||
      !event||event.protocolSource!=='at'||event.upsertKind!=='full'||event.sourceKind!=='remote'||
      event.canonicalContentId!==undefined||event.bridge!==undefined||event.author?.apUri!==undefined||
      event.author?.canonicalId!==undefined||event.at?.did!==evidence.did||event.author?.did!==evidence.did||
      event.at?.uri!==evidence.uri||event.at?.cid!==evidence.cid||event.stableDocId!=='at:'+evidence.uri)throw refused();

  }

  private async run(items:readonly {event:SearchPublicUpsertV1;evidence:VerifiedAtContentEvidence}[],
    signal:AbortSignal,write:(rows:SearchPublicUpsertV1[])=>Promise<void>):Promise<void>{
    signal.throwIfAborted();
    if(!Array.isArray(items)||items.length<1||items.length>100)throw refused();
    const identities=new Set<string>();
    // Validate and snapshot the entire batch before any reservation.
    const plans=Array.from(items,(item,index)=>{
      if(!Object.hasOwn(items,index)||!item)throw refused();
      this.validate(item.event,item.evidence);
      if(identities.has(item.evidence.uri))throw refused();
      identities.add(item.evidence.uri);
      return {event:structuredClone(item.event),source:Object.freeze({...item.evidence})};
    });
    const active:AtProjectionWriteReservation[]=[];
    const settle=async()=>{
      let complete=true;
      // Attempt every exact receipt even if one settlement fails.
      // Unknown settlements stay durable and are never assumed complete.
      for(const reservation of active){
        try{if(await this.reservations.settleConfirmed(reservation)!==true)complete=false;}
        catch{complete=false;}
      }
      if(!complete)throw refused();
    };
    try{
      for(const plan of plans){
        signal.throwIfAborted();
        if(await this.currentEligibility(plan.source,signal)!==true)throw refused();
        signal.throwIfAborted();
        const writeId=randomUUID();
        const reservation=await this.reservations.reserve(plan.source.did,plan.source.revision,writeId);
        if(!reservation||reservation.did!==plan.source.did||reservation.writeId!==writeId)throw refused();
        active.push(Object.freeze({...reservation}));
      }
      // Recheck all admissions immediately before the actual writer.
      for(const plan of plans){
        signal.throwIfAborted();
        if(await this.currentEligibility(plan.source,signal)!==true)throw refused();
      }
      signal.throwIfAborted();
    }catch(error){
      // No projection was dispatched; settle only known exact reservations.
      await settle();
      throw error;
    }
    // Await the actual operation, not a race against a caller deadline.
    // Any writer rejection leaves all reservations for reconciliation.
    await write(plans.map(plan=>plan.event));
    await settle();
    signal.throwIfAborted();
  }
}
