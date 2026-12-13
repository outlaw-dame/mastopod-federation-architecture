import {createCipheriv,createDecipheriv,randomBytes} from "node:crypto";
import {CID} from "multiformats/cid";
import {isValidDid} from "../at-adapter/identity/HandleResolutionReader.js";
import {isValidRkey} from "../at-adapter/blocks/AtBlockListUris.js";
import type {FeedRegistry} from "./FeedRegistry.js";
import type {DefaultPodFeedService} from "./PodFeedService.js";

export interface NativeFeedRegistration {
  uri:string;cid:string;serviceDid:string;feedId:string;generation:string;
}
export interface NativePostEvidence {
  uri:string;cid:string;state:"public"|"restricted"|"deleted";current:true;
}
/** Both reads are provider-owned authoritative capabilities. A cached alias,
 * index result or URI syntax is not proof of an actual public AT record.
 * No caller-selected provider URL, signing credential or viewer identity. */
export interface NativeFeedDependencies {
  serviceDid:string;
  registry:Pick<FeedRegistry,"getInternal">;
  service:Pick<DefaultPodFeedService,"getFeed">;
  readRegistration:(uri:string,signal:AbortSignal)=>Promise<NativeFeedRegistration|null>;
  readPosts:(uris:readonly string[],signal:AbortSignal)=>Promise<readonly NativePostEvidence[]>;
  cursorKey:Uint8Array;
  timeoutMs?:number;maxPending?:number;
  now?:()=>number;
}
class NativeFeedError extends Error {
  constructor(readonly code:string,readonly statusCode:number){super(code);this.name="NativeFeedError";}
}
const invalid=()=>new NativeFeedError("InvalidRequest",400);
const unavailable=()=>new NativeFeedError("ServiceUnavailable",503);
const unknown=()=>new NativeFeedError("UnknownFeed",404);
const TOKEN=/^[a-zA-Z0-9:._-]{1,200}$/u;
const CURSOR=/^[A-Za-z0-9_-]{1,2048}$/u;
function recordUri(value:unknown,collection:string):value is string{
  if(typeof value!=="string"||value.length>2048||!value.startsWith("at://"))return false;
  const parts=value.slice(5).split("/");
  return parts.length===3&&isValidDid(parts[0]!)&&parts[1]===collection&&isValidRkey(parts[2]);
}
function canonicalCid(value:unknown){
  if(typeof value!=="string"||value.length>256)return false;
  try{return CID.parse(value).toString()===value;}catch{return false;}
}
function registration(value:NativeFeedRegistration|null,uri:string,serviceDid:string):Readonly<NativeFeedRegistration>{
  if(!value)throw unknown();
  const {cid,feedId,generation}=value;
  if(value.uri!==uri||value.serviceDid!==serviceDid||!canonicalCid(cid)||
    typeof feedId!=="string"||!feedId.length||feedId.length>256||
    typeof generation!=="string"||!TOKEN.test(generation))throw unavailable();
  return Object.freeze({uri,cid,serviceDid,feedId,generation});
}
const equal=(a:NativeFeedRegistration,b:NativeFeedRegistration)=>
  a.uri===b.uri&&a.cid===b.cid&&a.serviceDid===b.serviceDid&&a.feedId===b.feedId&&a.generation===b.generation;
const CURSOR_TTL=10*60*1000;
function scope(r:NativeFeedRegistration){
  return Buffer.from(JSON.stringify(["paper-native-feed-v1",r.uri,r.cid,r.serviceDid,r.feedId,r.generation]));
}
function seal(key:Buffer,reg:NativeFeedRegistration,inner:string,now:number){
  if(!inner||inner.length>512)throw unavailable();
  const nonce=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key,nonce);
  cipher.setAAD(scope(reg));
  const encrypted=Buffer.concat([cipher.update(JSON.stringify({inner,expires:now+CURSOR_TTL}),"utf8"),cipher.final()]);
  const token=Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString("base64url");
  if(!CURSOR.test(token))throw unavailable();
  return token;
}
function unseal(key:Buffer,reg:NativeFeedRegistration,value:string,now:number){
  try{
    if(!CURSOR.test(value))throw invalid();
    const bytes=Buffer.from(value,"base64url");
    if(bytes.length<29||bytes.toString("base64url")!==value)throw invalid();
    const decipher=createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));
    decipher.setAAD(scope(reg));decipher.setAuthTag(bytes.subarray(12,28));
    const text=Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString("utf8");
    const parsed=JSON.parse(text) as {inner:unknown;expires:unknown};
    if(typeof parsed.inner!=="string"||!parsed.inner.length||parsed.inner.length>512||
      typeof parsed.expires!=="number"||!Number.isSafeInteger(parsed.expires)||parsed.expires<=now||
      parsed.expires>now+CURSOR_TTL)throw invalid();
    return parsed.inner;
  }catch{throw invalid();}
}
/** Initial native AT feed projection: public, nonpersonalized and unmounted.
 * Existing Paper registry/ranking service is authoritative for candidates.
 * No protocol writes or synthetic AT aliases. Actual signed generator record
 * resolution, post visibility source, service JWT routing and AppView
 * interoperability must be qualified before mounting a public XRPC route.
 */
export function createNativeAtFeedProjection(options:NativeFeedDependencies){
  const serviceDid=options.serviceDid,registry=options.registry,service=options.service;
  const readRegistration=options.readRegistration,readPosts=options.readPosts;
  const key=Buffer.from(options.cursorKey),now=options.now??Date.now;
  const max=options.maxPending??8,timeout=options.timeoutMs??5000;
  if(!isValidDid(serviceDid)||key.length!==32||!Number.isSafeInteger(max)||max<1||max>64||
    !Number.isSafeInteger(timeout)||timeout<100||timeout>15000)throw Error("Invalid native feed projection configuration");
  let pending=0;
  async function project(input:{feed:string;limit?:number;cursor?:string},signal:AbortSignal){
    if(!input||typeof input!=="object"||Array.isArray(input))throw invalid();
    const {feed,cursor}=input,limit=input.limit===undefined?50:input.limit;
    if(!recordUri(feed,"app.bsky.feed.generator")||!Number.isSafeInteger(limit)||limit<1||limit>100||
      (cursor!==undefined&&(typeof cursor!=="string"||!CURSOR.test(cursor)))||
      Object.keys(input).some(k=>!["feed","limit","cursor"].includes(k)))throw invalid();
    if(signal.aborted||pending>=max)throw unavailable();
    const control=new AbortController(),combined=AbortSignal.any([signal,control.signal]);
    let timer:ReturnType<typeof setTimeout>|undefined,stop:()=>void=()=>{};
    pending++;
    const work=Promise.resolve().then(async()=>{
      combined.throwIfAborted();
      const reg=registration(await readRegistration(feed,combined),feed,serviceDid);
      combined.throwIfAborted();
      const definition=registry.getInternal(reg.feedId);
      if(!definition||definition.visibility!=="public"||definition.experimental)throw unknown();
      const definitionSnapshot=JSON.stringify(definition);
      const clock=now();
      if(!Number.isSafeInteger(clock)||clock<0||clock>Number.MAX_SAFE_INTEGER-CURSOR_TTL)throw unavailable();
      const inner=cursor===undefined?undefined:unseal(key,reg,cursor,clock);
      // One existing provider page, no silent overfetch after filtering.
      const page=await service.getFeed({feedId:reg.feedId,limit,...(inner!==undefined?{cursor:inner}:{})});
      combined.throwIfAborted();
      if(!Array.isArray(page.items)||page.items.length>limit||
        (page.cursor!==undefined&&(typeof page.cursor!=="string"||!page.cursor.length||page.cursor.length>512||page.cursor===inner)))
        throw unavailable();
      const uris=[...new Set(page.items.flatMap(item=>
        recordUri(item.canonicalUri,"app.bsky.feed.post")?[item.canonicalUri]:[]))];
      const next=page.cursor;
      const evidence=uris.length?await readPosts(Object.freeze(uris.slice()),combined):[];
      combined.throwIfAborted();
      if(!Array.isArray(evidence)||evidence.length!==uris.length)throw unavailable();
      const states=new Map<string,NativePostEvidence["state"]>();
      for(const row of evidence){
        if(!row||!uris.includes(row.uri)||states.has(row.uri)||!canonicalCid(row.cid)||row.current!==true||
          !["public","restricted","deleted"].includes(row.state))throw unavailable();
        states.set(row.uri,row.state);
      }
      const checked=registration(await readRegistration(feed,combined),feed,serviceDid);
      combined.throwIfAborted();
      if(!equal(reg,checked)||JSON.stringify(registry.getInternal(reg.feedId))!==definitionSnapshot)throw unavailable();
      const result={feed:uris.filter(uri=>states.get(uri)==="public").map(post=>({post})),
        ...(next!==undefined?{cursor:seal(key,reg,next,clock)}:{})};
      return result;
    });
    // Hold admission until the underlying work actually settles, including
    // existing provider requests that do not yet implement cancellation.
    void work.then(()=>{pending--;},()=>{pending--;});
    try{
      const deadline=new Promise<never>((_,reject)=>{
        stop=()=>reject(unavailable());
        combined.addEventListener("abort",stop,{once:true});
        timer=setTimeout(()=>control.abort(),timeout);
        if(combined.aborted)stop();
      });
      return await Promise.race([work,deadline]);
    }catch(error){
      if(error instanceof NativeFeedError)throw error;
      throw unavailable();
    }finally{
      if(timer!==undefined)clearTimeout(timer);
      combined.removeEventListener("abort",stop);
    }
  }
  return Object.freeze({project});
}
