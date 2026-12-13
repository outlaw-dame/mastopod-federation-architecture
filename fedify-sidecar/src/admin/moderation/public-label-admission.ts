import {createHash} from "node:crypto";
import * as dagCbor from "@ipld/dag-cbor";
import type {AtLabel} from "./types.js";
import {encodeVerifiedLabelFrame} from "./label-stream-frame.js";
import {decodeCompactLabelSignature,toCanonicalLabelObject} from "./label-signature.js";
import type {LabelAuthorityKey} from "./label-authority-generation.js";

type Event={readonly seq:number;readonly frame:Uint8Array};
export interface PublicLabelAdmission {
  label:(label:AtLabel,signal:AbortSignal)=>Promise<boolean>;
  frame:(event:Event,signal:AbortSignal)=>Promise<boolean>;
}
export interface PublicLabelEvidence {
  /** Exact subject and signed label fingerprint from the independent
   * publication authority, never from a moderation decision or URI alone. */
  uri:string;cid?:string;src:string;digest:string;
  audience:"public"|"restricted"|"unknown";
  current:boolean;
}
export type PublicLabelEvidenceReader=(identity:Readonly<{uri:string;cid?:string;src:string;digest:string}>,signal:AbortSignal)=>Promise<PublicLabelEvidence|null>;
const HEADER=Buffer.from(dagCbor.encode({op:1,t:"#labels"}));
export function publicLabelIdentity(label:AtLabel){
  const signed={...toCanonicalLabelObject(label),sig:new Uint8Array(decodeCompactLabelSignature(label.sig))};
  return Object.freeze({uri:label.uri,...(label.cid!==undefined?{cid:label.cid}:{}),src:label.src,
    digest:createHash("sha256").update(dagCbor.encode(signed)).digest("hex")});
}
/** One strict admission contract shared by query and stream. No inferred
 * visibility from DID, AT URI, label value, signature or a search index.
 * The injected authority must independently establish exact public
 * publication and current eligibility; no production reader is supplied
 * here. No cached allow. Bounded concurrency even if a reader ignores abort.
 */
export function createPublicLabelAdmission(authority:LabelAuthorityKey,read:PublicLabelEvidenceReader,
  options:{maxPending?:number;timeoutMs?:number}={}):PublicLabelAdmission{
  const stable=Object.freeze({did:authority.did,key:authority.key});
  const max=options.maxPending??16,ms=options.timeoutMs??1500;
  if(!Number.isSafeInteger(max)||max<1||max>64||!Number.isSafeInteger(ms)||ms<1||ms>5000)
    throw Error("Invalid public label admission limits");
  let pending=0;
  async function label(candidate:AtLabel,signal:AbortSignal){
    if(signal.aborted||pending>=max)return false;
    let identity:ReturnType<typeof publicLabelIdentity>;
    try{
      encodeVerifiedLabelFrame(1,candidate,stable);
      identity=publicLabelIdentity(candidate);
      // Record labels need an exact record CID. A URI alone cannot bind
      // eligibility to the correct record version. Account labels must
      // have no record CID. Only canonical DID-addressed records qualify.
      if(identity.uri.startsWith("at://")){
        if(!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[^/]+\/[^/]+$/u.test(identity.uri)||!identity.cid)return false;
      }else if(identity.cid!==undefined)return false;
    }catch{return false;}
    const control=new AbortController();
    const combined=AbortSignal.any([signal,control.signal]);
    let timer:ReturnType<typeof setTimeout>|undefined;
    pending++;
    const work=Promise.resolve().then(()=>{combined.throwIfAborted();return read(identity,combined);});
    // Retain the capacity slot until the actual dependency settles.
    void work.then(()=>{pending--;},()=>{pending--;});
    let stopWait:()=>void=()=>{};
    try{
      const stop=new Promise<null>(resolve=>{
        stopWait=()=>resolve(null);
        combined.addEventListener("abort",stopWait,{once:true});
        timer=setTimeout(()=>control.abort(),ms);
        if(combined.aborted)stopWait();
      });
      const evidence=await Promise.race([work,stop]);
      return !combined.aborted&&evidence!==null&&evidence.audience==="public"&&evidence.current===true&&
        evidence.uri===identity.uri&&evidence.cid===identity.cid&&evidence.src===identity.src&&evidence.digest===identity.digest;
    }catch{return false;}
    finally{
      if(timer!==undefined)clearTimeout(timer);
      combined.removeEventListener("abort",stopWait);
    }
  }
  async function frame(event:Event,signal:AbortSignal){
    try{
      if(!Number.isSafeInteger(event.seq)||event.seq<1||event.frame.byteLength>16*1024)return false;
      const bytes=Buffer.from(event.frame);
      if(!bytes.subarray(0,HEADER.length).equals(HEADER))return false;
      const body=dagCbor.decode(bytes.subarray(HEADER.length)) as {seq:number;labels:AtLabel[]};
      if(body.seq!==event.seq||!Array.isArray(body.labels)||body.labels.length!==1)return false;
      const candidate=body.labels[0]!;
      if(!Buffer.from(encodeVerifiedLabelFrame(event.seq,candidate,stable)).equals(bytes))return false;
      return label(candidate,signal);
    }catch{return false;}
  }
  return Object.freeze({label,frame});
}
