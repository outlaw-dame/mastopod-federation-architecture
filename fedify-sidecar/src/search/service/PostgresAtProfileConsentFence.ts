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

/**
 * Necessary projection eligibility only. A true result is not a current
 * provider authorization or permission to disclose a document. The upstream
 * verified repository state and current account/record eligibility still apply.
 */
export function passesAtProfileConsentFence(state: AtProfileConsentState | null, revision: string): boolean {
  return state !== null && state.decision === 'allow' && state.purge_pending === false &&
    tid.test(revision) && (state.blocked_through === null || revision > state.blocked_through);
}

/** Candidate durable adapter, not attached to the runtime consumer yet. */
export class PostgresAtProfileConsentFence {
  constructor(private readonly pool: Pool) {}
  async observe(did: string, revision: string, decision: VerifiedProfileDecision): Promise<AtProfileConsentState> {
    const result = await this.pool.query<{state:AtProfileConsentState}>(
      'SELECT papel_search_consent.observe_profile($1,$2,$3) AS state',[did,revision,decision]);
    if (!result.rows[0]?.state) throw new Error('Profile consent observation returned no state');
    return result.rows[0].state;
  }
  async read(did: string): Promise<AtProfileConsentState|null> {
    const result=await this.pool.query<{state:AtProfileConsentState|null}>(
      'SELECT papel_search_consent.read_profile($1) AS state',[did]);
    return result.rows[0]?.state ?? null;
  }
  /** Reader-only batch snapshot. Missing identities are explicitly null.
   * A snapshot is neither an origin-authority decision nor a disclosure lease. */
  async readMany(dids: readonly string[]): Promise<ReadonlyMap<string,AtProfileConsentState|null>> {
    if (!Array.isArray(dids) || dids.length>100 ||
        dids.some(id=>typeof id!=='string' || Buffer.byteLength(id)>2048 || !/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(id)) ||
        new Set(dids).size!==dids.length) throw new Error('Invalid profile consent batch');
    if (!dids.length) return new Map();
    const requested=[...dids];
    const result=await this.pool.query<{did:string,state:AtProfileConsentState|null}>(
      'SELECT did,state FROM papel_search_consent.read_profiles($1::text[])',[requested]);
    if (result.rows.length!==requested.length) throw new Error('Incomplete profile consent batch');
    const states=new Map<string,AtProfileConsentState|null>();
    for (const [i,row] of result.rows.entries()) {
      if (row.did!==requested[i] || (row.state!==null &&
        (!row.state || row.state.did!==row.did))) throw new Error('Invalid profile consent batch result');
      states.set(row.did,row.state);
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
    return result.rows.map(row=>row.state);
  }
  // Internal worker only, after exact authoritative lifecycle receipt.
  async acknowledgePurge(state:AtProfileConsentState):Promise<boolean>{
    const result=await this.pool.query<{changed:boolean}>(
      'SELECT papel_search_consent.acknowledge_purge($1,$2,$3::bigint) AS changed',[state.did,state.revision,state.generation]);
    return result.rows[0]?.changed === true;
  }
}
