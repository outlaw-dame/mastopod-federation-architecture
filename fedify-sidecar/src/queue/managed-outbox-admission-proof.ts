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

const ADMIT=String.raw`
local state, stream=KEYS[1], KEYS[2]
local digest, rawSha, published=ARGV[1],ARGV[2],ARGV[3]
if redis.call('EXISTS',state)==1 then
  local current=redis.call('HMGET',state,'managedBindingDigest','managedRawSha','managedSourcePublished','managedMessageId')
  if current[1]~=digest or current[2]~=rawSha or current[3]~=published or not current[4] then
    return redis.error_reply('MANAGED_OUTBOX_ADMISSION_CONFLICT')
  end
  if #redis.call('XRANGE',stream,current[4],current[4],'COUNT',1)~=1 then
    return redis.error_reply('MANAGED_OUTBOX_ADMISSION_UNPROVEN')
  end
  return current[4]
end
if redis.call('XLEN',stream)>=tonumber(ARGV[4]) then
  return redis.error_reply('${REDIS_STREAM_AT_CAPACITY}')
end
local count=tonumber(ARGV[6])
if not count or count<1 or count>64 or #ARGV~=6+2*count then
  return redis.error_reply('MANAGED_OUTBOX_ADMISSION_INVALID')
end
local fields={stream,'*'}
for i=7,#ARGV do fields[#fields+1]=ARGV[i] end
local id=redis.call('XADD',unpack(fields))
redis.call('HSET',state,'managedBindingDigest',digest,'managedRawSha',rawSha,'managedSourcePublished',published,'managedMessageId',id)
redis.call('EXPIREAT',state,ARGV[5])
return id
`;
const READ=String.raw`
local current=redis.call('HMGET',KEYS[1],'managedBindingDigest','managedRawSha','managedSourcePublished','managedMessageId')
if current[1]~=ARGV[1] or current[2]~=ARGV[2] or current[3]~=ARGV[3] or not current[4] then return false end
if #redis.call('XRANGE',KEYS[2],current[4],current[4],'COUNT',1)~=1 then return false end
return current[4]
`;

export async function qualifyDisposableManagedAdmission(redis:StreamEvalClient,stateKey:string,streamKey:string,
  intent:OutboxIntent,source:DisposableManagedSourceBinding,serialized:Record<string,string>,capacity:number,readOnly=false):Promise<DisposableManagedAdmissionReceipt|null>{
  if(process.env["NODE_ENV"]!=="development"||process.env["MANAGED_OUTBOX_ADMISSION_DISPOSABLE"]!=="confirmed"||
    !Number.isSafeInteger(capacity)||capacity<1||stateKey!==`ap:outbox-intent:state:${intent.intentId}`)throw new Error("Disposable managed proof only");
  const {bindingDigest,rawSha,expiresAt}=deriveDisposableManagedOutboxBinding(intent,source);
  const keys=[stateKey,streamKey],args=[bindingDigest,rawSha,source.sourcePublished];
  if(!readOnly){
    const fields=Object.entries(serialized);
    if(fields.some(([k,v])=>typeof k!=="string"||typeof v!=="string"))throw new Error("Invalid stream field");
    const id=await redis.eval(ADMIT,{keys,arguments:[...args,String(capacity),String(expiresAt),String(fields.length),...fields.flat()]});
    if(typeof id!=="string")throw new Error("Invalid managed admission receipt");
    const observed=await redis.eval(READ,{keys,arguments:args});
    if(observed!==id)throw new Error("Managed admission readback mismatch");
    return {intentId:intent.intentId,bindingDigest,rawSha,messageId:id,sourcePublished:source.sourcePublished};
  }
  const id=await redis.eval(READ,{keys,arguments:args});
  return typeof id==="string"?{intentId:intent.intentId,bindingDigest,rawSha,messageId:id,sourcePublished:source.sourcePublished}:null;
}
