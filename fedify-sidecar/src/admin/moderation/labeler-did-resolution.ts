import type {Dispatcher} from "undici";
import {securePublicHttpsRequest} from "../../security/activitypub-egress-policy.js";
import {isValidHandle} from "../../at-adapter/identity/HandleResolutionReader.js";
import {sanitizeJsonObject} from "../../utils/safe-json.js";
import {releaseUndiciBody} from "../../utils/releaseUndiciBody.js";
import {selectLabelerAuthority} from "./labeler-authority.js";

const MAX_BYTES=64*1024;
const MAX_MS=5_000;
const RESERVED_TLDS=new Set(["alt","arpa","example","internal","invalid","local","localhost","onion","test"]);
const ACCEPT="application/did+json, application/did+ld+json, application/json";
type RequestOptions=Parameters<typeof securePublicHttpsRequest>[1];
type Request=(url:string,options:RequestOptions,signal:AbortSignal)=>Promise<Dispatcher.ResponseData>;

export function labelerDidDocumentUrl(did:string):string{
  if(typeof did!=="string"||did.length>320)throw new Error("Invalid labeler DID");
  if(/^did:plc:[a-z2-7]{24}$/u.test(did))return "https://plc.directory/"+did;
  if(!did.startsWith("did:web:"))throw new Error("Unsupported labeler DID");
  const host=did.slice("did:web:".length);
  // ATProto's production did:web profile is hostname-only, lowercase,
  // without ports/paths/development exceptions.
  if(host!==host.toLowerCase()||!isValidHandle(host)||RESERVED_TLDS.has(host.split(".").at(-1)!))
    throw new Error("Invalid labeler did:web hostname");
  return "https://"+host+"/.well-known/did.json";
}
function singleHeader(value:string|string[]|undefined){
  if(Array.isArray(value))throw new Error("Ambiguous labeler DID HTTP header");
  return value;
}
async function readDocument(response:Dispatcher.ResponseData,signal:AbortSignal){
  try{
    if(response.statusCode!==200)throw new Error("Labeler DID authority HTTP status "+response.statusCode);
    const type=singleHeader(response.headers["content-type"])?.split(";")[0]?.trim().toLowerCase();
    if(!type||!["application/json","application/did+json","application/did+ld+json"].includes(type))
      throw new Error("Invalid labeler DID response type");
    const encoding=singleHeader(response.headers["content-encoding"]);
    if(encoding!==undefined&&encoding.trim().toLowerCase()!=="identity")throw new Error("Unsupported labeler DID response encoding");
    const declared=singleHeader(response.headers["content-length"]);
    if(declared!==undefined&&(!/^\d+$/u.test(declared)||Number(declared)>MAX_BYTES))
      throw new Error("Labeler DID response exceeds byte limit");
    const chunks:Buffer[]=[];
    let length=0;
    for await(const part of response.body){
      signal.throwIfAborted();
      if(!(part instanceof Uint8Array))throw new Error("Invalid labeler DID response body");
      length+=part.byteLength;
      if(length>MAX_BYTES)throw new Error("Labeler DID response exceeds byte limit");
      chunks.push(Buffer.from(part));
    }
    signal.throwIfAborted();
    if(declared!==undefined&&length!==Number(declared))throw new Error("Incomplete labeler DID response");
    return sanitizeJsonObject(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks,length))),
      {maxBytes:MAX_BYTES,maxDepth:12,maxNodes:4000,maxArrayLength:256,maxObjectKeys:256});
  }catch(error){releaseUndiciBody(response.body);throw error;}
}

/** Fresh bounded DID resolution; explicit directory trust for did:plc,
 * HTTPS origin authority for did:web. Not a PLC operation-log verifier,
 * rotation coordinator or request admission/rate limiter. No cached/stale
 * fallback. The injected transport exists only for deterministic tests.
 */
export async function resolveFreshLabelerAuthority(did:string,options:{request?:Request;timeoutMs?:number}={}){
  const url=labelerDidDocumentUrl(did);
  const ms=options.timeoutMs??MAX_MS;
  if(!Number.isSafeInteger(ms)||ms<1||ms>MAX_MS)throw new Error("Invalid labeler DID deadline");
  const controller=new AbortController();
  const signal=controller.signal;
  let response:Dispatcher.ResponseData|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const timeout=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>{
      const error=new Error("Labeler DID authority deadline exceeded");
      controller.abort(error);
      if(response)releaseUndiciBody(response.body);
      reject(error);
    },ms);
  });
  const work=async()=>{
    response=await (options.request??securePublicHttpsRequest)(url,{
      method:"GET",headers:{accept:ACCEPT,"accept-encoding":"identity","cache-control":"no-cache"},
      headersTimeout:ms,bodyTimeout:ms,
    },signal);
    if(signal.aborted){releaseUndiciBody(response.body);signal.throwIfAborted();}
    const doc=await readDocument(response,signal);
    signal.throwIfAborted();
    return selectLabelerAuthority(did,doc);
  };
  try{return await Promise.race([work(),timeout]);}
  finally{if(timer!==undefined)clearTimeout(timer);}
}
