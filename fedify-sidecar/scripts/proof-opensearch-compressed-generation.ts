import assert from 'node:assert/strict';
import { Client } from '@opensearch-project/opensearch';
import { PublicContentMapping } from '../src/search/mappings/PublicContentMapping.js';
import { PublicAuthorMapping } from '../src/search/mappings/PublicAuthorMapping.js';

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
}finally{
  for(const index of created)assert.equal((await client.indices.delete({index})).body.acknowledged,true);
  await client.close();
}
