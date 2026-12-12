import type { KeyObject } from "node:crypto";
import type { AtLabel } from "./types.js";
import { encodeVerifiedLabelFrame } from "./label-stream-frame.js";

type Event = { seq:number; label:AtLabel };
type ReplayPage = { events:Event[]; cursor:number; head:number };
export type LabelHistoryReader = (cursor:number,limit:number)=>Promise<ReplayPage>;

const MAX_PROOF_EVENTS=2048;
const MAX_FRAME_BYTES=4*1024*1024;
const PAGE=128;

/** Shared local canonical timestamp and negation tuple for proof and index. */
export function labelNegationIdentity(label:AtLabel){
  const cts=Date.parse(label.cts);
  if(!Number.isFinite(cts)||new Date(cts).toISOString()!==label.cts)throw new Error("Unsupported label timestamp precision");
  return {cts,key:JSON.stringify([label.src,label.uri,label.val]),neg:label.neg===true};
}

/**
 * Bounded, offline qualification of historical negation semantics. Not a
 * subscription implementation, not a per-client full-history scan.
 * The reader must be the immutable authoritative sequence store, with no
 * destructive maintenance or key rotation during this proof. The key must
 * already have been authenticated against the labeler DID. No output is
 * returned until every event through the captured head has been verified.
 * A production path needs a durable indexed projection, bounded live
 * transition and key-generation/migration fencing.
 */
export async function proveVerifiedLabelBackfill(
  read:LabelHistoryReader, authority:{did:string;key:KeyObject}, cursor=0,
):Promise<{ head:number; events:{seq:number;frame:Uint8Array}[] }> {
  if(!Number.isSafeInteger(cursor)||cursor<0)throw new Error("Invalid label backfill cursor");
  const first=await read(0,1);
  const head=first.head;
  if(!Number.isSafeInteger(head)||head<0||head>MAX_PROOF_EVENTS)throw new Error("Label backfill exceeds proof bound");
  if(cursor>head)throw new Error("Label backfill cursor ahead");
  const negatedAt=new Map<string,number>();
  const records:{seq:number;frame:Uint8Array;key:string;cts:number;neg:boolean}[]=[];
  let totalBytes=0, position=0;
  while(position<head){
    const requested=position===0?1:Math.min(PAGE,head-position);
    const page=position===0?first:await read(position,requested);
    if(!Number.isSafeInteger(page.head)||page.head!==head||!Array.isArray(page.events)||
      page.events.length!==requested||page.cursor!==position+requested)
      throw new Error("Label history changed or incomplete during proof");
    for(const event of page.events){
      if(event.seq!==position+1)throw new Error("Noncontiguous label backfill");
      const label=event.label;
      const frame=encodeVerifiedLabelFrame(event.seq,label,authority);
      const {cts,key,neg}=labelNegationIdentity(label);
      if(neg)negatedAt.set(key,Math.max(negatedAt.get(key)??-Infinity,cts));
      if(event.seq>cursor){
        totalBytes+=frame.byteLength;
        if(totalBytes>MAX_FRAME_BYTES)throw new Error("Label backfill proof byte bound exceeded");
        records.push({seq:event.seq,frame,key,cts,neg});
      }
      position++;
    }
  }
  if(head===0&&(!Array.isArray(first.events)||first.events.length!==0||first.cursor!==0))
    throw new Error("Contradictory empty label history");
  // The spec negates the source/subject/value tuple, regardless of CID.
  // At equal timestamps suppress conservatively; no positive label at that
  // timestamp can prove it was created after the negation.
  return {head,events:records.filter(row=>row.neg||row.cts>(negatedAt.get(row.key)??-Infinity))
    .map(({seq,frame})=>({seq,frame}))};
}
