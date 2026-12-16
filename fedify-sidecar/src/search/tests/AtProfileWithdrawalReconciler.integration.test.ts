import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client } from '@opensearch-project/opensearch';
import { randomUUID } from 'node:crypto';
import { FencedAtAuthorWriter } from '../service/FencedAtAuthorWriter.js';
import { PublicAuthorIndexWriter } from '../writer/PublicAuthorIndexWriter.js';
import { FencedAtContentWriter } from '../service/FencedAtContentWriter.js';
import { PostgresAtProjectionWriteReservations } from '../service/PostgresAtProjectionWriteReservations.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import type { SearchPublicUpsertV1, SearchAuthorUpsertV1 } from '../events/SearchEvents.js';
import { PostgresAtProfileConsentFence, passesAtProfileConsentFence } from '../service/PostgresAtProfileConsentFence.js';
import { recoverAtProfileWithdrawalPage } from '../service/AtProfileWithdrawalRecovery.js';
import { reconcileAtProfileWithdrawal } from '../service/AtProfileWithdrawalReconciler.js';
import { DefaultOpenSearchClient, DefaultOpenSearchAuthorClient } from '../writer/OpenSearchClient.js';
import { OpenSearchBootstrapService } from '../service/OpenSearchBootstrapService.js';

const enabled=process.env['CI']==='true'&&process.env['PAPEL_CONSENT_PROJECTION_PROOF']==='confirmed';
const restarting=process.env['PAPEL_CONSENT_PG_RESTART']==='confirmed';
const recoveryDid='did:plc:papel-projection-restart-fixture';
const a='3jzfcijpj2z2a',b='3jzfcijpj2z2b',c='3jzfcijpj2z2c',d='3jzfcijpj2z2d';
const date='2026-12-13T00:00:00.000Z';
const url='http://127.0.0.1:19207';
const poolFor=(role:string)=>new pg.Pool({connectionString:process.env['PAPEL_CONSENT_'+role.toUpperCase()+'_TEST_URL'],max:2,connectionTimeoutMillis:3000,statement_timeout:5000,lock_timeout:2000});
const did=()=> 'did:plc:'+randomUUID();

describe.skipIf(!enabled)('durable withdrawal and real projection reconciliation',()=>{
  const observerPool=poolFor('observer'),purgerPool=poolFor('purger'),writerPool=poolFor('writer');
  const observer=new PostgresAtProfileConsentFence(observerPool);
  const store=new PostgresAtProfileConsentFence(purgerPool);
  const client=new Client({node:url,maxRetries:0,requestTimeout:30000});
  const content=new DefaultOpenSearchClient(client),authors=new DefaultOpenSearchAuthorClient(client);
  const purge={content,authors};
  beforeAll(async()=>{
    const info=await client.info();
    expect(info.body.cluster_name).toBe('papel-consent-projection-ci');
    expect(info.body.version.number).toBe('3.10.1');
    const bootstrap=new OpenSearchBootstrapService({opensearchUrl:url,opensearchSslVerify:true,freshIndexCodec:'zstd',maxRetries:5,baseRetryDelayMs:100,maxRetryDelayMs:2000,bootstrapTimeoutMs:60000});
    try{await bootstrap.bootstrap();}finally{await bootstrap.close();}
  },70000);
  afterAll(async()=>{await Promise.all([observerPool.end(),purgerPool.end(),writerPool.end(),client.close()]);});
  async function seed(id:string){
    await content.upsert(id,{stableDocId:id,protocolPresence:['at'],sourceKind:'remote',author:{did:id},text:'Synthetic consent fixture',createdAt:date,indexedAt:date,isDeleted:false});
    await authors.upsert(id,{stableAuthorId:id,did:id,protocolPresence:['at'],sourceKind:'remote',displayName:'Synthetic fixture',updatedAt:date,searchConsentPublic:true});
  }
  it.skipIf(restarting)('reconciles exact content and author projections and leaves unrelated fixtures intact',async()=>{
    const id=did(),other=did();
    await observer.observe(id,a,'allow');
    await seed(id);
    await seed(other);
    const denied=await observer.observe(id,b,'deny');
    expect(denied.purge_pending).toBe(true);
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('acknowledged');
    expect(await content.get(id)).toBeNull();
    expect(await authors.get(id)).toBeNull();
    expect(await content.get(other)).not.toBeNull();
    expect(await authors.get(other)).not.toBeNull();
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('no_pending');
    expect(passesAtProfileConsentFence(await store.read(id),c)).toBe(false);
  },30000);
  it.skipIf(restarting)('retains pending state when the second projection has not completed',async()=>{
    const id=did();
    await seed(id);
    const denied=await observer.observe(id,b,'deny');
    await expect(reconcileAtProfileWithdrawal(id,store,{content,authors:{async deleteByDid(){throw new Error('fixture author store unavailable');}}})).rejects.toThrow('fixture author store unavailable');
    expect(await store.read(id)).toEqual(denied);
    expect(await content.get(id)).toBeNull();
    expect(await authors.get(id)).not.toBeNull();
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('acknowledged');
    expect(await authors.get(id)).toBeNull();
  },30000);
  it.skipIf(restarting)('does not acknowledge a superseded generation and reconciles the latest receipt',async()=>{
    const id=did();
    await seed(id);
    await observer.observe(id,b,'deny');
    expect(await reconcileAtProfileWithdrawal(id,store,{content,authors:{async deleteByDid(target){
      await authors.deleteByDid(target);
      await observer.observe(id,c,'allow');
      await observer.observe(id,d,'deny');
    }}})).toBe('superseded');
    expect(await store.read(id)).toMatchObject({revision:d,decision:'deny',purge_pending:true});
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('acknowledged');
    expect(await store.read(id)).toMatchObject({revision:d,decision:'deny',purge_pending:false});
  },30000);
  it.skipIf(restarting)('fences actual content writes across withdrawal and purges late confirmed writes',async()=>{
    const id=did(),uri='at://'+id+'/app.bsky.feed.post/fixture',docId='at:'+uri;
    const evidence={did:id,revision:a,uri,cid:'fixture-cid'};
    const event:SearchPublicUpsertV1={stableDocId:docId,upsertKind:'full',protocolSource:'at',sourceKind:'remote',
      at:{uri,did:id,cid:evidence.cid},author:{did:id},content:{text:'Synthetic fenced writer fixture',createdAt:date},indexedAt:date};
    const alias=new InMemorySearchDocAliasCache();
    const actual=new PublicContentIndexWriter(content,alias,new DefaultSearchDedupService(alias));
    const reservations=new PostgresAtProjectionWriteReservations(writerPool);
    const signal=new AbortController().signal;
    let enter!:()=>void,release!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;});
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const gate=new FencedAtContentWriter(reservations,{async onUpsert(row){
      enter();
      await barrier;
      await actual.onUpsert(row);
    }},async()=>true);
    await observer.observe(id,a,'allow');
    const writing=gate.onUpsert(event,evidence,signal);
    // Wait for actual writer admission, without leaving a hung test on error.
    try{
      await Promise.race([entered,writing.then(()=>{throw Error('Writer completed before barrier');})]);
      await observer.observe(id,b,'deny');
      expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('superseded');
      expect(await content.get(docId)).toBeNull();
    }finally{release();await writing;}
    expect(await content.get(docId)).not.toBeNull();
    expect((await store.read(id))?.purge_pending).toBe(true);
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('acknowledged');
    expect(await content.get(docId)).toBeNull();
    await expect(gate.onUpsert(event,evidence,signal)).rejects.toThrow('AT content projection admission unavailable');
    expect(await content.get(docId)).toBeNull();
  },30000);
  it.skipIf(restarting)('does not write on current authority refusal and retains an ambiguous write',async()=>{
    const id=did(),uri='at://'+id+'/app.bsky.feed.post/fixture',docId='at:'+uri;
    const evidence={did:id,revision:a,uri,cid:'fixture-cid'};
    const event:SearchPublicUpsertV1={stableDocId:docId,upsertKind:'full',protocolSource:'at',sourceKind:'remote',
      at:{uri,did:id,cid:evidence.cid},author:{did:id},content:{text:'Synthetic uncertain write',createdAt:date},indexedAt:date};
    const reservations=new PostgresAtProjectionWriteReservations(writerPool);
    const alias=new InMemorySearchDocAliasCache();
    const actual=new PublicContentIndexWriter(content,alias,new DefaultSearchDedupService(alias));
    const signal=new AbortController().signal;
    await observer.observe(id,a,'allow');
    let checks=0;
    const refused=new FencedAtContentWriter(reservations,actual,async()=>++checks===1);
    await expect(refused.onUpsert(event,evidence,signal)).rejects.toThrow('AT content projection admission unavailable');
    expect(await content.get(docId)).toBeNull();
    const uncertain=new FencedAtContentWriter(reservations,{async onUpsert(row){await actual.onUpsert(row);throw Error('fixture lost receipt');}},async()=>true);
    await expect(uncertain.onUpsert(event,evidence,signal)).rejects.toThrow('fixture lost receipt');
    expect(await content.get(docId)).not.toBeNull();
    await observer.observe(id,b,'deny');
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('superseded');
    expect(await content.get(docId)).toBeNull();
    expect((await store.read(id))?.purge_pending).toBe(true);
    // The disposable unresolved reservation deliberately survives; never
    // auto-settle it. Existing restart proof expects no failures, not zero pending.
  },30000);
  it.skipIf(restarting)('uses the real bulk writer with durable receipts and a concurrent withdrawal',async()=>{
    const alias=new InMemorySearchDocAliasCache();
    const actual=new PublicContentIndexWriter(content,alias,new DefaultSearchDedupService(alias));
    const reservations=new PostgresAtProjectionWriteReservations(writerPool);
    const signal=new AbortController().signal;
    const make=async()=>{
      const id=did(),uri='at://'+id+'/app.bsky.feed.post/fixture';
      await observer.observe(id,a,'allow');
      const evidence={did:id,revision:a,uri,cid:'fixture-cid'};
      const event:SearchPublicUpsertV1={stableDocId:'at:'+uri,upsertKind:'full',protocolSource:'at',sourceKind:'remote',
        at:{uri,did:id,cid:evidence.cid},author:{did:id},content:{text:'Synthetic fenced bulk fixture',createdAt:date},indexedAt:date};
      return {event,evidence};
    };
    const rows=await Promise.all([make(),make(),make()]);
    let enter!:()=>void,release!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;});
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const gate=new FencedAtContentWriter(reservations,{
      onUpsert:row=>actual.onUpsert(row),
      async onUpsertBatch(batch){enter();await barrier;await actual.onUpsertBatch(batch);}
    },async()=>true);
    const denied=rows[0]!;
    const writing=gate.onUpsertBatch(rows,signal);
    try{
      await Promise.race([entered,writing.then(()=>{throw Error('Bulk completed before barrier');})]);
      await observer.observe(denied.evidence.did,b,'deny');
      expect(await reconcileAtProfileWithdrawal(denied.evidence.did,store,purge)).toBe('superseded');
    }finally{release();await writing;}
    for(const row of rows)expect(await content.get(row.event.stableDocId)).not.toBeNull();
    expect(await reconcileAtProfileWithdrawal(denied.evidence.did,store,purge)).toBe('acknowledged');
    expect(await content.get(denied.event.stableDocId)).toBeNull();
    for(const row of rows.slice(1))expect(await content.get(row.event.stableDocId)).not.toBeNull();
    await expect(gate.onUpsertBatch(rows,signal)).rejects.toThrow('AT content projection admission unavailable');
    expect(await content.get(denied.event.stableDocId)).toBeNull();
  },30000);
  it.skipIf(restarting)('does not dispatch partial admission and retains all ambiguous bulk receipts',async()=>{
    const alias=new InMemorySearchDocAliasCache();
    const actual=new PublicContentIndexWriter(content,alias,new DefaultSearchDedupService(alias));
    const reservations=new PostgresAtProjectionWriteReservations(writerPool);
    const signal=new AbortController().signal;
    const make=async()=>{
      const id=did(),uri='at://'+id+'/app.bsky.feed.post/fixture';
      await observer.observe(id,a,'allow');
      const evidence={did:id,revision:a,uri,cid:'fixture-cid'};
      const event:SearchPublicUpsertV1={stableDocId:'at:'+uri,upsertKind:'full',protocolSource:'at',sourceKind:'remote',
        at:{uri,did:id,cid:evidence.cid},author:{did:id},content:{text:'Synthetic uncertain bulk',createdAt:date},indexedAt:date};
      return {event,evidence};
    };
    const rows=await Promise.all([make(),make()]);
    const admittedBeforeRefusal=await make();
    let dispatches=0;
    const gate=new FencedAtContentWriter(reservations,{onUpsert:row=>actual.onUpsert(row),
      async onUpsertBatch(batch){dispatches++;await actual.onUpsertBatch(batch);throw Error('fixture uncertain bulk receipt');}},
      async()=>true);
    const denied=await make();
    await observer.observe(denied.evidence.did,b,'deny');
    await expect(gate.onUpsertBatch([admittedBeforeRefusal,denied],signal)).rejects.toThrow('AT content projection admission unavailable');
    expect(dispatches).toBe(0);
    expect(await content.get(admittedBeforeRefusal.event.stableDocId)).toBeNull();
    // Exact withdrawal acknowledgement demonstrates that pre-dispatch cleanup
    // did not leave any known receipt outstanding.
    await observer.observe(admittedBeforeRefusal.evidence.did,b,'deny');
    expect(await reconcileAtProfileWithdrawal(admittedBeforeRefusal.evidence.did,store,purge)).toBe('acknowledged');
    // The second batch's ambiguity is retained.
    await expect(gate.onUpsertBatch(rows,signal)).rejects.toThrow('fixture uncertain bulk receipt');
    expect(dispatches).toBe(1);
    for(const row of rows){
      expect(await content.get(row.event.stableDocId)).not.toBeNull();
      await observer.observe(row.evidence.did,b,'deny');
      expect(await reconcileAtProfileWithdrawal(row.evidence.did,store,purge)).toBe('superseded');
      expect((await store.read(row.evidence.did))?.purge_pending).toBe(true);
      expect(await content.get(row.event.stableDocId)).toBeNull();
    }
  },30000);
  it.skipIf(restarting)('fences an actual remote author write until a concurrent withdrawal can reconcile it',async()=>{
    const id=did(),stableAuthorId='at:'+id;
    const evidence={did:id,revision:a,uri:'at://'+id+'/app.bsky.actor.profile/self',cid:'fixture-profile-cid'};
    const event:SearchAuthorUpsertV1={stableAuthorId,protocolSource:'at',sourceKind:'remote',did:id,
      displayName:'Synthetic fenced author',updatedAt:date,searchConsent:{publicSearchable:true,explicitlySet:false,source:'none'}};
    const actual=new PublicAuthorIndexWriter(authors);
    const reservations=new PostgresAtProjectionWriteReservations(writerPool);
    const signal=new AbortController().signal;
    let enter!:()=>void,release!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;});
    const barrier=new Promise<void>(resolve=>{release=resolve;});
    const gate=new FencedAtAuthorWriter(reservations,{async onUpsert(row){enter();await barrier;await actual.onUpsert(row);}},
      async(source,row)=>source.cid===evidence.cid&&row.displayName===event.displayName);
    await observer.observe(id,a,'allow');
    const writing=gate.onUpsert(event,evidence,signal);
    try{
      await Promise.race([entered,writing.then(()=>{throw Error('Author completed before barrier');})]);
      await observer.observe(id,b,'deny');
      expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('superseded');
      expect(await authors.get(stableAuthorId)).toBeNull();
    }finally{release();await writing;}
    expect(await authors.get(stableAuthorId)).not.toBeNull();
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('acknowledged');
    expect(await authors.get(stableAuthorId)).toBeNull();
    await expect(gate.onUpsert(event,evidence,signal)).rejects.toThrow('AT author projection admission unavailable');
  },30000);
  it.skipIf(restarting)('refuses unqualified author candidates and retains an ambiguous author write',async()=>{
    const id=did(),stableAuthorId='at:'+id;
    const evidence={did:id,revision:a,uri:'at://'+id+'/app.bsky.actor.profile/self',cid:'fixture-profile-cid'};
    const event:SearchAuthorUpsertV1={stableAuthorId,protocolSource:'at',sourceKind:'remote',did:id,
      updatedAt:date,searchConsent:{publicSearchable:true,explicitlySet:false,source:'none'}};
    const actual=new PublicAuthorIndexWriter(authors);
    const reservations=new PostgresAtProjectionWriteReservations(writerPool);
    const signal=new AbortController().signal;
    await observer.observe(id,a,'allow');
    let dispatched=0,checks=0;
    const refused=new FencedAtAuthorWriter(reservations,{async onUpsert(row){dispatched++;await actual.onUpsert(row);}},async()=>++checks===1);
    await expect(refused.onUpsert({...event,canonicalAccountId:'fixture-alias'},evidence,signal)).rejects.toThrow('AT author projection admission unavailable');
    await expect(refused.onUpsert(event,evidence,signal)).rejects.toThrow('AT author projection admission unavailable');
    expect(dispatched).toBe(0);
    expect(await authors.get(stableAuthorId)).toBeNull();
    await observer.observe(id,b,'deny');
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('acknowledged');
    await observer.observe(id,c,'allow');
    const uncertain=new FencedAtAuthorWriter(reservations,{async onUpsert(row){await actual.onUpsert(row);throw Error('fixture ambiguous author receipt');}},async()=>true);
    await expect(uncertain.onUpsert(event,{...evidence,revision:c},signal)).rejects.toThrow('fixture ambiguous author receipt');
    expect(await authors.get(stableAuthorId)).not.toBeNull();
    await observer.observe(id,d,'deny');
    expect(await reconcileAtProfileWithdrawal(id,store,purge)).toBe('superseded');
    expect(await authors.get(stableAuthorId)).toBeNull();
    expect((await store.read(id))?.purge_pending).toBe(true);
  },30000);
  it.skipIf(restarting)('persists a pending withdrawal for the separate recovery process',async()=>{
    await observer.observe(recoveryDid,a,'allow');
    await seed(recoveryDid);
    expect(await observer.observe(recoveryDid,b,'deny')).toMatchObject({purge_pending:true});
  },30000);
  it.skipIf(!restarting)('rediscovers and reconciles the persisted withdrawal without a replayed event',async()=>{
    const pending=await store.listPending(null,100);
    expect(pending.find(row=>row.did===recoveryDid)).toMatchObject({decision:'deny',revision:b,purge_pending:true});
    expect(await content.get(recoveryDid)).not.toBeNull();
    expect(await authors.get(recoveryDid)).not.toBeNull();
    const recovered=await recoverAtProfileWithdrawalPage(store,purge,{after:null,limit:100});
    expect(recovered.failed).toBe(0);
    expect(recovered.acknowledged).toBeGreaterThan(0);
    expect(await content.get(recoveryDid)).toBeNull();
    expect(await authors.get(recoveryDid)).toBeNull();
    expect(await store.read(recoveryDid)).toMatchObject({decision:'deny',revision:b,purge_pending:false});
    expect((await store.listPending(null,100)).some(row=>row.did===recoveryDid)).toBe(false);
  },30000);
});
