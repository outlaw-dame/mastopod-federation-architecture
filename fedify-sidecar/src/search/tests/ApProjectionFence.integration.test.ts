import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client } from '@opensearch-project/opensearch';
import { randomUUID } from 'node:crypto';
import { PostgresApOriginConsent, PostgresApOriginConsentReader, type ApOriginEvidence, type ApOriginState } from '../service/ApOriginConsent.js';
import { PostgresApProjectionWriteReservations, PostgresApProjectionPurge, apProjectionReadEligible, type ApProjectionWriteReservation } from '../service/ApProjectionFence.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { DefaultOpenSearchClient } from '../writer/OpenSearchClient.js';
import { OpenSearchBootstrapService } from '../service/OpenSearchBootstrapService.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import type { SearchPublicUpsertV1 } from '../events/SearchEvents.js';

const enabled=process.env['CI']==='true'&&process.env['PAPEL_AP_PROJECTION_PROOF']==='confirmed';
const restarting=process.env['PAPEL_CONSENT_PG_RESTART']==='confirmed';
const actorUri='https://ap-fence.example/users/alice',otherActor='https://ap-fence.example/users/bob';
const url='http://127.0.0.1:19207',date='2026-12-13T00:00:00.000Z';
const restartUri='https://ap-fence.example/notes/unresolved',oldDenial='https://origin.example/notes/papel-before-create-restart';
const evidence=(objectUri:string,decision:'allow'|'deny'='allow',digest='a'):ApOriginEvidence=>
  ({actorUri,objectUri,decision,digest:digest.repeat(64)});
const make=()=>evidence('https://ap-fence.example/notes/'+randomUUID());
const pool=(role:string)=>new pg.Pool({connectionString:process.env['PAPEL_CONSENT_'+role.toUpperCase()+'_TEST_URL'],
  max:2,connectionTimeoutMillis:3000,statement_timeout:5000,lock_timeout:3000});
const event=(e:ApOriginEvidence):SearchPublicUpsertV1=>({
  stableDocId:'ap:'+e.objectUri,upsertKind:'full',protocolSource:'ap',sourceKind:'remote',
  ap:{objectUri:e.objectUri},author:{apUri:e.actorUri},content:{text:'Synthetic AP projection proof',createdAt:date},indexedAt:date,
});
describe.skipIf(!enabled)('AP same-authority reservation and physical projection race (inactive)',()=>{
  const op=pool('observer'),op2=pool('observer'),rp=pool('reader'),wp=pool('writer'),wp2=pool('writer'),pp=pool('purger');
  const observer=new PostgresApOriginConsent(op),second=new PostgresApOriginConsent(op2),reader=new PostgresApOriginConsentReader(rp);
  const writer=new PostgresApProjectionWriteReservations(wp),writer2=new PostgresApProjectionWriteReservations(wp2);
  const purger=new PostgresApProjectionPurge(pp);
  const client=new Client({node:url,maxRetries:0,requestTimeout:30000});
  const store=new DefaultOpenSearchClient(client);
  const alias=new InMemorySearchDocAliasCache();
  const index=new PublicContentIndexWriter(store,alias,new DefaultSearchDedupService(alias));
  beforeAll(async()=>{
    const info=await client.info();
    expect(info.body.cluster_name).toBe('papel-consent-projection-ci');
    expect(info.body.version.number).toBe('3.10.1');
    const bootstrap=new OpenSearchBootstrapService({opensearchUrl:url,opensearchSslVerify:true,freshIndexCodec:'zstd',maxRetries:5,
      baseRetryDelayMs:100,maxRetryDelayMs:2000,bootstrapTimeoutMs:60000});
    try{await bootstrap.bootstrap();}finally{await bootstrap.close();}
  },70000);
  afterAll(async()=>{await Promise.all([op.end(),op2.end(),rp.end(),wp.end(),wp2.end(),pp.end(),client.close()]);});

  async function allow(e:ApOriginEvidence):Promise<ApOriginState>{
    const state=await observer.observe(e,null);
    expect(state).toMatchObject({decision:'allow',generation:'1'});
    return state!;
  }
  async function physicalPurge(e:ApOriginEvidence){
    // Existing writer uses the exact AP owner guard. This isolated case is
    // canonical remote AP-only, with no cross-protocol merge or shared alias.
    await index.onDelete({stableDocId:event(e).stableDocId,apOwner:{actorUri:e.actorUri,objectUri:e.objectUri},
      reason:'search_consent_revoked',deleteMode:'hard',deletedAt:date});
    expect(await store.get(event(e).stableDocId)).toBeNull();
  }

  it.skipIf(restarting)('backfills prior denies; serializes deny-before-create; rejects stale or wrong-owner reservations',async()=>{
    expect(await purger.pending({actorUri:'https://origin.example/users/alice',objectUri:oldDenial})).not.toBeNull();
    const e=make(),deny={...e,decision:'deny' as const,digest:'b'.repeat(64)};
    const denied=await observer.observe(deny,null);
    expect(denied).toMatchObject({decision:'deny',generation:'1'});
    expect(await second.observe(e,null)).toEqual(denied);
    expect(await writer.reserve({...e,generation:'1'},e,randomUUID())).toBeNull();
    const wrong={...e,actorUri:otherActor};
    expect(await writer.reserve({...wrong,generation:'1'},wrong,randomUUID())).toBeNull();
    expect(await purger.pending(wrong)).toBeNull();
    expect(await apProjectionReadEligible(reader,{...e,generation:'1'},e)).toBe(false);
    const receipt=await purger.pending(e);
    expect(receipt).not.toBeNull();
    await physicalPurge(e);
    expect(await purger.acknowledgeConfirmed({...receipt!,actorUri:otherActor})).toBe(false);
    await expect(new PostgresApProjectionPurge(wp).acknowledgeConfirmed(receipt!)).rejects.toMatchObject({code:'42501'});
    expect(await purger.acknowledgeConfirmed(receipt!)).toBe(true);
    expect(await observer.observe(deny,null)).toEqual(denied);
    expect(await purger.pending(e)).toBeNull(); // repeat deny is not a new purge
    expect(await reader.read(e)).toEqual(denied);
  },30000);

  it.skipIf(restarting)('serializes an uncommitted initial deny against competing observation and reservation',async()=>{
    const e=make(),tx=await op.connect();
    let observations:Promise<unknown[]>|undefined;
    try{
      await tx.query('BEGIN');
      await tx.query('SELECT papel_search_consent.observe_ap_origin($1,$2,$3,$4,NULL)',
        [e.actorUri,e.objectUri,'deny','b'.repeat(64)]);
      observations=Promise.all([second.observe(e,null),writer.reserve({...e,generation:'1'},e,randomUUID())]);
      // The fresh observation must wait for the owning transaction's row.
      // A plain lookup may refuse the absent row without waiting; no admission.
      expect(await Promise.race([observations.then(()=>true),new Promise<boolean>(r=>setTimeout(()=>r(false),50))])).toBe(false);
      await tx.query('COMMIT');
      const [observed,reservation]=await observations;
      expect(observed).toMatchObject({decision:'deny',generation:'1'});
      expect(reservation).toBeNull();
      expect(await purger.pending(e)).not.toBeNull();
    }finally{
      await tx.query('ROLLBACK');
      tx.release();
      await observations?.catch(()=>undefined);
    }
  },10000);

  it.skipIf(restarting)('does not reuse a settlement receipt or confuse source generation with operational epochs',async()=>{
    const e=make(),state=await allow(e),id=randomUUID();
    const first=await writer.reserve(state,e,id);
    expect(first).not.toBeNull();
    expect(await writer2.reserve(state,e,id)).toBeNull();
    expect(await reader.read(e)).toEqual(state);
    expect(await apProjectionReadEligible(reader,state,e)).toBe(true);
    expect(await apProjectionReadEligible(reader,state,null)).toBe(false);
    expect(await writer.settleConfirmed(first!)).toBe(true); // no dispatch
    const again=await writer2.reserve(state,e,id);
    expect(again).not.toBeNull();
    expect(again!.writeEpoch).not.toBe(first!.writeEpoch);
    expect(await writer.settleConfirmed(first!)).toBe(false);
    expect(await writer.settleConfirmed({...again!,actorUri:otherActor})).toBe(false);
    expect(await writer.settleConfirmed({...again!,digest:'c'.repeat(64)})).toBe(false);
    expect(await writer2.settleConfirmed(again!)).toBe(true);
    const b={...e,digest:'d'.repeat(64)};
    expect(await observer.observe(b,state.generation)).toMatchObject({generation:'2'});
    expect(await writer.reserve(state,e,randomUUID())).toBeNull();
    expect(await apProjectionReadEligible(reader,state,b)).toBe(false);
    expect(await apProjectionReadEligible(reader,state,e)).toBe(false);
    // Actual cap, exact generation, no implicit expiry: 32 reservations
    // survive while the 33rd is refused; a definitive settlement frees a slot.
    const updated={...b,generation:'2'};
    const reservations:ApProjectionWriteReservation[]=[];
    for(let i=0;i<32;i++){
      const item=await writer.reserve(updated,b,randomUUID());
      expect(item).not.toBeNull();
      reservations.push(item!);
    }
    expect(await writer2.reserve(updated,b,randomUUID())).toBeNull();
    expect(await writer.settleConfirmed(reservations[0]!)).toBe(true);
    const replacement=await writer2.reserve(updated,b,randomUUID());
    expect(replacement).not.toBeNull();
    for(const item of reservations.slice(1))expect(await writer.settleConfirmed(item)).toBe(true);
    expect(await writer2.settleConfirmed(replacement!)).toBe(true);
    await expect(new PostgresApProjectionWriteReservations(rp).reserve({...b,generation:'2'},b,randomUUID())).rejects.toMatchObject({code:'42501'});
    await expect(new PostgresApProjectionPurge(wp).pending(e)).rejects.toMatchObject({code:'42501'});
    await expect(wp.query('SELECT * FROM papel_search_consent.ap_projection_write')).rejects.toMatchObject({code:'42501'});
    await expect(pp.query('SELECT * FROM papel_search_consent.ap_origin')).rejects.toMatchObject({code:'42501'});
  },30000);

  it.skipIf(restarting)('fences two actual writers paused before and after the effect; re-purges only the exact author object',async()=>{
    const e=make(),unrelated=make(),state=await allow(e);
    await index.onUpsert(event(unrelated));
    const [pre,post]=await Promise.all([writer.reserve(state,e,randomUUID()),writer2.reserve(state,e,randomUUID())]);
    expect(pre).not.toBeNull();expect(post).not.toBeNull();
    // Controlled interleaving: post dispatched and actual effect returned,
    // but acknowledgement is delayed; pre has been admitted but not sent.
    await index.onUpsert(event(e));
    expect(await store.get(event(e).stableDocId)).toMatchObject({author:{apUri:actorUri},ap:{objectUri:e.objectUri}});
    expect(await apProjectionReadEligible(reader,state,e)).toBe(true);
    const wrong={...e,actorUri:otherActor};
    expect(await second.observe({...wrong,decision:'deny',digest:'b'.repeat(64)},null)).toBeNull();
    await index.onDelete({stableDocId:event(e).stableDocId,apOwner:wrong,reason:'search_consent_revoked',deleteMode:'hard',deletedAt:date});
    expect(await store.get(event(e).stableDocId)).not.toBeNull();
    const denied=await observer.observe({...e,decision:'deny',digest:'b'.repeat(64)},state.generation);
    expect(denied).toMatchObject({decision:'deny',generation:'2'});
    // Actual document still physically exists, yet disclosure predicate refuses.
    expect(await apProjectionReadEligible(reader,state,e)).toBe(false);
    expect(await store.get(event(e).stableDocId)).not.toBeNull();
    expect(await writer.reserve(state,e,randomUUID())).toBeNull();
    const early=await purger.pending(e);
    expect(early).not.toBeNull();
    await physicalPurge(e);
    expect(await purger.acknowledgeConfirmed(early!)).toBe(false);
    // The in-flight write can physically arrive after first purge; no new
    // admission is possible and the reservation remains until settled.
    await index.onUpsert(event(e));
    expect(await store.get(event(e).stableDocId)).not.toBeNull();
    expect(await apProjectionReadEligible(reader,state,e)).toBe(false);
    expect(await writer.settleConfirmed(pre!)).toBe(true);
    expect(await purger.acknowledgeConfirmed(early!)).toBe(false);
    const middle=await purger.pending(e);
    expect(middle!.epoch).not.toBe(early!.epoch);
    await physicalPurge(e);
    expect(await purger.acknowledgeConfirmed(middle!)).toBe(false);
    expect(await writer2.settleConfirmed(post!)).toBe(true);
    expect(await purger.acknowledgeConfirmed(middle!)).toBe(false);
    const final=await purger.pending(e);
    expect(final!.epoch).not.toBe(middle!.epoch);
    await physicalPurge(e);
    expect(await purger.acknowledgeConfirmed(final!)).toBe(true);
    expect(await purger.pending(e)).toBeNull();
    expect(await store.get(event(unrelated).stableDocId)).toMatchObject({ap:{objectUri:unrelated.objectUri}});
    expect(await reader.read(e)).toEqual(denied);
    expect(await second.observe(e,null)).toEqual(denied);
    expect(await writer.reserve(state,e,randomUUID())).toBeNull();
    expect(await apProjectionReadEligible(reader,state,e)).toBe(false);
  },30000);

  it.skipIf(restarting)('persists an unresolved post-effect reservation and withdrawal across PostgreSQL restart',async()=>{
    const e=evidence(restartUri),state=await allow(e);
    const unknown=await writer.reserve(state,e,randomUUID());
    expect(unknown).not.toBeNull();
    await index.onUpsert(event(e)); // receipt deliberately not settled
    expect(await store.get(event(e).stableDocId)).not.toBeNull();
    await observer.observe({...e,decision:'deny',digest:'b'.repeat(64)},state.generation);
    expect(await purger.pending(e)).not.toBeNull();
  },30000);
  it.skipIf(!restarting)('retains unknown reservation after restart; never acknowledges even after actual purge',async()=>{
    const e=evidence(restartUri),state={...e,generation:'1'};
    expect(await reader.read(e)).toMatchObject({decision:'deny',generation:'2'});
    expect(await store.get(event(e).stableDocId)).not.toBeNull();
    expect(await apProjectionReadEligible(reader,state,e)).toBe(false);
    expect(await writer.reserve(state,e,randomUUID())).toBeNull();
    const receipt=await purger.pending(e);
    expect(receipt).not.toBeNull();
    await physicalPurge(e);
    expect(await purger.acknowledgeConfirmed(receipt!)).toBe(false);
    expect(await purger.pending(e)).toEqual(receipt);
    expect(await second.observe(e,null)).toMatchObject({decision:'deny',generation:'2'});
  },30000);
});
