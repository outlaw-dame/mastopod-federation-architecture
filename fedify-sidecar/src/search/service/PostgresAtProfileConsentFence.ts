import type { Pool } from 'pg';

export type VerifiedProfileDecision = 'allow' | 'deny';
export interface AtProfileConsentState {
  did: string;
  revision: string;
  decision: VerifiedProfileDecision | 'conflict';
  blocked_through: string | null;
  purge_pending: boolean;
  generation: string;
}

const tid = /^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u;
const validDid=(value:unknown):value is string=>typeof value==='string'&&
  Buffer.byteLength(value)<=2048&&/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(value);
const validRevision=(value:unknown):value is string=>typeof value==='string'&&tid.test(value);
const validGeneration=(value:unknown):value is string=>typeof value==='string'&&
  /^[1-9][0-9]{0,18}$/u.test(value)&&
  (value.length<19||value<='9223372036854775807');

/** Validate the entire durable response, not only the allow/deny field.
 * This is structural evidence validation, not origin authorization. */
export function isAtProfileConsentState(value:unknown,expectedDid?:string):value is AtProfileConsentState {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const s=value as Partial<AtProfileConsentState>;
  return validDid(s.did)&&(expectedDid===undefined||s.did===expectedDid)&&
    validRevision(s.revision)&&validGeneration(s.generation)&&typeof s.purge_pending==='boolean'&&
    (s.decision==='allow'||s.decision==='deny'||s.decision==='conflict')&&
    (s.blocked_through===null||(validRevision(s.blocked_through)&&s.blocked_through<=s.revision))&&
    (s.decision==='allow'||s.blocked_through===s.revision)&&
    (!s.purge_pending||s.blocked_through!==null);
}
function checkedState(value:unknown,did?:string):AtProfileConsentState {
  if(!isAtProfileConsentState(value,did))throw new Error('Invalid durable profile consent evidence');
  return value;
}

/**
 * Necessary projection eligibility only. A true result is not a current
 * provider authorization or permission to disclose a document. The upstream
 * verified repository state and current account/record eligibility still apply.
 */
export function passesAtProfileConsentFence(state: AtProfileConsentState | null, revision: string): boolean {
  return isAtProfileConsentState(state) && state.decision === 'allow' && state.purge_pending === false &&
    validRevision(revision) && (state.blocked_through === null || revision > state.blocked_through);
}

/** Candidate durable adapter, not attached to the runtime consumer yet. */
export class PostgresAtProfileConsentFence {
  constructor(private readonly pool: Pool) {}
  async observe(did: string, revision: string, decision: VerifiedProfileDecision): Promise<AtProfileConsentState> {
    const result = await this.pool.query<{state:AtProfileConsentState}>(
      'SELECT papel_search_consent.observe_profile($1,$2,$3) AS state',[did,revision,decision]);
    if(result.rows.length!==1)throw new Error('Incomplete profile consent observation');
    return checkedState(result.rows[0]?.state,did);
  }
  async read(did: string): Promise<AtProfileConsentState|null> {
    const result=await this.pool.query<{state:AtProfileConsentState|null}>(
      'SELECT papel_search_consent.read_profile($1) AS state',[did]);
    if(result.rows.length!==1)throw new Error('Incomplete profile consent read');
    const state=result.rows[0]?.state;
    return state===null?null:checkedState(state,did);
  }
  /** Reader-only batch snapshot. Missing identities are explicitly null.
   * A snapshot is neither an origin-authority decision nor a disclosure lease. */
  async readMany(dids: readonly string[]): Promise<ReadonlyMap<string,AtProfileConsentState|null>> {
    if (!Array.isArray(dids) || dids.length>100 ||
        Array.from(dids).some(id=>!validDid(id)) ||
        new Set(dids).size!==dids.length) throw new Error('Invalid profile consent batch');
    if (!dids.length) return new Map();
    const requested=[...dids];
    const result=await this.pool.query<{did:string,state:AtProfileConsentState|null}>(
      'SELECT did,state FROM papel_search_consent.read_profiles($1::text[])',[requested]);
    if (result.rows.length!==requested.length) throw new Error('Incomplete profile consent batch');
    const states=new Map<string,AtProfileConsentState|null>();
    for (const [i,row] of result.rows.entries()) {
      if (!row||row.did!==requested[i]) throw new Error('Invalid profile consent batch result');
      states.set(row.did,row.state===null?null:checkedState(row.state,row.did));
    }
    return states;
  }
  /** Purger-only recovery page. The caller must start subsequent sweeps from
   * the beginning: newly pending identities can sort before a previous cursor.
   * Listing is not a lease and does not authorize projection disclosure. */
  async listPending(after: string|null, limit: number): Promise<AtProfileConsentState[]> {
    if (!Number.isSafeInteger(limit) || limit<1 || limit>100 ||
        (after!==null && (typeof after!=='string' || Buffer.byteLength(after)>2048 || !/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(after)))) {
      throw new Error('Invalid withdrawal recovery page');
    }
    const result=await this.pool.query<{state:AtProfileConsentState}>(
      'SELECT papel_search_consent.list_pending_profiles($1,$2) AS state',[after,limit]);
    if(result.rows.length>limit)throw new Error('Invalid withdrawal recovery response');
    let previous=after;
    return result.rows.map(row=>{
      const state=checkedState(row?.state);
      if(!state.purge_pending||(previous!==null&&state.did<=previous))throw new Error('Invalid withdrawal recovery response');
      previous=state.did;
      return state;
    });
  }
  // Internal worker only, after exact authoritative lifecycle receipt.
  async acknowledgePurge(state:AtProfileConsentState):Promise<boolean>{
    checkedState(state);
    const result=await this.pool.query<{changed:boolean}>(
      'SELECT papel_search_consent.acknowledge_purge($1,$2,$3::bigint) AS changed',[state.did,state.revision,state.generation]);
    if(result.rows.length!==1||typeof result.rows[0]?.changed!=='boolean')throw new Error('Incomplete profile withdrawal receipt');
    return result.rows[0].changed;
  }
}
