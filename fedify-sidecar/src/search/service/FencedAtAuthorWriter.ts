import type { SearchAuthorUpsertV1 } from '../events/SearchEvents.js';
import type { PublicAuthorIndexWriter } from '../writer/PublicAuthorIndexWriter.js';
import { SearchDocIdStrategy } from '../identity/SearchDocIdStrategy.js';
import { runReservedAtProjection, type AtProjectionReservationStore } from './AtProjectionReservationLifecycle.js';

export interface VerifiedAtAuthorEvidence {
  readonly did:string;
  readonly revision:string;
  readonly uri:string;
  readonly cid:string;
}
type CurrentEligibility=(evidence:Readonly<VerifiedAtAuthorEvidence>,event:Readonly<SearchAuthorUpsertV1>,signal:AbortSignal)=>Promise<boolean>;
const refused=()=>new Error('AT author projection admission unavailable');

/** Candidate for an unaliased remote profile projection only.
 * Verified source processing must bind the exact event fields to the current
 * profile record and account policy, not merely confirm the DID or revision.
 * Do not attach to a live consumer until all projection paths are fenced and
 * current origin checks and distributed purge coordination are qualified. */
export class FencedAtAuthorWriter {
  constructor(private readonly reservations:AtProjectionReservationStore,
    private readonly writer:Pick<PublicAuthorIndexWriter,'onUpsert'>,
    private readonly currentEligibility:CurrentEligibility){}
  async onUpsert(event:SearchAuthorUpsertV1,evidence:VerifiedAtAuthorEvidence,signal:AbortSignal):Promise<void>{
    signal.throwIfAborted();
    if(!evidence||typeof evidence.did!=='string'||Buffer.byteLength(evidence.did)>2048||
      !/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(evidence.did)||
      typeof evidence.revision!=='string'||!/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u.test(evidence.revision)||
      evidence.uri!=='at://'+evidence.did+'/app.bsky.actor.profile/self'||
      typeof evidence.cid!=='string'||!evidence.cid.length||Buffer.byteLength(evidence.cid)>512||
      !event||event.protocolSource!=='at'||event.sourceKind!=='remote'||event.did!==evidence.did||
      event.stableAuthorId!==SearchDocIdStrategy.forRemoteAt(evidence.did)||
      event.apUri!==undefined||event.canonicalAccountId!==undefined||
      event.searchConsent?.publicSearchable!==true||event.searchConsent.source!=='none'||
      event.searchConsent.explicitlySet!==false||event.searchConsent.indexable===false||
      event.searchConsent.searchableBy!==undefined)throw refused();
    const plan={event:structuredClone(event),source:Object.freeze({...evidence})};
    await runReservedAtProjection(this.reservations,[plan],signal,
      (p,s)=>this.currentEligibility(p.source,structuredClone(p.event),s),
      async rows=>this.writer.onUpsert(rows[0]!),refused);
  }
}
