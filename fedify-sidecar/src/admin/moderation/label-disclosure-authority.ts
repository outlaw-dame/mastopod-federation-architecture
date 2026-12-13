import {CID} from "multiformats/cid";
import type {PublicLabelEvidenceReader} from "./public-label-admission.js";

type Identity=Parameters<PublicLabelEvidenceReader>[0];
/** Authoritative origin visibility epoch, not an index watermark or a
 * moderation decision. The source must invalidate this epoch when public
 * eligibility changes, including a public -> private -> public cycle. */
export interface SubjectDisclosureState {
  uri:string;cid?:string;authority:string;epoch:string;
  audience:"public"|"restricted"|"unknown";current:boolean;
}
export type CurrentSubjectDisclosureReader=(subject:Readonly<{uri:string;cid?:string}>,signal:AbortSignal)=>Promise<SubjectDisclosureState|null>;
export interface DisclosureDecision {
  identity:Identity;operationId:string;expectedRevision:0|1;
  decision:"allow"|"revoke";
  /** Exact provider-owned visibility epoch reviewed by the independent
   * disclosure authority. Revocation never requires source availability. */
  subjectEpoch?:string;
}
interface Receipt {
  identity:Identity;authority:string;operationId:string;revision:1|2;
  decision:"allow"|"revoke";subjectEpoch:string|null;
}
const DID=/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/u;
const RECORD=/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*){2,}\/[a-zA-Z0-9._~:-]{1,512}$/u;
const HEX=/^[a-f0-9]{64}$/u;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TOKEN=/^[a-zA-Z0-9:._-]{1,200}$/u;
function refuse():never{throw Error("Public label disclosure authority refused");}
function canonicalIdentity(value:Identity):Identity{
  if(!value||typeof value!=="object"||typeof value.uri!=="string"||value.uri.length>2048||
    typeof value.src!=="string"||value.src.length>2048||!DID.test(value.src)||
    typeof value.digest!=="string"||!HEX.test(value.digest))refuse();
  if(DID.test(value.uri)){
    if(value.cid!==undefined)refuse();
  }else{
    if(!RECORD.test(value.uri)||typeof value.cid!=="string"||value.cid.length>256)refuse();
    if(CID.parse(value.cid).toString()!==value.cid)refuse();
    const key=value.uri.split("/").at(-1);
    if(key==="."||key==="..")refuse();
  }
  return Object.freeze({uri:value.uri,...(value.cid!==undefined?{cid:value.cid}:{}),src:value.src,digest:value.digest});
}
const sameIdentity=(a:Identity,b:Identity)=>a.uri===b.uri&&a.cid===b.cid&&a.src===b.src&&a.digest===b.digest;
function canonicalReceipt(receipt:Receipt):Receipt{
  const identity=canonicalIdentity(receipt.identity);
  if(typeof receipt.authority!=="string"||!TOKEN.test(receipt.authority)||
    typeof receipt.operationId!=="string"||!UUID.test(receipt.operationId)||
    (receipt.revision!==1&&receipt.revision!==2)||
    (receipt.decision!=="allow"&&receipt.decision!=="revoke")||
    (receipt.decision==="allow"&&(receipt.revision!==1||typeof receipt.subjectEpoch!=="string"||!TOKEN.test(receipt.subjectEpoch)))||
    (receipt.decision==="revoke"&&receipt.subjectEpoch!==null))refuse();
  return Object.freeze({identity,authority:receipt.authority,operationId:receipt.operationId,revision:receipt.revision,
    decision:receipt.decision,subjectEpoch:receipt.subjectEpoch});
}
function decode(raw:string):Receipt{
  if(Buffer.byteLength(raw)>8192)refuse();
  const receipt=canonicalReceipt(JSON.parse(raw) as Receipt);
  if(JSON.stringify(receipt)!==raw)refuse(); // exact canonical stored schema, no extra fields
  return receipt;
}
// Each digest has at most two immutable receipt fields. There is no
// duplicate mutable head: current = rev2 ?? rev1, read in one HMGET.
// Exact pair CAS prevents changing either historical or current receipt.
const CAS=`
local rows=redis.call('HMGET',KEYS[1],ARGV[1],ARGV[2])
if (rows[1] or '')~=ARGV[3] or (rows[2] or '')~=ARGV[4] then return 0 end
local field=ARGV[5]
if field~=ARGV[1] and field~=ARGV[2] then return redis.error_reply('LABEL_DISCLOSURE_RECEIPT_FIELD') end
if redis.call('HEXISTS',KEYS[1],field)==1 then return redis.error_reply('LABEL_DISCLOSURE_RECEIPT_OCCUPIED') end
redis.call('HSET',KEYS[1],field,ARGV[6])
return 1
`;
interface ReceiptReader {
  hmget(key:string,...fields:string[]):Promise<(string|null)[]>;
}
interface ReceiptWriter extends ReceiptReader {
  eval(script:string,numKeys:number,...args:string[]):Promise<unknown>;
}
interface AuthorityOptions {
  namespace:string;sourceAuthority:string;readSubject:CurrentSubjectDisclosureReader;
}
function authorityContext(options:AuthorityOptions){
  if(typeof options.namespace!=="string"||!/^[a-zA-Z0-9:_-]{1,120}$/u.test(options.namespace)||
    typeof options.sourceAuthority!=="string"||!TOKEN.test(options.sourceAuthority))refuse();
  const key="label-disclosure-authority:v1:"+options.namespace;
  const authority=options.sourceAuthority,readSubject=options.readSubject;
  async function sourceCurrent(identity:Identity,epoch:string,signal:AbortSignal){
    signal.throwIfAborted();
    const current=await readSubject(Object.freeze({uri:identity.uri,...(identity.cid!==undefined?{cid:identity.cid}:{})}),signal);
    signal.throwIfAborted();
    return current!==null&&current.authority===authority&&current.epoch===epoch&&current.current===true&&
      current.audience==="public"&&current.uri===identity.uri&&current.cid===identity.cid;
  }
  const fields=(identity:Identity)=>[identity.digest+":1",identity.digest+":2"] as const;
  async function receipts(redis:ReceiptReader,identity:Identity){
    const rows=await redis.hmget(key,...fields(identity));
    if(!Array.isArray(rows)||rows.length!==2||rows.some(row=>row!==null&&typeof row!=="string"))refuse();
    const [first,second]=rows;
    const initial=first===null?null:decode(first!);
    const final=second===null?null:decode(second!);
    if(initial&&(initial.revision!==1||initial.authority!==authority||!sameIdentity(initial.identity,identity)))refuse();
    if(final&&(!initial||initial.decision!=="allow"||final.revision!==2||final.decision!=="revoke"||
      final.authority!==authority||!sameIdentity(final.identity,identity)||initial.operationId===final.operationId))refuse();
    return {first:first??null,second:second??null,current:final??initial};
  }
  return {key,authority,sourceCurrent,fields,receipts};
}
type ReceiptPair={first:string|null;second:string|null};
const samePair=(a:ReceiptPair,b:ReceiptPair)=>a.first===b.first&&a.second===b.second;
/** Read-only capability. Production connection must have only the exact
 * independent receipt namespace's HMGET permission. No label store or
 * decision writer is needed by public query/subscription processes.
 */
export function createRedisLabelDisclosureReader(options:AuthorityOptions&{redis:ReceiptReader}):PublicLabelEvidenceReader{
  const {receipts,sourceCurrent}=authorityContext(options),redis=options.redis;
  return async(input,signal)=>{
    try{
      signal.throwIfAborted();
      const identity=canonicalIdentity(input),before=await receipts(redis,identity),receipt=before.current;
      if(!receipt||receipt.decision!=="allow"||!receipt.subjectEpoch)return null;
      if(!await sourceCurrent(identity,receipt.subjectEpoch,signal))return null;
      const after=await receipts(redis,identity);
      signal.throwIfAborted();
      if(!samePair(before,after))return null;
      return Object.freeze({...identity,audience:"public",current:true});
    }catch{return null;}
  };
}
/** Separate write capability. Only independently authenticated provider
 * policy code may hold it; the caller must authorize the operator and
 * exact disclosure before calling. Never infer allow from a label
 * signature, index result, or anonymous reachability.
 *
 * Two immutable receipts maximum per exact signed digest. No raw label,
 * report details, duplicate subject visibility state, or cached allow.
 * "committed-current" confirms the receipt, not ongoing source visibility;
 * every disclosure uses the separate reader and fresh origin evidence.
 */
export function createRedisLabelDisclosureWriter(options:AuthorityOptions&{redis:ReceiptWriter}){
  const {key,authority,fields,receipts,sourceCurrent}=authorityContext(options),redis=options.redis;
  async function applyDecision(input:DisclosureDecision,signal:AbortSignal):Promise<"committed-current"|"conflict"|"reconciliation-required">{
    signal.throwIfAborted();
    const identity=canonicalIdentity(input.identity);
    const {expectedRevision,operationId,decision,subjectEpoch}=input;
    if((expectedRevision!==0&&expectedRevision!==1)||typeof operationId!=="string"||!UUID.test(operationId)||
      (decision!=="allow"&&decision!=="revoke")||
      (decision==="allow"&&(expectedRevision!==0||typeof subjectEpoch!=="string"||!TOKEN.test(subjectEpoch)))||
      (decision==="revoke"&&subjectEpoch!==undefined))refuse();
    const next=canonicalReceipt({identity,authority,operationId,revision:expectedRevision===0?1:2,decision,
      subjectEpoch:decision==="allow"?subjectEpoch!:null});
    const raw=JSON.stringify(next),before=await receipts(redis,identity),current=before.current;
    const target=expectedRevision===0?"first":"second";
    if(before[target]===raw&&current?.revision===next.revision){
      if(decision==="allow"&&!await sourceCurrent(identity,subjectEpoch!,signal))return "conflict";
      const confirmed=await receipts(redis,identity);
      signal.throwIfAborted();
      return samePair(before,confirmed)?"committed-current":"conflict";
    }
    if((current?.revision??0)!==expectedRevision||current?.decision==="revoke"||current?.operationId===operationId)
      return "conflict";
    if(decision==="allow"&&!await sourceCurrent(identity,subjectEpoch!,signal))return "conflict";
    signal.throwIfAborted();
    const [first,second]=fields(identity);
    try{
      const result=await redis.eval(CAS,1,key,first,second,before.first??"",before.second??"",target==="first"?first:second,raw);
      if(result===0)return "conflict";
      if(result!==1)return "reconciliation-required";
    }catch{ /* Verify only the exact committed operation; never blindly repeat. */ }
    try{
      const confirmed=await receipts(redis,identity);
      // A cancellation after a possible write must not claim rollback.
      if(signal.aborted||!samePair(confirmed,{...before,[target]:raw}))return "reconciliation-required";
      return "committed-current";
    }catch{return "reconciliation-required";}
  }
  return Object.freeze({applyDecision});
}
