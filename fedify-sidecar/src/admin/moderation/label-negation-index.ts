import {createHash,type KeyObject} from "node:crypto";
import type {Redis} from "ioredis";
import {readLabelPublicationSnapshot,type ReplayKeys} from "./label-publication.js";
import {encodeVerifiedLabelFrame} from "./label-stream-frame.js";
import {labelNegationIdentity} from "./label-negation-backfill.js";
import {labelAuthorityGeneration} from "./label-authority-generation.js";

export type LabelReplayAuthority={did:string;key:KeyObject};
type Authority=LabelReplayAuthority;
export class LabelProjectionLagError extends Error {
  constructor(){super('LABEL_NEGATION_INDEX_NOT_CURRENT');this.name='LabelProjectionLagError';}
}
const MAX_PAGE=64;
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const generation=labelAuthorityGeneration;
const COMMON=`
local function integer(s)
  if not s or not string.match(s,'^%-?%d+$') or not tonumber(s)
    or math.abs(tonumber(s))>9007199254740991 then error('LABEL_NEGATION_INVALID_INTEGER') end
  return tonumber(s)
end
local function head()
  local n=integer(redis.call('GET',KEYS[1]) or '0')
  if n<0 or redis.call('ZCARD',KEYS[2])~=n then error('LABEL_NEGATION_SOURCE_HEAD') end
  return n
end
local function checkFence(required)
  local fence=redis.call('GET',KEYS[4])
  if (fence and fence~='active:'..ARGV[1]) or (required and not fence) then
    error('LABEL_NEGATION_GENERATION_FENCE')
  end
end
local function state()
  local meta=redis.call('HMGET',KEYS[3],'generation','cursor','tuples')
  if not meta[1] and not meta[2] and not meta[3] and redis.call('HLEN',KEYS[3])==0 then return 0,0 end
  if meta[1]~=ARGV[1] then error('LABEL_NEGATION_GENERATION') end
  local cursor,tuples=integer(meta[2]),integer(meta[3])
  if cursor<0 or tuples<0 or tuples>cursor or redis.call('HLEN',KEYS[3])~=tuples+3 then
    error('LABEL_NEGATION_STATE_CORRUPT')
  end
  return cursor,tuples
end
local function validateRow(i,cursor)
  local base=3+(i-1)*5
  local raw,score,field,neg,seq=ARGV[base+1],ARGV[base+2],ARGV[base+3],ARGV[base+4],ARGV[base+5]
  if integer(seq)~=cursor+i or redis.call('GET',KEYS[4+i])~=raw
    or redis.call('ZSCORE',KEYS[2],seq)~=score then error('LABEL_NEGATION_SOURCE_CHANGED') end
  if not string.match(field,'^t:[0-9a-f]+$') or string.len(field)~=66 then error('LABEL_NEGATION_TUPLE') end
  if neg~='0' and neg~='1' then error('LABEL_NEGATION_FLAG') end
  return field,neg,integer(score)
end
local function checkedValue(raw)
  if raw=='none' then return nil end
  return integer(raw)
end
`;
// Single HSET commits all changed tuple fields and the watermark together.
// Every bounded page is fully validated before that command. No unverified
// label is allowed to alter the derived state. No arbitrary script rollback
// or multi-key write is assumed.
const PROJECT=COMMON+`
checkFence(false)
local cursor,tuples=state()
local expected=integer(ARGV[2])
local source=head()
if cursor>source then error('LABEL_NEGATION_WATERMARK_AHEAD') end
if cursor~=expected then return {'raced',tostring(cursor)} end
local count=#KEYS-4
if count>64 or count~=integer(ARGV[3]) or cursor+count>source then error('LABEL_NEGATION_PAGE') end
local changed={}
for i=1,count do
  local field,neg,cts=validateRow(i,cursor)
  local previous=changed[field] or redis.call('HGET',KEYS[3],field)
  if not previous then tuples=tuples+1;previous='none' end
  local old=checkedValue(previous)
  if neg=='1' and (not old or cts>old) then previous=ARGV[3+(i-1)*5+2] end
  changed[field]=previous
end
local args={'generation',ARGV[1],'cursor',ARGV[2],'tuples',string.format('%.0f',tuples)}
args[4]=string.format('%.0f',cursor+count)
for field,value in pairs(changed) do args[#args+1]=field;args[#args+1]=value end
redis.call('HSET',KEYS[3],unpack(args))
return {'committed',args[4]}
`;
const FILTER=COMMON+`
checkFence(ARGV[#ARGV]=='strict')
local cursor=integer(ARGV[2])
local watermark=state()
local source=head()
if watermark>source then error('LABEL_NEGATION_WATERMARK_AHEAD') end
if watermark~=source or source~=integer(ARGV[3]) then return {'lag'} end
local count=#KEYS-4
if count>64 or cursor+count>source then error('LABEL_NEGATION_PAGE') end
local result={}
for i=1,count do
  local field,neg,cts=validateRow(i,cursor)
  local previous=redis.call('HGET',KEYS[3],field)
  if not previous then error('LABEL_NEGATION_MISSING_TUPLE') end
  local old=checkedValue(previous)
  if neg=='1' and (not old or old<cts) then error('LABEL_NEGATION_INCONSISTENT_TUPLE') end
  result[i]=(neg=='1' or not old or cts>old) and 1 or 0
end
return result
`;
// Live events are never retrospectively suppressed. Their exact signed
// source records and generation still must have reached the projection.
const LIVE=COMMON+`
checkFence(ARGV[#ARGV]=='strict')
local cursor=integer(ARGV[2])
local watermark=state()
local source=head()
local count=#KEYS-4
if cursor<0 or cursor>source or watermark>source or count>64 or cursor+count>source then
  error('LABEL_NEGATION_PAGE')
end
if watermark<cursor+count then return {'lag'} end
for i=1,count do
  local field,neg,cts=validateRow(i,cursor)
  local previous=redis.call('HGET',KEYS[3],field)
  if not previous then error('LABEL_NEGATION_MISSING_TUPLE') end
  local old=checkedValue(previous)
  if neg=='1' and (not old or old<cts) then error('LABEL_NEGATION_INCONSISTENT_TUPLE') end
end
return string.format('%.0f',source)
`;
const CHECKPOINT=COMMON+`
checkFence(ARGV[2]=='strict')
local cursor=state()
local source=head()
if KEYS[5] and redis.call('HLEN',KEYS[5])~=source then error('LABEL_PUBLICATION_IDENTITY_INDEX_MISMATCH') end
if cursor>source then error('LABEL_NEGATION_WATERMARK_AHEAD') end
return {string.format('%.0f',cursor),string.format('%.0f',source)}
`;
export type LabelNegationIndexKeys=ReplayKeys&{projection:string;fence:string;identityIndex?:string};
type IndexKeys=LabelNegationIndexKeys;

/** Recover a durable checkpoint independently after restart or an uncertain
 * projection acknowledgement. No writes or history scan; generation and
 * source-head validation run in the same server-side snapshot. */
export async function readLabelNegationCheckpoint(redis:Redis,keys:IndexKeys,authority:Authority,requireActiveFence=false){
  const all=[keys.counter,keys.index,keys.projection,keys.fence,...(keys.identityIndex?[keys.identityIndex]:[])];
  const result=await redis.eval(CHECKPOINT,all.length,...all,generation(authority),requireActiveFence?'strict':'internal');
  if(!Array.isArray(result)||result.length!==2||result.some(v=>typeof v!=="string"||
    !/^(0|[1-9][0-9]*)$/u.test(v)||!Number.isSafeInteger(Number(v))))throw new Error("Invalid negation checkpoint");
  const [cursor,head]=result.map(Number);
  if(cursor===undefined||head===undefined||cursor>head)throw new Error("Contradictory negation checkpoint");
  return {cursor,head};
}
function checkCursor(cursor:number,limit:number){
  if(!Number.isSafeInteger(cursor)||cursor<0||!Number.isSafeInteger(limit)||limit<1||limit>MAX_PAGE)
    throw new Error("Invalid negation index cursor or limit");
}
async function prepare(redis:Redis,keys:IndexKeys,authority:Authority,cursor:number,limit:number){
  checkCursor(cursor,limit);
  const page=await readLabelPublicationSnapshot(redis,keys,cursor,limit);
  const rows=page.events.map(e=>{
    const frame=encodeVerifiedLabelFrame(e.seq,e.label,authority);
    const identity=labelNegationIdentity(e.label);
    return {...e,frame,field:"t:"+digest(identity.key),neg:identity.neg?"1":"0"};
  });
  return {page,rows,keys:[keys.counter,keys.index,keys.projection,keys.fence,...rows.map(e=>keys.record(e.seq))],
    args:rows.flatMap(e=>[e.raw,e.score,e.field,e.neg,String(e.seq)])};
}
/** Resumable internal migration/projection step; only exact, signed rows
 * through a bounded sequence page advance the checkpoint. Caller supplies
 * the authenticated authority and cursor, and must reconcile uncertain
 * responses before retry. No live route or cross-shard guarantee.
 */
export async function projectLabelNegationPage(redis:Redis,keys:IndexKeys,authority:Authority,cursor:number,limit=MAX_PAGE){
  const gen=generation(authority);
  const p=await prepare(redis,keys,authority,cursor,limit);
  const result=await redis.eval(PROJECT,p.keys.length,...p.keys,gen,String(cursor),String(p.rows.length),...p.args);
  if(!Array.isArray(result)||result.length!==2||!["committed","raced"].includes(result[0])||
    typeof result[1]!=="string"||!/^\d+$/u.test(result[1])||!Number.isSafeInteger(Number(result[1])))
    throw new Error("Invalid label projection result");
  const next=Number(result[1]);
  if(result[0]==="committed"&&next!==p.page.cursor)throw new Error("Contradictory label projection cursor");
  return {status:result[0] as "committed"|"raced",cursor:next,head:p.page.head};
}
/** Bounded internal replay candidate. Refuse a lagging projection instead
 * of delivering stale historical positives. Source is immutable under its
 * existing publication authority; adversarial store mutation and external
 * key rotation still require independent integrity/rotation qualification.
 */
export async function readIndexedLabelBackfill(redis:Redis,keys:IndexKeys,authority:Authority,cursor:number,limit=MAX_PAGE,requireActiveFence=false){
  const gen=generation(authority);
  const p=await prepare(redis,keys,authority,cursor,limit);
  const result=await redis.eval(FILTER,p.keys.length,...p.keys,gen,String(cursor),String(p.page.head),...p.args,requireActiveFence?'strict':'internal');
  if(Array.isArray(result)&&result.length===1&&result[0]==="lag")throw new LabelProjectionLagError();
  if(!Array.isArray(result)||result.length!==p.rows.length||result.some(v=>v!==0&&v!==1))
    throw new Error("Invalid label negation replay response");
  return {head:p.page.head,cursor:p.page.cursor,events:p.rows.filter((_,i)=>result[i]===1).map(({seq,frame})=>({seq,frame}))};
}

/** Read exact signed live events without historical filtering. Publication
 * may advance after the initial bounded read; never skip the unread suffix.
 * A generation change, lagging checkpoint or damaged source refuses output.
 */
export async function readVerifiedLabelLivePage(redis:Redis,keys:IndexKeys,authority:Authority,cursor:number,limit=MAX_PAGE,requireActiveFence=false){
  const gen=generation(authority);
  const p=await prepare(redis,keys,authority,cursor,limit);
  const result=await redis.eval(LIVE,p.keys.length,...p.keys,gen,String(cursor),String(p.page.head),...p.args,requireActiveFence?'strict':'internal');
  if(Array.isArray(result)&&result.length===1&&result[0]==="lag")throw new LabelProjectionLagError();
  if(typeof result!=="string"||!/^\d+$/u.test(result)||!Number.isSafeInteger(Number(result))||Number(result)<p.page.head)
    throw new Error("Invalid verified live label page");
  return {head:Number(result),cursor:p.page.cursor,events:p.rows.map(({seq,frame})=>({seq,frame}))};
}
