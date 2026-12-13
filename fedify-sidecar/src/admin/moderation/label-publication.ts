import type { Redis } from "ioredis";
import { randomUUID, randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AtLabel } from "./types.js";
import {encodeVerifiedLabelFrame} from "./label-stream-frame.js";
import {labelAuthorityGeneration,type LabelAuthorityKey} from "./label-authority-generation.js";
import {publicLabelIdentity} from "./public-label-admission.js";
import {decodeCompactLabelSignature,toCanonicalLabelObject} from "./label-signature.js";

export interface ReplayKeys { counter:string; index:string; record:(seq:number)=>string }
interface AppendKeys extends ReplayKeys { subject:string; fence:string; identityIndex?:string }
const MAX_SEQUENCE=Number.MAX_SAFE_INTEGER;
const MAX_RECORD_BYTES=8192;
const MAX_ATTEMPTS=8;

// All keys are explicitly declared, including the prospective sequence key.
// Redis scripts serialize concurrent writers but do not roll back arbitrary
// runtime errors. Validate key types and collisions before any mutation. If
// an unexpected partial write occurs, refuse future conflicting appends.
const HEAD_CHECK = `
local function committedHead(counter,index)
  local current=redis.call('GET',counter) or '0'
  if (current~='0' and not string.match(current,'^[1-9]%d*$'))
    or not tonumber(current) or tonumber(current)>9007199254740991
    or redis.call('ZCARD',index)~=tonumber(current) then
    error('LABEL_PUBLICATION_SEQUENCE_INDEX_MISMATCH')
  end
  return current
end
`;
const APPEND = HEAD_CHECK + `
local function kind(key) return redis.call('TYPE',key).ok end
local function valid(key,expected)
  local t=kind(key)
  return t=='none' or t==expected
end
if not valid(KEYS[1],'string') or not valid(KEYS[2],'zset')
  or not valid(KEYS[3],'zset') or not valid(KEYS[4],'string') or not valid(KEYS[5],'string') then
  return redis.error_reply('LABEL_PUBLICATION_KEY_TYPE')
end
local current=committedHead(KEYS[1],KEYS[2])
local fence=redis.call('GET',KEYS[5])
local expected=ARGV[5]
-- Once armed, legacy writers in this code version cannot append, and a
-- stale/closed generation cannot commit. Check on every CAS and readback.
if (expected=='' and fence) or (expected~='' and fence~='active:'..expected) then
  return redis.error_reply('LABEL_PUBLICATION_GENERATION_FENCE')
end
local identityIndex=KEYS[6]
if identityIndex then
  if not valid(identityIndex,'hash') or redis.call('HLEN',identityIndex)~=tonumber(current) then
    return redis.error_reply('LABEL_PUBLICATION_IDENTITY_INDEX_MISMATCH')
  end
  if expected=='' or not ARGV[7] or string.len(ARGV[7])~=64 or not string.match(ARGV[7],'^[0-9a-f]+$') then
    return redis.error_reply('LABEL_PUBLICATION_INVALID_IDENTITY')
  end
end
local record=redis.call('GET',KEYS[4])
local member=ARGV[2]
local score=tonumber(ARGV[3])
local a=redis.call('ZSCORE',KEYS[2],member)
local b=redis.call('ZSCORE',KEYS[3],member)
-- Exact publication UUID is included in the record. A reconnect retry
-- cannot be mistaken for another publisher's identical signed label.
if identityIndex then
  local existing=redis.call('HGET',identityIndex,ARGV[7])
  if existing then
    if existing~=member then return 0 end
    if record~=ARGV[4] or tonumber(current)<tonumber(member) or not a or not b or tonumber(a)~=score or tonumber(b)~=score then
      return redis.error_reply('LABEL_PUBLICATION_IDENTITY_CONTRADICTION')
    end
    return 1
  end
elseif record==ARGV[4] then
  if tonumber(current)>=tonumber(member) and a and b and tonumber(a)==score and tonumber(b)==score then
    return 1
  end
  return redis.error_reply('LABEL_PUBLICATION_INCOMPLETE')
end
if ARGV[6]=='check' then return 0 end
if current~=ARGV[1] or tonumber(member)~=tonumber(current)+1 then return 0 end
if record or a or b then return redis.error_reply('LABEL_PUBLICATION_COLLISION') end
redis.call('SET',KEYS[4],ARGV[4])
redis.call('ZADD',KEYS[2],score,member)
redis.call('ZADD',KEYS[3],score,member)
if identityIndex then redis.call('HSET',identityIndex,ARGV[7],member) end
redis.call('SET',KEYS[1],member)
return 1
`;

// One-way arming of an empty namespace. No rotation/reopening or migration
// from existing history is allowed by this primitive. All writers must
// already be running fence-aware code before any namespace is armed.
const ARM=HEAD_CHECK+`
local current=committedHead(KEYS[1],KEYS[2])
local existing=redis.call('GET',KEYS[3])
if existing=='active:'..ARGV[1] then return 1 end
if existing or current~='0' then return redis.error_reply('LABEL_PUBLICATION_FENCE_MIGRATION_REQUIRED') end
redis.call('SET',KEYS[3],'active:'..ARGV[1])
return 1
`;
const CLOSE=`
local existing=redis.call('GET',KEYS[1])
if existing=='closed:'..ARGV[1] then return 1 end
if existing~='active:'..ARGV[1] then return redis.error_reply('LABEL_PUBLICATION_GENERATION_FENCE') end
redis.call('SET',KEYS[1],'closed:'..ARGV[1])
return 1
`;
export async function armLabelPublicationFence(redis:Redis,keys:Pick<AppendKeys,"counter"|"index"|"fence">,authority:LabelAuthorityKey){
  if(await redis.eval(ARM,3,keys.counter,keys.index,keys.fence,labelAuthorityGeneration(authority))!==1)
    throw new Error("Label publication fence not confirmed");
}
export async function closeLabelPublicationFence(redis:Redis,fence:string,authority:LabelAuthorityKey){
  if(await redis.eval(CLOSE,1,fence,labelAuthorityGeneration(authority))!==1)
    throw new Error("Label publication fence closure not confirmed");
}

function sequence(raw:string|null):number {
  if(raw===null)return 0;
  if(!/^(0|[1-9][0-9]*)$/u.test(raw)||!Number.isSafeInteger(Number(raw))||Number(raw)<0)
    throw new Error("Invalid label publication sequence");
  return Number(raw);
}
function assertLabel(label:AtLabel) {
  if(!label||typeof label!=="object"||typeof label.uri!=="string"||!label.uri||
    Buffer.byteLength(label.uri)>2048||typeof label.src!=="string"||!label.src||
    typeof label.val!=="string"||!label.val||typeof label.cts!=="string"||
    !Number.isSafeInteger(Date.parse(label.cts)))throw new Error("Invalid stored label");
}
/** Hide internal append identity from existing admin and protocol callers. */
export function parseStoredLabel(raw:string):AtLabel {
  if(Buffer.byteLength(raw)>MAX_RECORD_BYTES)throw new Error("Oversized stored label");
  const row=JSON.parse(raw);
  if(!row||typeof row!=="object"||Array.isArray(row))throw new Error("Invalid stored label");
  const {_publicationId,...label}=row;
  if(_publicationId!==undefined&&(typeof _publicationId!=="string"||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(_publicationId)))
    throw new Error("Invalid publication identity");
  assertLabel(label);
  return label;
}

/** One atomic logical append, with bounded CAS contention and exact
 * uncertain-response readback. No retry on an unknown commit outcome.
 * This is a single Redis/Valkey authority contract, not cross-shard
 * atomicity or a guarantee of disk/replication durability.
 */
export async function appendLabelPublication(redis:Redis,keys:AppendKeys,label:AtLabel,authority?:LabelAuthorityKey):Promise<number> {
  assertLabel(label);
  const gen=authority?labelAuthorityGeneration(authority):'';
  if(authority)encodeVerifiedLabelFrame(1,label,authority); // Verify once; the sequence is not part of the signed label.
  const score=Date.parse(label.cts);
  if(keys.identityIndex&&!authority)throw Error("Public label identity requires signed authority");
  const identity=keys.identityIndex?publicLabelIdentity(label):undefined;
  // Public-only exact canonical signed identity; legacy moderation keeps
  // its invocation UUID and independent append semantics.
  const raw=identity?JSON.stringify({...toCanonicalLabelObject(label),sig:decodeCompactLabelSignature(label.sig).toString("base64")}):
    JSON.stringify({...label,sig:label.sig instanceof Uint8Array?Buffer.from(label.sig).toString("base64"):label.sig,
      _publicationId:randomUUID()});
  if(Buffer.byteLength(raw)>MAX_RECORD_BYTES)throw new Error("Oversized label publication");
  const findExisting=async()=>{
    if(!identity||!keys.identityIndex)return null;
    const stored=await redis.hget(keys.identityIndex,identity.digest);
    if(stored===null)return null;
    const n=sequence(stored);
    if(n<1)throw Error("Invalid label publication identity sequence");
    return n;
  };
  const evaluate=(before:number,member:number,mode:"append"|"check")=>{
    const all=[keys.counter,keys.index,keys.subject,keys.record(member),keys.fence,...(keys.identityIndex?[keys.identityIndex]:[])];
    return redis.eval(APPEND,all.length,...all,String(before),String(member),String(score),raw,gen,mode,...(identity?[identity.digest]:[]));
  };
  for(let attempt=0;attempt<MAX_ATTEMPTS;attempt++){
    const existing=await findExisting(),before=sequence(await redis.get(keys.counter));
    if(existing===null&&before>=MAX_SEQUENCE)throw new Error("Label publication sequence exhausted");
    const next=existing??before+1;
    let outcome:unknown;
    try{
      outcome=await evaluate(before,next,"append");
    }catch{
      // Reconcile the exact committed identity only; never append again
      // after an unknown commit outcome.
      try{
        const observed=identity?await findExisting():next;
        if(observed!==null&&await evaluate(before,observed,"check")===1)return observed;
      }catch{ /* No authoritative confirmation. */ }
      throw new Error("Label publication outcome requires reconciliation");
    }
    if(outcome===1)return next;
    if(outcome!==0)throw new Error("Unexpected label publication outcome");
    if(attempt+1<MAX_ATTEMPTS)await delay(Math.min(100,5*2**attempt)+randomInt(0,10));
  }
  throw new Error("Label publication contention limit exceeded");
}

/** A single store snapshot detects absent/malformed counter and index
 * cardinality drift without racing a concurrent successful append. */
export async function readCommittedLabelHead(redis:Redis,keys:Pick<ReplayKeys,"counter"|"index">&{identityIndex?:string}):Promise<number> {
  const all=[keys.counter,keys.index,...(keys.identityIndex?[keys.identityIndex]:[])];
  const raw=await redis.eval(HEAD_CHECK+`
    local current=committedHead(KEYS[1],KEYS[2])
    if KEYS[3] and redis.call('HLEN',KEYS[3])~=tonumber(current) then
      error('LABEL_PUBLICATION_IDENTITY_INDEX_MISMATCH')
    end
    return current`,all.length,...all);
  if(typeof raw!=="string")throw new Error("Invalid committed label head");
  return sequence(raw);
}

// Read the committed head, exact records and their index links in one
// server-side snapshot. The explicit record keys avoid dynamic key access
// inside Lua; this remains a single-authority, not a cross-shard contract.
const REPLAY = HEAD_CHECK + `
local current=committedHead(KEYS[1],KEYS[2])
local cursor=tonumber(ARGV[1])
if cursor>tonumber(current) then return redis.error_reply('Label replay cursor ahead of committed sequence') end
local count=math.min(#KEYS-2,tonumber(current)-cursor)
local result={current}
for i=1,count do
  local raw=redis.call('GET',KEYS[i+2])
  local score=redis.call('ZSCORE',KEYS[2],ARGV[i+1])
  if not raw or not score then return redis.error_reply('Label replay gap requires reconciliation') end
  if string.len(raw)>8192 then return redis.error_reply('Oversized stored label') end
  result[#result+1]=raw
  result[#result+1]=score
end
return result
`;

/** Read a bounded contiguous committed sequence without timestamp offsets.
 * Existing legacy counter gaps or index corruption are visible failures.
 * No public subscription is enabled by this primitive.
 */
export async function readLabelPublicationSnapshot(redis:Redis,keys:ReplayKeys,cursor:number,limit:number){
  if(!Number.isSafeInteger(cursor)||cursor<0||!Number.isSafeInteger(limit)||limit<1||limit>250)
    throw new Error("Invalid label replay cursor or limit");
  const seqs=Array.from({length:Math.min(limit,MAX_SEQUENCE-cursor)},(_,i)=>cursor+i+1);
  const rows:unknown=await redis.eval(REPLAY,2+seqs.length,keys.counter,keys.index,...seqs.map(keys.record),
    String(cursor),...seqs.map(String));
  if(!Array.isArray(rows)||typeof rows[0]!=="string")throw new Error("Invalid label replay response");
  const head=sequence(rows[0]);
  if(cursor>head)throw new Error("Label replay cursor ahead of committed sequence");
  const count=Math.min(limit,head-cursor);
  if(rows.length!==1+count*2)throw new Error("Incomplete label replay response");
  const events=seqs.slice(0,count).map((seq,i)=>{
    const raw=rows[1+i*2],score=rows[2+i*2];
    if(typeof raw!=="string"||typeof score!=="string")throw new Error("Label replay gap requires reconciliation");
    const label=parseStoredLabel(raw);
    if(!Number.isFinite(Number(score))||Number(score)!==Date.parse(label.cts))throw new Error("Contradictory label replay index");
    return {seq,label,raw,score};
  });
  return {events,cursor:cursor+count,head};
}

/** Public internal replay shape never exposes the private publication record. */
export async function readLabelPublications(redis:Redis,keys:ReplayKeys,cursor:number,limit:number){
  const page=await readLabelPublicationSnapshot(redis,keys,cursor,limit);
  return {...page,events:page.events.map(({seq,label})=>({seq,label}))};
}
