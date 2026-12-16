import { randomUUID } from 'node:crypto';
import type { AtProjectionWriteReservation } from './PostgresAtProjectionWriteReservations.js';

export interface AtProjectionReservationStore {
  reserve(did:string,revision:string,writeId:string):Promise<AtProjectionWriteReservation|null>;
  settleConfirmed(reservation:AtProjectionWriteReservation):Promise<boolean>;
}
interface SourceIdentity { readonly did:string; readonly revision:string; }
interface ProjectionPlan<T,S extends SourceIdentity> { event:T; source:Readonly<S>; }

/** Shared reservation lifecycle for already validated and snapshotted candidates.
 * Unknown receipts stay durable. A dispatched write is never raced against
 * cancellation; only confirmed completion permits settlement.
 * No authorization, live scheduling, or alias resolution is provided here. */
export async function runReservedAtProjection<T,S extends SourceIdentity>(
  reservations:AtProjectionReservationStore,plans:readonly ProjectionPlan<T,S>[],
  signal:AbortSignal,currentEligibility:(plan:ProjectionPlan<T,S>,signal:AbortSignal)=>Promise<boolean>,
  write:(rows:T[])=>Promise<void>,refused:()=>Error,
):Promise<void>{
  signal.throwIfAborted();
  if(plans.length<1||plans.length>100)throw refused();
  const active:AtProjectionWriteReservation[]=[];
  const settle=async()=>{
    let complete=true;
    for(const reservation of active){
      try{if(await reservations.settleConfirmed(reservation)!==true)complete=false;}
      catch{complete=false;}
    }
    if(!complete)throw refused();
  };
  try{
    for(const plan of plans){
      signal.throwIfAborted();
      if(await currentEligibility(plan,signal)!==true)throw refused();
      signal.throwIfAborted();
      const writeId=randomUUID();
      const reservation=await reservations.reserve(plan.source.did,plan.source.revision,writeId);
      if(!reservation||reservation.did!==plan.source.did||reservation.writeId!==writeId)throw refused();
      active.push(Object.freeze({...reservation}));
    }
    for(const plan of plans){
      signal.throwIfAborted();
      if(await currentEligibility(plan,signal)!==true)throw refused();
    }
    signal.throwIfAborted();
  }catch(error){
    await settle();
    throw error;
  }
  await write(plans.map(plan=>plan.event));
  await settle();
  signal.throwIfAborted();
}
