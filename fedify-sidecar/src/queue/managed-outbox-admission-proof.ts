/** Inactive disposable proof of the existing outbox intent state authority.
 * No webhook, worker or production caller. This is not proof of remote delivery.
 */
import { createHash } from "node:crypto";
import { activityPubDeliveryPlanFingerprint } from "../delivery/ActivityPubDeliveryPlanContract.js";
import type { OutboxIntent } from "./sidecar-redis-queue-core.js";
import { REDIS_STREAM_AT_CAPACITY, type StreamEvalClient } from "./redis-stream-retention.js";

const SHA=/^[a-f0-9]{64}$/u;
const SOURCE=/^urn:apods:managed-conversation:v2:event-source:[a-f0-9]{64}$/u;
const INTENT=/^apdm-v1-[a-f0-9]{64}$/u;
const HORIZON=48*60*60*1000;
const RECEIPT_RETENTION=7*24*60*60;

export interface DisposableManagedSourceBinding {
  sourceId:string;
  epoch:string;
  rootRawSha:string;
  rawSha:string;
  providerPlanDigest:string;
  sourcePublished:string;
}

export interface DisposableManagedAdmissionReceipt {
  intentId:string;
  bindingDigest:string;
  rawSha:string;
  messageId:string;
  sourcePublished:string;
}

export function deriveDisposableManagedOutboxBinding(intent:OutboxIntent,source:DisposableManagedSourceBinding,now=Date.now()){
  if(Object.keys(source).sort().join(",")!=="epoch,providerPlanDigest,rawSha,rootRawSha,sourceId,sourcePublished"||
    !SOURCE.test(source.sourceId)||![source.epoch,source.rootRawSha,source.rawSha,source.providerPlanDigest].every(x=>SHA.test(x))||
    !INTENT.test(intent.intentId)||typeof intent.activity!=="string"||Buffer.byteLength(intent.activity)>256*1024||
    !Array.isArray(intent.targets)||intent.targets.length>50)throw new Error("Invalid disposable managed binding");
  const meta=intent.meta as Record<string,unknown>|undefined;
  if(!meta||activityPubDeliveryPlanFingerprint(meta["managedSourceBinding"])!==activityPubDeliveryPlanFingerprint(source)){
    throw new Error("Managed source marker mismatch");
  }
  const published=Date.parse(source.sourcePublished);
  if(!Number.isFinite(published)||new Date(published).toISOString()!==source.sourcePublished||
    published>now+1000||now-published>HORIZON||intent.createdAt!==published)throw new Error("Managed source horizon mismatch");
  const rawSha=createHash("sha256").update(intent.activity).digest("hex");
  if(rawSha!==source.rawSha)throw new Error("Managed raw digest mismatch");
  const parsed=JSON.parse(intent.activity);
  if(!parsed||typeof parsed!=="object"||parsed.id!==intent.activityId||parsed.actor!==intent.actorUri||
    !["Create","Add","Remove"].includes(parsed.type))throw new Error("Managed activity identity mismatch");
  // Preserve the exact frozen normalized recipient set/order and metadata;
  // mutation through relay expansion or normalized content fails verification.
  const bindingDigest=activityPubDeliveryPlanFingerprint({version:"managed-source-admission-v1",source,
    intentId:intent.intentId,activityId:intent.activityId,actorUri:intent.actorUri,
    targets:intent.targets,meta:intent.meta??null,bridgeHints:intent.bridgeHints??null});
  return {bindingDigest,rawSha,expiresAt:Math.floor(published/1000)+RECEIPT_RETENTION};
}

// Admission keeps the original receipt ID separate from the current ready
// pointer. The same existing delayed hash/ZSET own parked payloads; completion
// requires separate digest-bound evidence, never generic completedAt.
const LOCATION=String.raw`
local function location(state,stream,schedule,payloadKey,id,digest,rawSha,published)
  if redis.call('HEXISTS',state,'ordinaryLaneClaim')==1 then return nil end
  local current=redis.call('HMGET',state,'managedBindingDigest','managedRawSha','managedSourcePublished','managedAdmissionId','managedPhase','managedMessageId')
  if current[1]~=digest or current[2]~=rawSha or current[3]~=published or not current[4] then return nil end
  if current[5]=='ready' and current[6] and #redis.call('XRANGE',stream,current[6],current[6],'COUNT',1)==1 then
    return {current[4],'ready',current[6]}
  elseif current[5]=='parked' then
    local delayed=redis.call('HMGET',state,'managedDelayedSha','managedNotBefore')
    if not delayed[1] or not delayed[2] or redis.call('ZSCORE',schedule,id)~=delayed[2] then return nil end
    local payload=redis.call('HGET',payloadKey,id)
    if not payload then return nil end
    return {current[4],'parked',payload,delayed[1]}
  elseif current[5]=='completed' and redis.call('HGET',state,'managedCompletedDigest')==digest and redis.call('HGET',state,'completedAt') then
    local kind=redis.call('HGET',state,'managedCompletionKind')
    if kind=='withheld-terms' and redis.call('HEXISTS',state,'eventLogPublishedAt')==0 and redis.call('HEXISTS',state,'outboundEnqueuedAt')==0 then
      return {current[4],'completed',kind}
    elseif kind=='observed-zero-target' and redis.call('HGET',state,'managedEventDigest')==digest and
      redis.call('HGET',state,'eventLogPublishedAt') and redis.call('HGET',state,'outboundEnqueuedAt') and redis.call('HGET',state,'jobCount')=='0' then
      return {current[4],'completed',kind}
    end
  end
  return nil
end
`;
const ADMIT=LOCATION+String.raw`
local state, stream, schedule, payloadKey=KEYS[1],KEYS[2],KEYS[3],KEYS[4]
local digest, rawSha, published, intentId=ARGV[1],ARGV[2],ARGV[3],ARGV[4]
if redis.call('EXISTS',state)==1 then
  if redis.call('HGET',state,'managedBindingDigest')~=digest or redis.call('HGET',state,'managedRawSha')~=rawSha or
    redis.call('HGET',state,'managedSourcePublished')~=published then return redis.error_reply('MANAGED_OUTBOX_ADMISSION_CONFLICT') end
  local current=location(state,stream,schedule,payloadKey,intentId,digest,rawSha,published)
  if not current then return redis.error_reply('MANAGED_OUTBOX_ADMISSION_UNPROVEN') end
  return current[1]
end
if redis.call('HEXISTS',payloadKey,intentId)==1 or redis.call('ZSCORE',schedule,intentId) then
  return redis.error_reply('MANAGED_OUTBOX_ADMISSION_CONFLICT')
end
if redis.call('XLEN',stream)>=tonumber(ARGV[5]) then return redis.error_reply('${REDIS_STREAM_AT_CAPACITY}') end
local count=tonumber(ARGV[7])
if not count or count<1 or count>64 or #ARGV~=7+2*count then return redis.error_reply('MANAGED_OUTBOX_ADMISSION_INVALID') end
local fields={stream,'*'}
for i=8,#ARGV do fields[#fields+1]=ARGV[i] end
local id=redis.call('XADD',unpack(fields))
redis.call('HSET',state,'managedBindingDigest',digest,'managedRawSha',rawSha,'managedSourcePublished',published,
  'managedMessageId',id,'managedAdmissionId',id,'managedPhase','ready')
redis.call('EXPIREAT',state,ARGV[6])
return id
`;
const READ=LOCATION+String.raw`
return location(KEYS[1],KEYS[2],KEYS[3],KEYS[4],ARGV[4],ARGV[1],ARGV[2],ARGV[3]) or false
`;

export type DisposableManagedLocation =
  {receipt:DisposableManagedAdmissionReceipt;phase:"ready";messageId:string}|
  {receipt:DisposableManagedAdmissionReceipt;phase:"parked";intent:OutboxIntent;payload:string;payloadSha:string}|
  {receipt:DisposableManagedAdmissionReceipt;phase:"completed";kind:"withheld-terms"|"observed-zero-target"};

function guard(stateKey:string,intentId:string){
  if(process.env["NODE_ENV"]!=="development"||process.env["MANAGED_OUTBOX_ADMISSION_DISPOSABLE"]!=="confirmed"||
    stateKey!==`ap:outbox-intent:state:${intentId}`)throw new Error("Disposable managed proof only");
}
const storageKeys=(state:string,stream:string)=>[state,stream,stream+":delayed:v1",stream+":delayed-payload:v1"];
const sourceArgs=(intent:OutboxIntent,source:DisposableManagedSourceBinding)=>{
  const {bindingDigest,rawSha,expiresAt}=deriveDisposableManagedOutboxBinding(intent,source);
  return {args:[bindingDigest,rawSha,source.sourcePublished,intent.intentId],bindingDigest,rawSha,expiresAt};
};
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");

export async function readDisposableManagedLocation(redis:StreamEvalClient,stateKey:string,streamKey:string,
  intent:OutboxIntent,source:DisposableManagedSourceBinding):Promise<DisposableManagedLocation|null>{
  guard(stateKey,intent.intentId);
  const {args,bindingDigest,rawSha}=sourceArgs(intent,source);
  const result=await redis.eval(READ,{keys:storageKeys(stateKey,streamKey),arguments:args});
  if(!Array.isArray(result)||typeof result[0]!=="string")return null;
  const receipt={intentId:intent.intentId,bindingDigest,rawSha,messageId:result[0],sourcePublished:source.sourcePublished};
  if(result[1]==="ready"&&typeof result[2]==="string")return {receipt,phase:"ready",messageId:result[2]};
  if(result[1]==="completed"&&(result[2]==="withheld-terms"||result[2]==="observed-zero-target"))return {receipt,phase:"completed",kind:result[2]};
  if(result[1]==="parked"&&typeof result[2]==="string"&&typeof result[3]==="string"){
    const delayed=JSON.parse(result[2]) as OutboxIntent;
    if(hash(result[2])!==result[3]||deriveDisposableManagedOutboxBinding(delayed,source).bindingDigest!==bindingDigest){
      throw new Error("Managed delayed payload digest mismatch");
    }
    return {receipt,phase:"parked",intent:delayed,payload:result[2],payloadSha:result[3]};
  }
  return null;
}
export async function qualifyDisposableManagedAdmission(redis:StreamEvalClient,stateKey:string,streamKey:string,
  intent:OutboxIntent,source:DisposableManagedSourceBinding,serialized:Record<string,string>,capacity:number,readOnly=false):Promise<DisposableManagedLocation|null>{
  guard(stateKey,intent.intentId);
  if(!Number.isSafeInteger(capacity)||capacity<1)throw new Error("Invalid fixture capacity");
  const {args,expiresAt}=sourceArgs(intent,source);
  if(!readOnly){
    const fields=Object.entries(serialized);
    if(fields.some(([k,v])=>typeof k!=="string"||typeof v!=="string"))throw new Error("Invalid stream field");
    const id=await redis.eval(ADMIT,{keys:storageKeys(stateKey,streamKey),arguments:[...args,String(capacity),String(expiresAt),String(fields.length),...fields.flat()]});
    if(typeof id!=="string")throw new Error("Invalid managed admission receipt");
    const observed=await readDisposableManagedLocation(redis,stateKey,streamKey,intent,source);
    if(observed?.receipt.messageId!==id)throw new Error("Managed admission readback mismatch");
    return observed;
  }
  return readDisposableManagedLocation(redis,stateKey,streamKey,intent,source);
}

const ORDINARY=String.raw`
if redis.call('HEXISTS',KEYS[1],'managedBindingDigest')==1 or redis.call('HEXISTS',KEYS[1],'managedPhase')==1 or
   redis.call('HEXISTS',KEYS[1],'managedAdmissionId')==1 or redis.call('HEXISTS',KEYS[1],'managedCompletedDigest')==1 then return 0 end
if redis.call('EXISTS',KEYS[1])==0 then
  redis.call('HSET',KEYS[1],'ordinaryLaneClaim','1')
  redis.call('EXPIREAT',KEYS[1],ARGV[1])
end
return 1
`;
/** Future common worker lane claim proof. Existing ordinary worker is unchanged. */
export async function qualifyDisposableOrdinaryLane(redis:StreamEvalClient,stateKey:string,intent:OutboxIntent){
  guard(stateKey,intent.intentId);
  const now=Date.now(),meta=intent.meta as Record<string,unknown>|undefined;
  if(meta&&Object.hasOwn(meta,"managedSourceBinding"))return false;
  if(!INTENT.test(intent.intentId)||!Number.isSafeInteger(intent.createdAt)||intent.createdAt>now+1000||now-intent.createdAt>HORIZON)return false;
  return await redis.eval(ORDINARY,{keys:[stateKey],arguments:[String(Math.floor(intent.createdAt/1000)+RECEIPT_RETENTION)]})===1;
}

const PARK=LOCATION+String.raw`
local state,stream,schedule,payloadKey=KEYS[1],KEYS[2],KEYS[3],KEYS[4]
local digest,rawSha,published,id=ARGV[1],ARGV[2],ARGV[3],ARGV[4]
local current=location(state,stream,schedule,payloadKey,id,digest,rawSha,published)
if not current then return false end
if current[2]=='parked' then
  return redis.call('HGET',state,'managedMessageId')==ARGV[6] and current[3]==ARGV[7] and current[4]==ARGV[8] and redis.call('ZSCORE',schedule,id)==ARGV[9] and 1 or 0
end
if current[2]~='ready' or current[3]~=ARGV[6] or redis.call('HEXISTS',payloadKey,id)==1 or redis.call('ZSCORE',schedule,id) then return false end
local pending=redis.call('XPENDING',stream,ARGV[5],ARGV[6],ARGV[6],1)
if #pending~=1 or pending[1][2]~=ARGV[10] then return false end
redis.call('HSET',payloadKey,id,ARGV[7])
redis.call('ZADD',schedule,ARGV[9],id)
redis.call('HSET',state,'managedPhase','parked','managedDelayedSha',ARGV[8],'managedNotBefore',ARGV[9])
redis.call('XACK',stream,ARGV[5],ARGV[6])
redis.call('XDEL',stream,ARGV[6])
return 1
`;
export async function qualifyDisposableManagedPark(redis:StreamEvalClient,state:string,stream:string,group:string,consumerId:string,messageId:string,
  intent:OutboxIntent,replacement:OutboxIntent,source:DisposableManagedSourceBinding){
  guard(state,intent.intentId);
  const {args,bindingDigest}=sourceArgs(intent,source);
  if(deriveDisposableManagedOutboxBinding(replacement,source).bindingDigest!==bindingDigest||
    !Number.isSafeInteger(replacement.attempt)||replacement.attempt<intent.attempt||replacement.attempt>intent.attempt+1||
    replacement.maxAttempts!==intent.maxAttempts||replacement.attempt>=replacement.maxAttempts||
    !Number.isSafeInteger(replacement.notBeforeMs)||replacement.notBeforeMs<=Date.now()||
    replacement.notBeforeMs>intent.createdAt+HORIZON)throw new Error("Managed delayed replacement mismatch");
  const payload=JSON.stringify(replacement);
  const ok=await redis.eval(PARK,{keys:storageKeys(state,stream),arguments:[...args,group,messageId,payload,hash(payload),String(replacement.notBeforeMs),consumerId]});
  if(ok!==1)return null;
  const readback=await readDisposableManagedLocation(redis,state,stream,intent,source);
  return readback?.phase==="parked"&&readback.payload===payload?readback:null;
}

const PROMOTE=LOCATION+String.raw`
local state,stream,schedule,payloadKey=KEYS[1],KEYS[2],KEYS[3],KEYS[4]
local digest,rawSha,published,id=ARGV[1],ARGV[2],ARGV[3],ARGV[4]
local current=location(state,stream,schedule,payloadKey,id,digest,rawSha,published)
if not current then return false end
if current[2]=='ready' then return current[3] end
if current[2]~='parked' or current[3]~=ARGV[5] or current[4]~=ARGV[6] then return false end
local score=tonumber(redis.call('ZSCORE',schedule,id))
local now=redis.call('TIME')
local millis=tonumber(now[1])*1000+math.floor(tonumber(now[2])/1000)
if not score or score>millis then return false end
if redis.call('XLEN',stream)>=tonumber(ARGV[7]) then return redis.error_reply('${REDIS_STREAM_AT_CAPACITY}') end
local count=tonumber(ARGV[8])
if not count or count<1 or count>64 or #ARGV~=8+2*count then return false end
local fields={stream,'*'}
for i=9,#ARGV do fields[#fields+1]=ARGV[i] end
local message=redis.call('XADD',unpack(fields))
redis.call('HSET',state,'managedPhase','ready','managedMessageId',message)
redis.call('HDEL',state,'managedDelayedSha','managedNotBefore')
redis.call('HDEL',payloadKey,id)
redis.call('ZREM',schedule,id)
return message
`;
export async function qualifyDisposableManagedPromote(redis:StreamEvalClient,state:string,stream:string,intent:OutboxIntent,
  source:DisposableManagedSourceBinding,location:Extract<DisposableManagedLocation,{phase:"parked"}>,serialized:Record<string,string>,capacity:number){
  guard(state,intent.intentId);
  const {args}=sourceArgs(intent,source);
  if(!Number.isSafeInteger(capacity)||capacity<1)throw new Error("Invalid fixture capacity");
  const fields=Object.entries(serialized);
  const result=await redis.eval(PROMOTE,{keys:storageKeys(state,stream),arguments:[...args,location.payload,location.payloadSha,
    String(capacity),String(fields.length),...fields.flat()]});
  if(typeof result!=="string")return null;
  const readback=await readDisposableManagedLocation(redis,state,stream,intent,source);
  return readback?.phase==="ready"&&readback.messageId===result?readback:null;
}

const WITHHOLD=LOCATION+String.raw`
local state,stream,schedule,payloadKey=KEYS[1],KEYS[2],KEYS[3],KEYS[4]
local digest,rawSha,published,id=ARGV[1],ARGV[2],ARGV[3],ARGV[4]
local current=location(state,stream,schedule,payloadKey,id,digest,rawSha,published)
if not current then return false end
if current[2]=='completed' then return current[3]=='withheld-terms' and 1 or 0 end
if current[2]~='ready' or current[3]~=ARGV[6] then return false end
if redis.call('HEXISTS',state,'eventLogPublishedAt')==1 or redis.call('HEXISTS',state,'outboundEnqueuedAt')==1 or
  redis.call('HEXISTS',state,'completedAt')==1 then return false end
local pending=redis.call('XPENDING',stream,ARGV[5],ARGV[6],ARGV[6],1)
if #pending~=1 or pending[1][2]~=ARGV[7] then return false end
local now=redis.call('TIME')
local millis=tonumber(now[1])*1000+math.floor(tonumber(now[2])/1000)
redis.call('HSET',state,'managedPhase','completed','managedCompletedDigest',digest,'managedCompletionKind','withheld-terms','completedAt',string.format('%.0f',millis))
redis.call('XACK',stream,ARGV[5],ARGV[6])
redis.call('XDEL',stream,ARGV[6])
return 1
`;
/** This proof only records actual local content-terms withholding; no
 * publication, remote send or broker ACK may be claimed from this receipt. */
export async function qualifyDisposableManagedWithhold(redis:StreamEvalClient,state:string,stream:string,group:string,consumerId:string,messageId:string,
  intent:OutboxIntent,source:DisposableManagedSourceBinding){
  guard(state,intent.intentId);
  const {args}=sourceArgs(intent,source);
  const ok=await redis.eval(WITHHOLD,{keys:storageKeys(state,stream),arguments:[...args,group,messageId,consumerId]});
  if(ok!==1)return null;
  const readback=await readDisposableManagedLocation(redis,state,stream,intent,source);
  return readback?.phase==="completed"&&readback.kind==="withheld-terms"?readback:null;
}
