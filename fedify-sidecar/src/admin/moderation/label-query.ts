import { createHash } from "node:crypto";
import { decodeCompactLabelSignature } from "./label-signature.js";
import type { AtLabel, ModerationBridgeStore } from "./types.js";
import type { PublicLabelAdmission } from "./public-label-admission.js";

const MAX_FILTERS = 20;
const MAX_PATTERN_BYTES = 2048;
const SCAN_WINDOW = 250;
const MAX_OFFSET = 10_000_000;
const did = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/u;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
class QueryError extends Error {
  constructor(readonly code: "InvalidRequest" | "OutdatedCursor", message: string) { super(message); }
}
const invalid = (message: string): never => { throw new QueryError("InvalidRequest", message); };
function single(params: URLSearchParams, key: string): string | undefined {
  const values = params.getAll(key);
  if (values.length > 1) invalid("Repeated scalar parameter");
  return values[0];
}
function list(params: URLSearchParams, key: string): string[] {
  // Native XRPC uses repeated parameters. Retain the old comma-list input
  // as a compatibility extension, but never silently truncate either form.
  const values = params.getAll(key).flatMap(value => value.split(","));
  if (values.length > MAX_FILTERS || values.some(value => !value ||
    Buffer.byteLength(value) > MAX_PATTERN_BYTES || /[\s\x00-\x1f\x7f]/u.test(value))) invalid("Invalid label filter");
  return [...new Set(values)].sort();
}
export interface PublicLabelQuerySnapshot {
  readonly head:number;
  readonly store:Pick<ModerationBridgeStore,"listAtLabels">;
  validateCurrent():Promise<void>;
}
export interface PublicLabelQueryPublication {
  readonly admission:PublicLabelAdmission;
  openQuerySnapshot():Promise<PublicLabelQuerySnapshot>;
}
function parse(req: Request,publicQuery=false) {
  const params = new URL(req.url).searchParams;
  const patterns = list(params,"uriPatterns"), sources = list(params,"sources");
  if (!patterns.length || patterns.some(p => p.slice(0,-1).includes("*"))) invalid("Invalid uriPatterns");
  if (sources.some(s=>!did.test(s))) invalid("Invalid label source DID");
  const raw = single(params,"limit") ?? "50";
  if (!/^[1-9][0-9]{0,2}$/u.test(raw) || Number(raw)>250) invalid("Invalid limit");
  const limit = Number(raw);
  const scope = sha([patterns,sources]);
  const cursor = single(params,"cursor");
  let offset=0, anchor: string|undefined, head:number|undefined;
  if (cursor !== undefined) {
    // Internal cursors preserve v1; public cursors additionally bind the
    // complete immutable publication head, not just the previous row.
    const match=publicQuery?
      /^v2\.([a-f0-9]{64})\.([1-9][0-9]{0,7})\.([a-f0-9]{64})\.(0|[1-9][0-9]{0,15})$/u.exec(cursor):
      /^v1\.([a-f0-9]{64})\.([1-9][0-9]{0,7})\.([a-f0-9]{64})$/u.exec(cursor);
    if (!match || match[1]!==scope || Number(match[2])>MAX_OFFSET) invalid("Invalid or mismatched label cursor");
    offset=Number(match![2]); anchor=match![3];
    if(publicQuery){
      head=Number(match![4]);
      if(!Number.isSafeInteger(head)||head<1)invalid("Invalid publication head");
    }
  }
  return {patterns,sources,limit,scope,offset,anchor,head,
    subject:patterns.length===1&&!patterns[0]!.endsWith("*")?patterns[0]:undefined};
}
function wire(label: AtLabel): Record<string,unknown> {
  // Do not copy internal record properties into a public XRPC response.
  if (!label || typeof label!=="object" || typeof label.src!=="string" || !did.test(label.src) ||
      typeof label.uri!=="string" || !label.uri || Buffer.byteLength(label.uri)>MAX_PATTERN_BYTES ||
      typeof label.val!=="string" || !label.val || Buffer.byteLength(label.val)>128 ||
      typeof label.cts!=="string" || !Number.isFinite(Date.parse(label.cts)) ||
      (label.cid!==undefined && typeof label.cid!=="string") ||
      (label.neg!==undefined && typeof label.neg!=="boolean") ||
      (label.exp!==undefined && (typeof label.exp!=="string" || !Number.isFinite(Date.parse(label.exp))))) {
    throw new Error("Invalid persisted label");
  }
  const out: Record<string,unknown>={src:label.src,uri:label.uri,val:label.val,cts:label.cts};
  if(label.cid!==undefined)out["cid"]=label.cid;
  if(label.neg!==undefined)out["neg"]=label.neg;
  if(label.exp!==undefined)out["exp"]=label.exp;
  if(label.sig!==undefined) {
    // The legacy store writes canonical base64; the old in-memory HTTP
    // path wrote base64url. Decode both strictly, publish Lexicon bytes.
    const bytes=decodeCompactLabelSignature(label.sig);
    out["sig"]={"$bytes":bytes.toString("base64")};
  }
  // Versioned signature emission and key provenance are a separate gate.
  const ver=label.ver;
  if(ver!==undefined){
    if(!Number.isSafeInteger(ver)||Number(ver)<1)throw new Error("Invalid label version");
    out["ver"]=ver;
  }
  return out;
}
function response(body:unknown,status=200){
  return new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
}
/** Bounded read of the existing index; no second label store, no fan-out to
 * external providers. A cursor is bound to the normalized filter and prior
 * row; detect ordinary index shifts rather than silently skipping. This
 * remains an offset-based read, not a durable subscribeLabels sequence or
 * a transactional snapshot under concurrent backdated insertions.
 */
export async function queryNativeLabels(req:Request,store:Pick<ModerationBridgeStore,"listAtLabels">):Promise<Response>{
  return queryLabels(req,store);
}
async function queryLabels(req:Request,store?:Pick<ModerationBridgeStore,"listAtLabels">,
  publication?:PublicLabelQueryPublication):Promise<Response>{
  try{
    const q=parse(req,Boolean(publication)), start=q.anchor?q.offset-1:q.offset;
    const window=Math.min(SCAN_WINDOW+(q.anchor?1:0),MAX_OFFSET-start+1);
    req.signal.throwIfAborted();
    const snapshot=publication?await publication.openQuerySnapshot():undefined;
    if(publication&&(!snapshot||!Number.isSafeInteger(snapshot.head)||snapshot.head<0))
      throw Error("Invalid public query snapshot");
    if(snapshot&&q.head!==undefined&&q.head!==snapshot.head)
      throw new QueryError("OutdatedCursor","Label publication changed; restart query");
    const source=snapshot?.store??store;
    if(!source)throw Error("Label query source unavailable");
    const page=await source.listAtLabels({limit:window,cursor:start,subject:q.subject,strict:true});
    if(!Array.isArray(page.labels)||page.labels.length>window||
      (page.cursor!==0&&(page.labels.length!==window||page.cursor!==start+window)))throw new Error("Invalid label index page");
    // Public composition must admit every row used for a result OR a
    // continuation anchor. Never derive a public cursor from private rows.
    // The provider supplies a separate qualified public publication store;
    // a mixed or damaged namespace is an unavailable service, not a filter.
    // Render protocol fields before asynchronous admission. Check a
    // detached canonical copy, and never render a mutable store object
    // after awaiting a dependency.
    const rows=page.labels.map(wire);
    if(publication){
      const signal=AbortSignal.any([req.signal,AbortSignal.timeout(5000)]);
      for(const row of rows){
        signal.throwIfAborted();
        const {sig,...fields}=row;
        const candidate={...fields,...(sig!==undefined?{sig:(sig as {$bytes:string}).$bytes}:{})} as AtLabel;
        if(await publication.admission.label(Object.freeze(candidate),signal)!==true)
          throw Error("Public label namespace not admitted");
      }
      signal.throwIfAborted();
    }
    if(q.anchor && (!rows[0]||sha(rows[0])!==q.anchor))throw new QueryError("OutdatedCursor","Label index changed; restart query");
    const output:Record<string,unknown>[]=[];
    let position=q.anchor?1:0;
    for(;position<rows.length && output.length<q.limit;position++){
      const row=rows[position]!;
      const uri=row["uri"] as string,src=row["src"] as string;
      if(q.patterns.some(p=>p.endsWith("*")?uri.startsWith(p.slice(0,-1)):uri===p)&&
        (!q.sources.length||q.sources.includes(src)))output.push(row);
    }
    const more=position<rows.length||page.cursor!==0;
    const offset=start+position;
    if(more&&(!position||offset>MAX_OFFSET))throw new QueryError("OutdatedCursor","Label index scan limit reached");
    if(snapshot)await snapshot.validateCurrent();
    req.signal.throwIfAborted();
    const cursor=more?(snapshot?"v2.":"v1.")+q.scope+"."+offset+"."+sha(rows[position-1])+
      (snapshot?"."+snapshot.head:""):undefined;
    return response({labels:output,...(cursor?{cursor}:{})});
  }catch(error){
    if(error instanceof QueryError)return response({error:error.code,message:error.message},400);
    // No backend detail, partial successful response or misleading empty result.
    return response({error:"InternalServerError",message:"Label query unavailable"},503);
  }
}

/** Public route only. No implicit reuse of the internal moderation store.
 * No public namespace authority means the capability is unavailable.
 */
export async function queryPublicLabels(req:Request,publication?:PublicLabelQueryPublication):Promise<Response>{
  if(!publication?.openQuerySnapshot||!publication.admission)
    return response({error:"ServiceUnavailable",message:"Public label publication unavailable"},503);
  return queryLabels(req,undefined,publication);
}
