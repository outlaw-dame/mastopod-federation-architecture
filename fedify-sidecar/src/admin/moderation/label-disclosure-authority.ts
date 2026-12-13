import type {Redis} from "ioredis";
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
// One exact compare-and-set on the independent decision store. Revocation
// is terminal for this immutable signed digest. A stale allow can never
// overwrite a tombstone, even following restart or a lost acknowledgement.
const CAS=`
local before=redis.call('HGET',KEYS[1],ARGV[1])
if before==ARGV[3] then return 1 end
if (before or '')~=ARGV[2] then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],ARGV[3])
return 1
`;
/** Explicit independent disclosure authority. Only provider policy code
 * may hold the decision writer; it must authorize the operator and exact
 * public release before calling applyDecision. A label signature, content
 * being indexed, or anonymous reachability never mints an allow receipt.
 *
 * This stores disclosure decisions, NOT copies of content, private report
 * reasons, moderation actions or origin visibility state. Reader checks
 * the authoritative origin's current visibility epoch on EVERY admission
 * and rereads the exact receipt after external I/O. No cached allow.
 *
 * Use a separately authorized durable connection and namespace; this
 * candidate is not a route, production credential provisioning, or an
 * implementation of the origin visibility authority itself.
 */
export function createRedisLabelDisclosureAuthority(options:{
  redis:Redis;namespace:string;sourceAuthority:string;readSubject:CurrentSubjectDisclosureReader
}){
  if(typeof options.namespace!=="string"||!/^[a-zA-Z0-9:_-]{1,120}$/u.test(options.namespace)||
    typeof options.sourceAuthority!=="string"||!TOKEN.test(options.sourceAuthority))refuse();
  const key="label-disclosure-authority:v1:"+options.namespace;
  const authority=options.sourceAuthority,redis=options.redis,readSubject=options.readSubject;
  async function sourceCurrent(identity:Identity,epoch:string,signal:AbortSignal){
    signal.throwIfAborted();
    const current=await readSubject(Object.freeze({uri:identity.uri,...(identity.cid!==undefined?{cid:identity.cid}:{})}),signal);
    signal.throwIfAborted();
    return current!==null&&current.authority===authority&&current.epoch===epoch&&current.current===true&&
      current.audience==="public"&&current.uri===identity.uri&&current.cid===identity.cid;
  }
  const readEvidence:PublicLabelEvidenceReader=async(input,signal)=>{
    try{
      signal.throwIfAborted();
      const identity=canonicalIdentity(input),before=await redis.hget(key,identity.digest);
      if(before===null)return null;
      const receipt=decode(before);
      if(receipt.authority!==authority||!sameIdentity(receipt.identity,identity)||receipt.decision!=="allow"||!receipt.subjectEpoch)
        return null;
      if(!await sourceCurrent(identity,receipt.subjectEpoch,signal))return null;
      const after=await redis.hget(key,identity.digest);
      signal.throwIfAborted();
      if(after!==before)return null;
      return Object.freeze({...identity,audience:"public",current:true});
    }catch{return null;}
  };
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
    const raw=JSON.stringify(next),before=await redis.hget(key,identity.digest);
    const current=before===null?null:decode(before);
    if(current&&(current.authority!==authority||!sameIdentity(current.identity,identity)))refuse();
    if(before===raw){
      if(decision==="allow"&&!await sourceCurrent(identity,subjectEpoch!,signal))return "conflict";
      const confirmed=await redis.hget(key,identity.digest);
      signal.throwIfAborted();
      return confirmed===raw?"committed-current":"conflict";
    }
    if((current?.revision??0)!==expectedRevision||current?.decision==="revoke")return "conflict";
    if(decision==="allow"&&!await sourceCurrent(identity,subjectEpoch!,signal))return "conflict";
    signal.throwIfAborted();
    try{
      const result=await redis.eval(CAS,1,key,identity.digest,before??"",raw);
      if(result===0)return "conflict";
      if(result!==1)return "reconciliation-required";
    }catch{ /* Verify only the exact operation receipt; never blindly repeat. */ }
    try{
      const confirmed=await redis.hget(key,identity.digest);
      // A cancellation after a possible write must not claim rollback.
      if(signal.aborted||confirmed!==raw)return "reconciliation-required";
      return "committed-current";
    }catch{return "reconciliation-required";}
  }
  return Object.freeze({readEvidence,applyDecision});
}
