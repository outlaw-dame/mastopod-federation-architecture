import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { Client } from '@opensearch-project/opensearch';
import { PublicContentMapping } from '../src/search/mappings/PublicContentMapping.js';
import { PublicAuthorMapping } from '../src/search/mappings/PublicAuthorMapping.js';
import { DefaultOpenSearchClient } from '../src/search/writer/OpenSearchClient.js';
import { PublicContentIndexWriter, tombstoneOf } from '../src/search/writer/PublicContentIndexWriter.js';
import { InMemorySearchDocAliasCache } from '../src/search/writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../src/search/aliases/SearchDedupService.js';
import type { PublicContentDocument } from '../src/search/models/PublicContentDocument.js';

// This rehearses storage mechanics only. The synthetic eligibility fixture
// is not the live provider policy, and no runtime alias or source offset moves.
if (process.env.CI !== 'true' || process.env.PAPEL_GENERATION_PROOF !== 'confirmed')
  throw new Error('Disposable CI generation rehearsal only');
const client = new Client({node:'http://127.0.0.1:19204',requestTimeout:30000,maxRetries:0});
const oldContent='papel-gen-ci-content-lz4';
const oldAuthor='papel-gen-ci-author-lz4';
const nextContent='papel-gen-ci-content-zstd';
const nextAuthor='papel-gen-ci-author-zstd';
const names=[oldContent,oldAuthor,nextContent,nextAuthor];
const now='2026-12-13T00:00:00.000Z';
const content = (id:string, owner:string, text:string) => ({
  stableDocId:id,canonicalContentId:id,text,textRaw:text,author:{canonicalId:owner},
  isDeleted:false,createdAt:now,indexedAt:now,tags:['generation-proof']
});
const author = (id:string,name:string) => ({stableAuthorId:id,canonicalAccountId:id,displayName:name,summaryText:'generation-proof author',searchConsentPublic:true,updatedAt:now});
const retained=content('retained','retained-owner','generationproof multilingual public text 日本語 🌱');
const updated=content('retained','retained-owner','generationproof updated public text 日本語 🌱');
const withdrawn=content('withdrawn','withdrawn-owner','generationproof obsolete text');
const deleted=content('deleted','retained-owner','generationproof deleted post');
const retainedAuthor=author('retained-owner','Retained author');
const withdrawnAuthor=author('withdrawn-owner','Withdrawn author');
const fresh=content('fresh','retained-owner','generationproof new public text');
async function create(index:string,mapping:typeof PublicContentMapping|typeof PublicAuthorMapping,compressed:boolean) {
  const r=await client.indices.create({index,body:{settings:{...mapping.settings,index:{
    ...mapping.settings.index,number_of_shards:1,number_of_replicas:0,
    ...(compressed?{codec:'zstd' as const,'codec.compression_level':1}:{codec:'default' as const})
  }},mappings:mapping.mappings}});
  assert.equal(r.body.acknowledged,true);
}
async function put(index:string,id:string,value:Record<string,unknown>){
  const r=await client.index({index,id,body:value,refresh:'wait_for'});
  assert.equal(r.body._shards.failed,0);
  assert(['created','updated'].includes(r.body.result));
}
async function get(index:string,id:string) {
  const r=await client.get({index,id});
  assert.equal(r.body.found,true);
  return r.body._source;
}
async function remove(index:string,id:string) {
  const r=await client.delete({index,id,refresh:'wait_for'});
  assert.equal(r.body.result,'deleted');assert.equal(r.body._shards.failed,0);
}
async function hits(index:string,query:string,field:string,key:string){
  const r=await client.search({index,allow_partial_search_results:false,body:{
    size:10,track_total_hits:true,query:{match:{[field]:query}},sort:[{[key]:'asc'}],_source:false
  }});
  assert.equal(r.body.timed_out,false);assert.equal(r.body._shards.failed,0);
  const count=await client.count({index});assert.equal(count.body._shards.failed,0);
  const ids=r.body.hits.hits.map(h=>h._id);
  assert.equal(count.body.count,ids.length);
  return ids;
}
const created:string[]=[];

/** Storage-only A/B: the canonical mapping must not be mutated. */
const bridgeLeaves = {
  copies: ['cid','likeCount','repostCount','replyCount'],
  originEngagement: ['likeCount','repostCount','replyCount'],
} as const;
function candidateMapping() {
  const mapping = structuredClone(PublicContentMapping);
  const bridge = mapping.mappings.properties.bridge.properties;
  for (const [group, fields] of Object.entries(bridgeLeaves)) {
    const properties = bridge[group as keyof typeof bridgeLeaves].properties as unknown as Record<string,{ index?: boolean; doc_values?: boolean }>;
    for (const field of fields) {
      assert.equal(properties[field]?.index,false);
      properties[field]!.doc_values=false;
    }
  }
  assert.equal(bridge.originalUrl.index,false);
  (bridge.originalUrl as unknown as { doc_values?: boolean }).doc_values=false;
  return mapping;
}
const bridgeCount=6000;
const bridgeBatch=200;
function sample(i:number): PublicContentDocument {
  const key='bridge-fixture-'+String(i).padStart(6,'0');
  const hash=createHash('sha256').update(key).digest('hex');
  const ap='https://origin.example.test/posts/'+key;
  const at='at://did:plc:fixtureauthor/app.bsky.feed.post/'+key;
  const origin = {likeCount:i%71,repostCount:i%29,replyCount:i%13};
  const copies = [
    {protocol:'at' as const,uri:'at://did:plc:fixturecopy/app.bsky.feed.post/'+key,cid:'bafy'+hash,likeCount:i%17,repostCount:i%11,replyCount:i%7},
    {protocol:'ap' as const,uri:'https://copy.example.test/posts/'+key,likeCount:i%5,repostCount:i%3,replyCount:i%19},
  ];
  const mixed = i%5<2;
  const standIn=i%10===0;
  return {stableDocId:key,canonicalContentId:ap,protocolPresence:['ap','at'],
    ap:{objectUri:ap},at:{uri:at,did:'did:plc:fixtureauthor',cid:'bafy'+hash},
    sourceKind:'remote',author:{canonicalId:i===10?'withdraw-owner':'retained-owner',apUri:'https://origin.example.test/users/'+(i===10?'withdraw-owner':'retained-owner')},
    text:'bridgefixture multilingual discussion 日本語 🌱 '+hash.slice(0,16),
    tags:['bridgefixture'],hasMedia:false,mediaCount:0,
    engagement:mixed?{likeCount:origin.likeCount+copies[0]!.likeCount+copies[1]!.likeCount,
      repostCount:origin.repostCount+copies[0]!.repostCount+copies[1]!.repostCount,
      replyCount:standIn?Math.max(origin.replyCount,...copies.map(x=>x.replyCount)):origin.replyCount}:origin,
    ...(mixed?{bridge:{copies,originEngagement:origin,...(standIn?{standIn:true,originalUrl:ap}:{})}}:{}),
    isDeleted:false,createdAt:now,indexedAt:now};
}
function quantile(xs:number[],p:number) {
  const sorted=[...xs].sort((a,b)=>a-b);
  assert.ok(sorted.length>0);
  return sorted[Math.ceil(sorted.length*p)-1]!;
}
async function bridgeArm(arm:'baseline'|'candidate',round:number) {
  const index='papel-gen-ci-bridge-'+arm+'-'+round;
  assert.equal((await client.indices.exists({index})).body,false);
  const mapping=arm==='candidate'?candidateMapping():PublicContentMapping;
  const r=await client.indices.create({index,body:{settings:{...mapping.settings,index:{...mapping.settings.index,
    number_of_shards:1,number_of_replicas:0,refresh_interval:'1s',codec:'zstd','codec.compression_level':1}},
    mappings:mapping.mappings}});
  assert.equal(r.body.acknowledged,true);
  created.push(index);
  // Only the fixed canonical index name is accepted by the adapter, and it
  // is redirected into this known newly-created disposable fixture index.
  const scope=(params:any)=>{
    assert.equal(params.index,'public-content-v1');
    return {...params,index};
  };
  const store=new DefaultOpenSearchClient({
    update:(params:any)=>client.update(scope(params)),
    get:(params:any)=>client.get(scope(params)),
    mget:(params:any)=>client.mget(scope(params)),
    index:(params:any)=>client.index(scope(params)),
    delete:(params:any)=>client.delete(scope(params)),
    deleteByQuery:(params:any)=>client.deleteByQuery(scope(params)),
    indices:{refresh:(params:any)=>client.indices.refresh(scope(params))}
  });
  const aliases=new InMemorySearchDocAliasCache();
  const writer=new PublicContentIndexWriter(store,aliases,new DefaultSearchDedupService(aliases));
  const expected=new Map<string,PublicContentDocument>();
  const writeMs:number[]=[];
  const queryMs:number[]=[];
  const start=performance.now();
  // Fold exact mapped leaves back into the published mapping and check every
  // other setting stays the same. The runtime map has no doc_values override.
  const actual=await client.indices.getMapping({index});
  const properties=(actual.body as any)[index].mappings.properties.bridge.properties;
  for(const [group,fields] of Object.entries(bridgeLeaves))for(const leaf of fields){
    assert.equal(properties[group].properties[leaf].index,false);
    assert.equal(properties[group].properties[leaf].doc_values??true,arm==='baseline');
  }
  assert.equal(properties.originalUrl.index,false);
  assert.equal(properties.originalUrl.doc_values??true,arm==='baseline');
  for(let offset=0;offset<bridgeCount;offset+=bridgeBatch){
    const docs=Array.from({length:Math.min(bridgeBatch,bridgeCount-offset)},(_,j)=>sample(offset+j));
    const body=docs.flatMap(doc=>[{index:{_id:doc.stableDocId}},doc]);
    const began=performance.now();
    const result=await client.bulk({index,body,refresh:false});
    writeMs.push(performance.now()-began);
    assert.equal(result.body.errors,false);
    assert.equal(result.body.items.length,docs.length);
    for(const doc of docs)expected.set(doc.stableDocId,doc);
  }
  await client.indices.refresh({index});
  // Exercise the incumbent production engagement script, not a reimplemented
  // increment. The copy CID, own counts and origin URL must survive exactly.
  const affected=sample(0);
  await writer.onPartialUpdate({stableDocId:affected.stableDocId,updateKind:'engagement_delta',deltas:{likeCount:3,repostCount:2,replyCount:1},indexedAt:now});
  affected.engagement!.likeCount!+=3;
  affected.engagement!.repostCount!+=2;
  affected.engagement!.replyCount!+=1;
  affected.bridge!.originEngagement!.likeCount!+=3;
  affected.bridge!.originEngagement!.repostCount!+=2;
  affected.bridge!.originEngagement!.replyCount!+=1;
  expected.set(affected.stableDocId,affected);
  assert.deepEqual(await store.get(affected.stableDocId),affected);

  // The incumbent copy removal shrinks only the copy membership and resets
  // the alias. Replaying the same Delete must not remove the original.
  const copyHolder=sample(1);
  const removedCopy=copyHolder.bridge!.copies![1]!;
  await aliases.setApUri(removedCopy.uri,copyHolder.stableDocId);
  const copyDelete={stableDocId:'ap:'+removedCopy.uri,apDeleter:'https://copy.example.test/users/fixture',
    reason:'ap_tombstone',deleteMode:'soft',deletedAt:now} as const;
  await writer.onDelete(copyDelete);
  const retainedCopy=await store.get(copyHolder.stableDocId);
  assert.ok(retainedCopy);
  const retainedCopies=copyHolder.bridge!.copies!.slice(0,1);
  copyHolder.bridge!.copies=retainedCopies;
  copyHolder.engagement={likeCount:copyHolder.bridge!.originEngagement!.likeCount!+retainedCopies[0]!.likeCount!,
    repostCount:copyHolder.bridge!.originEngagement!.repostCount!+retainedCopies[0]!.repostCount!,
    replyCount:copyHolder.bridge!.originEngagement!.replyCount};
  copyHolder.indexedAt=retainedCopy.indexedAt; // writer stamps the actual time
  assert.deepEqual(retainedCopy,copyHolder);
  assert.equal(await aliases.getByApUri(removedCopy.uri),copyDelete.stableDocId);
  await writer.onDelete(copyDelete);
  assert.deepEqual(await store.get(copyHolder.stableDocId),copyHolder);
  expected.set(copyHolder.stableDocId,copyHolder);

  const soft=sample(6);
  await writer.onDelete({stableDocId:soft.stableDocId,apOwner:{objectUri:soft.ap!.objectUri,actorUri:soft.author.apUri!},
    reason:'ap_tombstone',deleteMode:'soft',deletedAt:now});
  const tombstone=await store.get(soft.stableDocId);
  assert.ok(tombstone?.isDeleted);
  assert.equal(tombstone.text,'');
  assert.deepEqual(tombstone,tombstoneOf(soft,tombstone.indexedAt));
  expected.set(soft.stableDocId,tombstone);
  // Actual incumbent author purge; a stale source is rejected by the
  // fixture's pre-admission decision, not by a claimed production fence.
  const withdrawn=sample(10);
  const denied=new Set([withdrawn.stableDocId]);
  await store.deleteByAuthor({canonicalId:'withdraw-owner'});
  expected.delete(withdrawn.stableDocId);
  if(!denied.has(withdrawn.stableDocId))await store.upsert(withdrawn.stableDocId,withdrawn);
  assert.equal(await store.get(withdrawn.stableDocId),null);
  // Scoped stable-ID, native AP/AT, and copy URI reads all refer to one
  // canonical result; the retained identity terms must remain available.
  for(let i=0;i<60;i++){
    const doc=expected.get(sample(i%5===0?0:i*5+1).stableDocId);
    if(!doc || doc.isDeleted)continue;
    const refs=[{'ap.objectUri':doc.ap!.objectUri},{'at.uri':doc.at!.uri},
      ...(doc.bridge?.copies??[]).map(copy=>({'bridge.copies.uri':copy.uri}))];
    for(const term of refs){
      const began=performance.now();
      const hit=await client.search({index,allow_partial_search_results:false,body:{
        size:2,track_total_hits:true,query:{bool:{filter:[{term},{term:{isDeleted:false}}]}}}});
      queryMs.push(performance.now()-began);
      assert.equal(hit.body.timed_out,false);
      assert.equal(hit.body._shards.failed,0);
      assert.deepEqual(hit.body.hits.hits.map(h=>h._source),[expected.get(doc.stableDocId)]);
    }
  }
  // Verify every source, including the withdrawn ID, via actual mget.
  for(let offset=0;offset<bridgeCount;offset+=bridgeBatch){
    const ids=Array.from({length:Math.min(bridgeBatch,bridgeCount-offset)},(_,j)=>sample(offset+j).stableDocId);
    const found=await store.getMany(ids);
    for(const id of ids)assert.deepEqual(found.get(id),expected.get(id)??null);
  }
  const removedLookup=await client.search({index,allow_partial_search_results:false,body:{query:{term:{'bridge.copies.uri':removedCopy.uri}}}});
  assert.equal(removedLookup.body.timed_out,false);
  assert.equal(removedLookup.body._shards.failed,0);
  assert.equal(removedLookup.body.hits.hits.length,0);
  const read=await client.search({index,allow_partial_search_results:false,body:{
    size:50,track_total_hits:true,query:{term:{tags:'bridgefixture'}},
    sort:[{'engagement.likeCount':'desc'},{stableDocId:'asc'}],_source:false}});
  assert.equal(read.body.timed_out,false);
  assert.equal(read.body._shards.failed,0);
  const hits=read.body.hits.hits.map(h=>h._id);
  const sorted=[...expected.values()].filter(d=>!d.isDeleted).sort((a,b)=>(b.engagement!.likeCount!-a.engagement!.likeCount!)||a.stableDocId.localeCompare(b.stableDocId)).slice(0,50).map(d=>d.stableDocId);
  assert.deepEqual(hits,sorted);
  const count=await client.count({index});
  assert.equal(count.body.count,expected.size);
  assert.equal(count.body._shards.failed,0);
  const elapsedMs=performance.now()-start;
  const fixtureRequest=async(path:string,method='GET')=>{
    assert.match(index,/^papel-gen-ci-bridge-(baseline|candidate)-[01]$/);
    const rr=await fetch('http://127.0.0.1:19204/'+index+path,{method,signal:AbortSignal.timeout(120000)});
    assert.ok(rr.ok,method+' '+path+' status '+rr.status);
    return rr.json();
  };
  const stats=async()=>{const response=await fixtureRequest('/_stats/store,docs,segments,translog');
    assert.equal(response._shards.failed,0);
    return response.indices[index].primaries;};
  const before=await stats();
  // Controlled comparison only: stop writes to the two disposable arms.
  // A force merge is not a runtime recommendation; it normalizes segment shape.
  const merge=await fixtureRequest('/_forcemerge?max_num_segments=1&flush=true','POST');
  assert.equal(merge._shards.failed,0);
  const after=await stats();
  assert.equal(after.docs.count,expected.size);
  assert.ok(after.store.size_in_bytes>0);
  console.log(JSON.stringify({proof:'papel-bridge-source-doc-values',arm,round,initial:bridgeCount,retained:expected.size,
    primaryBytesBeforeMerge:before.store.size_in_bytes,primaryBytesAfterMerge:after.store.size_in_bytes,
    bytesPerRetainedDoc:after.store.size_in_bytes/expected.size,segments:after.segments.count,deletedDocs:after.docs.deleted,
    bulkP95Ms:quantile(writeMs,.95),lookupP95Ms:quantile(queryMs,.95),lookupP99Ms:quantile(queryMs,.99),elapsedMs,
    exactSourceParity:true,incumbentEngagementScript:true,identityLookupParity:true,incumbentAuthorPurge:true,incumbentCopyDeleteReplay:true,ordinarySoftTombstone:true,
    fixtureReplayGateOnly:true,productionWithdrawalReplayQualified:false,liveCutover:false}));
  assert.equal((await client.indices.delete({index})).body.acknowledged,true);
  created.splice(created.indexOf(index),1);
  return {arm,round,bytes:after.store.size_in_bytes as number,before:before.store.size_in_bytes as number};
}

try {
  const info=await client.info();
  assert.equal(info.body.version.number,'3.10.1');
  assert.equal(info.body.cluster_name,'papel-generation-ci');
  // Never operate on preexisting indices, even in the disposable cluster.
  for(const index of names)assert.equal((await client.indices.exists({index})).body,false);
  for(const [index,mapping,compressed] of [
    [oldContent,PublicContentMapping,false],[oldAuthor,PublicAuthorMapping,false],
    [nextContent,PublicContentMapping,true],[nextAuthor,PublicAuthorMapping,true]
  ] as const){await create(index,mapping,compressed);created.push(index);}
  for(const [id,d] of [['retained',retained],['withdrawn',withdrawn],['deleted',deleted]] as const)
    await put(oldContent,id,d);
  await put(oldAuthor,'retained-owner',retainedAuthor);
  await put(oldAuthor,'withdrawn-owner',withdrawnAuthor);
  // Copy only the approved fixture inventory into the new generation.
  // This is deliberately not an unconditional reindex of the stale source.
  await put(nextContent,'retained',await get(oldContent,'retained'));
  await put(nextContent,'deleted',await get(oldContent,'deleted'));
  await put(nextAuthor,'retained-owner',await get(oldAuthor,'retained-owner'));
  // Reconcile fixture changes arriving while the copy is being built.
  await put(oldContent,'retained',updated);
  await put(oldContent,'fresh',fresh);
  await remove(oldContent,'deleted');
  await remove(oldContent,'withdrawn');
  await remove(oldAuthor,'withdrawn-owner');
  await put(nextContent,'retained',await get(oldContent,'retained'));
  await put(nextContent,'fresh',await get(oldContent,'fresh'));
  await remove(nextContent,'deleted');
  for(const index of [oldContent,nextContent]){
    assert.deepEqual(await hits(index,'generationproof','text','stableDocId'),['fresh','retained']);
    assert.deepEqual(await get(index,'retained'),updated);
    assert.deepEqual(await get(index,'fresh'),fresh);
    for(const id of ['withdrawn','deleted'])assert.equal((await client.exists({index,id})).body,false);
  }
  for(const index of [oldAuthor,nextAuthor]){
    assert.deepEqual(await hits(index,'generation-proof','summaryText','stableAuthorId'),['retained-owner']);
    assert.deepEqual(await get(index,'retained-owner'),retainedAuthor);
    assert.equal((await client.exists({index,id:'withdrawn-owner'})).body,false);
  }
  for(const index of [nextContent,nextAuthor]){
    const response=await client.indices.getSettings({index,flat_settings:true});
    const settings=response.body[index]?.settings as Record<string,unknown>|undefined;
    assert.equal(settings?.['index.codec'],'zstd');
    assert.equal(String(settings?.['index.codec.compression_level']),'1');
  }
  console.log(JSON.stringify({proof:'papel-compressed-generation-storage-rehearsal',version:'3.10.1',
    copyAndReconciliation:true,sourceParity:true,withdrawnAndDeletedAbsent:true,
    codecReadback:true,oldGenerationRetained:true,liveCutover:false,fixturePolicyOnly:true}));
  // Release the tiny incumbent rehearsal indices before the bounded A/B.
  while(created.length){const index=created[created.length-1]!;assert.equal((await client.indices.delete({index})).body.acknowledged,true);created.pop();}
  const canonicalBefore=JSON.stringify(PublicContentMapping);
  for(let round=0;round<2;round++){
    const arms=round===0?['baseline','candidate'] as const:['candidate','baseline'] as const;
    const measured=[];
    for(const arm of arms)measured.push(await bridgeArm(arm,round));
    const baseline=measured.find(x=>x.arm==='baseline')!;
    const candidate=measured.find(x=>x.arm==='candidate')!;
    assert.equal(JSON.stringify(PublicContentMapping),canonicalBefore);
    console.log(JSON.stringify({proof:'papel-bridge-source-doc-values-pair',round,armOrder:arms,
      baselineBytes:baseline.bytes,candidateBytes:candidate.bytes,
      observedSavingsBytes:baseline.bytes-candidate.bytes,
      observedSavingsPercent:100*(baseline.bytes-candidate.bytes)/baseline.bytes,
      baselineBeforeMerge:baseline.before,candidateBeforeMerge:candidate.before,
      canonicalRuntimeMappingUnchanged:true,fixtureOnly:true}));
  }
}finally{
  for(const index of created)assert.equal((await client.indices.delete({index})).body.acknowledged,true);
  await client.close();
}
