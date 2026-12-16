import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client } from '@opensearch-project/opensearch';
import { DefaultOpenSearchClient, DefaultOpenSearchAuthorClient } from '../writer/OpenSearchClient.js';
import { randomUUID } from 'node:crypto';
import { PostgresAtProfileConsentFence } from '../service/PostgresAtProfileConsentFence.js';
import { PostgresAtPurgeClaims, settleRecordedPurgePage, reconcileClaimedAtProfileWithdrawal } from '../service/ClaimedAtProfileWithdrawal.js';
import { PostgresAtProjectionWriteReservations } from '../service/PostgresAtProjectionWriteReservations.js';
const enabled=process.env['PAPEL_CONSENT_PURGE_CLAIMS_PROOF']==='confirmed';
const restarting=process.env['PAPEL_CONSENT_PG_RESTART']==='confirmed';
const a='3jzfcijpj2z2a',b='3jzfcijpj2z2b',c='3jzfcijpj2z2c';
const marker='did:plc:papel-purge-claim-restart';
const completeMarker='did:plc:papel-confirmed-purge-restart';
const markerClaim='12345678-1234-4234-8234-123456789abc';
const did=()=> 'did:plc:'+randomUUID();
const poolFor=(role:string)=>new pg.Pool({connectionString:process.env['PAPEL_CONSENT_'+role.toUpperCase()+'_TEST_URL'],max:2,connectionTimeoutMillis:3000,statement_timeout:5000,lock_timeout:2000});
describe.skipIf(!enabled)('durable exclusive purge claim candidate',()=>{
  const op=poolFor('observer'),pp=poolFor('purger'),other=poolFor('purger'),wp=poolFor('writer');
  const observer=new PostgresAtProfileConsentFence(op),purger=new PostgresAtProfileConsentFence(pp);
  const writer=new PostgresAtProjectionWriteReservations(wp);
  const claim=async(pool:pg.Pool,id:string,token:string)=>(await pool.query<{generation:string|null}>(
    'SELECT papel_search_consent.claim_profile_purge($1,$2::uuid) AS generation',[id,token])).rows[0]!.generation;
  const api=new PostgresAtPurgeClaims(pp);
  const recordBoth=async(id:string,token:string,generation:string)=>{
    const receipt={did:id,claimId:token,generation};
    expect(await api.recordConfirmed(receipt,'content')).toBe(true);
    expect(await api.recordConfirmed(receipt,'authors')).toBe(true);
  };
  const finish=async(id:string,token:string,generation:string,completed=true)=>(await pp.query<{outcome:string}>(
    'SELECT papel_search_consent.finish_profile_purge($1,$2::uuid,$3::bigint,$4) AS outcome',[id,token,generation,completed])).rows[0]!.outcome;
  afterAll(()=>Promise.all([op.end(),pp.end(),other.end(),wp.end()]));
  it.skipIf(restarting)('allows only one independent purger and refuses the legacy acknowledgement path',async()=>{
    const id=did(),one=randomUUID(),two=randomUUID();
    const state=await observer.observe(id,b,'deny');
    const claims=await Promise.all([claim(pp,id,one),claim(other,id,two)]);
    expect(claims.filter(x=>x!==null)).toHaveLength(1);
    const generation=claims[0]??claims[1]!;
    const winner=claims[0]===null?two:one;
    await expect(purger.acknowledgePurge(state)).rejects.toMatchObject({code:'42501'});
    await expect(claim(op,id,randomUUID())).rejects.toMatchObject({code:'42501'});
    expect(await finish(id,randomUUID(),generation)).toBe('not_claimed');
    expect(await finish(id,winner,generation)).toBe('pending');
    expect(await api.recordConfirmed({did:id,claimId:winner,generation},'authors')).toBe(false);
    await recordBoth(id,winner,generation);
    expect(await finish(id,winner,generation)).toBe('acknowledged');
    expect(await finish(id,winner,generation)).toBe('not_claimed');
    expect(await purger.read(id)).toMatchObject({purge_pending:false});
  });
  it.skipIf(restarting)('retains pending state if a writer settles or a new observation supersedes the claim',async()=>{
    const id=did(),one=randomUUID();
    await observer.observe(id,a,'allow');
    const write=await writer.reserve(id,a,randomUUID());
    expect(write).not.toBeNull();
    await observer.observe(id,b,'deny');
    const generation=await claim(pp,id,one);
    expect(generation).not.toBeNull();
    expect(await writer.settleConfirmed(write!)).toBe(true);
    await observer.observe(id,c,'allow');
    expect(await writer.reserve(id,c,randomUUID())).toBeNull();
    await recordBoth(id,one,generation!);
    expect(await finish(id,one,generation!)).toBe('pending');
    const two=randomUUID(),fresh=await claim(other,id,two);
    expect(fresh).not.toBeNull();
    expect(await finish(id,two,fresh!,false)).toBe('pending');
    expect(await claim(pp,id,randomUUID())).toBeNull();
    await recordBoth(id,two,fresh!);
    expect(await finish(id,two,fresh!)).toBe('acknowledged');
    const admitted=await writer.reserve(id,c,randomUUID());
    expect(admitted).not.toBeNull();
    expect(await writer.settleConfirmed(admitted!)).toBe(true);
  });
  it.skipIf(restarting)('recovers actual dual-index deletion receipts after final settlement becomes unavailable',async()=>{
    const client=new Client({node:'http://127.0.0.1:19207',maxRetries:0,requestTimeout:30000});
    const content=new DefaultOpenSearchClient(client),authors=new DefaultOpenSearchAuthorClient(client);
    const id=did(),unrelated=did(),date='2026-12-15T00:00:00.000Z';
    try{
      const info=await client.info();
      expect(info.body.cluster_name).toBe('papel-consent-projection-ci');
      expect(info.body.version.number).toBe('3.10.1');
      for(const target of [id,unrelated]){
        await content.upsert(target,{stableDocId:target,protocolPresence:['at'],sourceKind:'remote',author:{did:target},
          text:'Synthetic confirmed receipt fixture',createdAt:date,indexedAt:date,isDeleted:false});
        await authors.upsert(target,{stableAuthorId:target,did:target,protocolPresence:['at'],sourceKind:'remote',
          displayName:'Synthetic receipt fixture',updatedAt:date,searchConsentPublic:true});
      }
      await observer.observe(id,b,'deny');
      const interrupted={claim:api.claim.bind(api),recordConfirmed:api.recordConfirmed.bind(api),
        async finishConfirmed():Promise<never>{throw Error('fixture final settlement unavailable');}};
      await expect(reconcileClaimedAtProfileWithdrawal(id,interrupted,{content,authors},new AbortController().signal))
        .rejects.toThrow('fixture final settlement unavailable');
      expect(await content.get(id)).toBeNull();
      expect(await authors.get(id)).toBeNull();
      expect(await content.get(unrelated)).not.toBeNull();
      expect(await authors.get(unrelated)).not.toBeNull();
      expect(await purger.read(id)).toMatchObject({purge_pending:true});
      expect((await api.listConfirmed(null,100)).some(row=>row.did===id)).toBe(true);
      expect(await settleRecordedPurgePage(api,null,100,new AbortController().signal)).toMatchObject({acknowledged:1});
      expect(await purger.read(id)).toMatchObject({purge_pending:false});
    }finally{await client.close();}
  },60000);
  it.skipIf(restarting)('leaves an unresolved claim durable for a separate restart proof',async()=>{
    await observer.observe(marker,b,'deny');
    expect(await claim(pp,marker,markerClaim)).toBe('2');
    await observer.observe(completeMarker,b,'deny');
    expect(await claim(pp,completeMarker,markerClaim)).toBe('2');
    await recordBoth(completeMarker,markerClaim,'2');
  });
  it.skipIf(!restarting)('does not reclaim an uncertain purge after PostgreSQL restarts',async()=>{
    expect(await claim(other,marker,randomUUID())).toBeNull();
    expect(await purger.read(marker)).toMatchObject({purge_pending:true,generation:'2'});
    expect(await writer.reserve(marker,c,randomUUID())).toBeNull();
    const page=await api.listConfirmed(null,100);
    expect(page).toContainEqual({did:completeMarker,claimId:markerClaim,generation:'2'});
    expect(page.some(row=>row.did===marker)).toBe(false);
    expect(await settleRecordedPurgePage(api,null,100,new AbortController().signal)).toMatchObject({acknowledged:1});
    expect(await purger.read(completeMarker)).toMatchObject({purge_pending:false});
    expect(await purger.read(marker)).toMatchObject({purge_pending:true});
    // No completion evidence for the abandoned claim: deliberately retain it.
  });
});
