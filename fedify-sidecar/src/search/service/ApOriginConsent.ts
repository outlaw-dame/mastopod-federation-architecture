import { fingerprintJsonObject } from '../../federation/origin-reconciliation/OriginReconciliationService.js';
import { audienceIncludesPublic, isPublicSearchIndexable, resolvePublicSearchConsent } from '../../utils/searchConsent.js';
import type { Pool } from 'pg';

export interface ApOriginIdentity { readonly actorUri:string; readonly objectUri:string; }
export interface ApOriginEvidence extends ApOriginIdentity { readonly decision:'allow'|'deny'; readonly digest:string; }
export interface ApOriginState extends ApOriginEvidence { readonly generation:string; }
type JsonDocument=Record<string,unknown>;
const invalid=()=>new Error('Invalid AP origin consent evidence');
const record=(v:unknown):v is JsonDocument=>!!v&&typeof v==='object'&&!Array.isArray(v);
const digestValid=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const generationValid=(v:unknown):v is string=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/u.test(v)&&(v.length<19||v<='9223372036854775807');
const origin=(v:unknown):string|null=>{
  if(typeof v!=='string'||Buffer.byteLength(v)>2048)return null;
  try{const u=new URL(v);return u.protocol==='https:'&&!u.username&&!u.password&&!u.hash&&u.href===v?u.origin:null;}catch{return null;}
};
function checkedIdentity(identity:ApOriginIdentity){
  if(!identity||!origin(identity.actorUri)||origin(identity.actorUri)!==origin(identity.objectUri)||identity.actorUri===identity.objectUri)throw invalid();
}
function wellFormedAudience(value:unknown):boolean{
  if(value==null)return true;
  return (Array.isArray(value)?value:[value]).every(entry=>{
    const uri=record(entry)?entry['id']??entry['@id']??entry['href']:entry;
    return typeof uri==='string'&&uri.trim().length>0;
  });
}
function exactAttribution(value:unknown,actorUri:string):boolean{
  const values=Array.isArray(value)?value:[value];
  return values.length===1&&(values[0]===actorUri||(record(values[0])&&values[0]['id']===actorUri));
}

/** The caller MUST independently establish complete, current, verified object
 * and actor documents from the existing trusted origin/provider pipeline.
 * The availability argument is the trusted caller's classification, NOT
 * proof of transport, owner authority or completeness in this primitive.
 * Unavailable/partial evidence and ambiguous absence of affirmative policy
 * do not create a sticky denial or grant admission. An old stored allow is
 * not sufficient for disclosure without current evidence.
 * This evaluates full-text index consent only; provider exclusions, relay
 * eligibility, account discoverability and hashtag-only visibility remain
 * separate gates, never inferred from this result.
 * No timestamps establish revision order; the full-document digest may
 * change on benign actor/object updates and must be qualified before live use.
 * A fresh affirmative observation cannot automatically regrant a denial. */
export function evaluateApOriginConsent(identity:ApOriginIdentity,object:unknown,actor:unknown,
  availability:'verified-complete'|'unavailable'):ApOriginEvidence|null{
  checkedIdentity(identity);
  if(availability!=='verified-complete')return null;
  if(!record(object)||!record(actor)||object['id']!==identity.objectUri||actor['id']!==identity.actorUri||
    typeof actor['type']!=='string'||!['Person','Service','Application','Organization','Group'].includes(actor['type']))throw invalid();
  const tombstone=object['type']==='Tombstone';
  if(!tombstone&&(typeof object['type']!=='string'||!['Note','Article','Page','Video','Audio'].includes(object['type'])||
    !exactAttribution(object['attributedTo'],identity.actorUri)))throw invalid();
  // Tombstones require independent, trusted ownership proof at the caller;
  // only an exact attributed tombstone is accepted by this primitive.
  if(tombstone&&!exactAttribution(object['attributedTo'],identity.actorUri))throw invalid();
  // Incomplete addressing is not a definitive audience narrowing.
  if(!tombstone&&(object['to']==null&&object['cc']==null||
    !wellFormedAudience(object['to'])||!wellFormedAudience(object['cc'])))return null;
  const consent=resolvePublicSearchConsent(object,{attributedToActor:actor});
  // Match the incumbent FEP-268d full-text policy: object searchableBy
  // overrides actor-level fallback; opt-out tags and Public-in-to still apply.
  // Mere absence of any affirmative/negative policy on a public object is
  // unresolved for this sticky store rather than a permanent denial.
  if(!tombstone&&audienceIncludesPublic(object['to'])&&!consent.explicitlySet)return null;
  const allowed=!tombstone&&isPublicSearchIndexable(object,{attributedToActor:actor,consent});
  const digest=fingerprintJsonObject({actor,object});
  return Object.freeze({actorUri:identity.actorUri,objectUri:identity.objectUri,decision:allowed?'allow':'deny',digest});
}

function checkedState(state:unknown,identity:ApOriginIdentity):ApOriginState|null{
  if(state===null)return null;
  if(!record(state)||state['actorUri']!==identity.actorUri||state['objectUri']!==identity.objectUri||
    typeof state['decision']!=='string'||!['allow','deny'].includes(state['decision'])||
    !digestValid(state['digest'])||!generationValid(state['generation']))throw invalid();
  return Object.freeze({actorUri:identity.actorUri,objectUri:identity.objectUri,
    decision:state['decision'] as 'allow'|'deny',digest:state['digest'],generation:state['generation']});
}

/** No authorization lease: an exact current state can only serve as one
 * input to the eventual reserved writer and disclosure gate. */
export function matchesApOriginConsent(state:ApOriginState|null,evidence:ApOriginEvidence|null):boolean{
  if(!evidence)return false;
  try{
    checkedIdentity(evidence);
    const checked=checkedState(state,evidence);
    return evidence.decision==='allow'&&digestValid(evidence.digest)&&
      checked?.decision==='allow'&&checked.digest===evidence.digest;
  }catch{return false;}
}

/** Candidate durable observation store. A verified denial is sticky, even
 * when stale observations race. Allow observations use exact generation CAS.
 * No automatic regrant, projection write reservation, actor-wide withdrawal,
 * live consumer, or deletion acknowledgement is implemented by this class. */
export class PostgresApOriginConsent {
  constructor(private readonly pool:Pool){}
  async observe(evidence:ApOriginEvidence,expectedGeneration:string|null):Promise<ApOriginState|null>{
    checkedIdentity(evidence);
    if(!['allow','deny'].includes(evidence.decision)||!digestValid(evidence.digest)||
      (expectedGeneration!==null&&!generationValid(expectedGeneration)))throw invalid();
    const {actorUri,objectUri,decision,digest}=evidence;
    const result=await this.pool.query<{state:unknown}>(
      'SELECT papel_search_consent.observe_ap_origin($1,$2,$3,$4,$5::bigint) AS state',
      [actorUri,objectUri,decision,digest,expectedGeneration]);
    if(result.rows.length!==1)throw invalid();
    const state=result.rows[0]?.state;
    const checked=checkedState(state,{actorUri,objectUri});
    if(checked&&decision==='deny'&&checked.decision!=='deny')throw invalid();
    return checked;
  }
}

/** Read-only role; no implicit observe or database writes on lookup. */
export class PostgresApOriginConsentReader {
  constructor(private readonly pool:Pool){}
  async read(identity:ApOriginIdentity):Promise<ApOriginState|null>{
    checkedIdentity(identity);
    const scope={actorUri:identity.actorUri,objectUri:identity.objectUri};
    const result=await this.pool.query<{state:unknown}>(
      'SELECT papel_search_consent.read_ap_origin($1,$2) AS state',
      [scope.actorUri,scope.objectUri]);
    if(result.rows.length!==1)throw invalid();
    return checkedState(result.rows[0]?.state,scope);
  }
}
