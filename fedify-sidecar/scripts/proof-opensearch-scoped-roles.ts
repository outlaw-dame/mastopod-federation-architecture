import assert from 'node:assert/strict';
import { Client } from '@opensearch-project/opensearch';
import { OpenSearchBootstrapService } from '../src/search/service/OpenSearchBootstrapService.js';
import { DefaultOpenSearchClient, DefaultOpenSearchAuthorClient } from '../src/search/writer/OpenSearchClient.js';

if(process.env.CI!=='true'||process.env.PAPEL_ROLE_PROOF!=='confirmed')throw Error('Disposable CI role proof only');
const url='https://127.0.0.1:19206';
const make=(role:string)=> {
  const password=process.env['FIXTURE_'+role.toUpperCase()+'_PASSWORD'];
  assert(password,'Missing disposable role secret');
  return new Client({node:url,auth:{username:'papel-'+role,password},ssl:{rejectUnauthorized:true},maxRetries:0,requestTimeout:30000});
};
const reader=make('reader'),writer=make('writer'),bootstrapClient=make('bootstrap');
const bootstrap=new OpenSearchBootstrapService({
  opensearchUrl:url,opensearchUsername:'papel-bootstrap',opensearchPassword:process.env.FIXTURE_BOOTSTRAP_PASSWORD,
  opensearchSslVerify:true,freshIndexCodec:'zstd',maxRetries:5,baseRetryDelayMs:250,maxRetryDelayMs:2000,bootstrapTimeoutMs:60000
});
const content=new DefaultOpenSearchClient(writer),authors=new DefaultOpenSearchAuthorClient(writer);
const index='public-content-v1',authorIndex='public-author-v1';
const date='2026-12-13T00:00:00.000Z';
const doc=(id:string,owner:string)=>({stableDocId:id,text:'fixture scope verification',textRaw:'fixture scope verification',author:{canonicalId:owner},isDeleted:false,createdAt:date,indexedAt:date});
async function denied(action:()=>Promise<unknown>){
  await assert.rejects(action(),(e:any)=>e.statusCode===403||e.meta?.statusCode===403);
}
try {
  const info=await bootstrapClient.info();
  assert.equal(info.body.version.number,'3.10.1');
  assert.equal(info.body.cluster_name,'papel-role-ci');
  await bootstrap.bootstrap();
  await bootstrap.bootstrap();
  await content.initializeIndex();
  await authors.initializeIndex();
  await content.upsert('retained',doc('retained','retained-author'));
  const bulk=await content.upsertMany([{id:'withdrawn',doc:doc('withdrawn','withdrawn-author')},{id:'other',doc:doc('other','retained-author')}]);
  assert.equal(bulk.length,2);
  await authors.upsert('retained-author',{stableAuthorId:'retained-author',canonicalAccountId:'retained-author',displayName:'Fixture author',updatedAt:date});
  await writer.indices.refresh({index:index+','+authorIndex});
  assert.equal((await content.getMany(['retained','withdrawn','other'])).size,3);
  const q=()=>reader.search({index,allow_partial_search_results:false,body:{query:{match:{text:'fixture'}},size:10,_source:false}});
  assert.equal((await q()).body.hits.hits.length,3);
  assert.equal((await reader.get({index:authorIndex,id:'retained-author'})).body.found,true);
  await content.deleteByAuthor({canonicalId:'withdrawn-author'});
  assert.equal((await q()).body.hits.hits.length,2);
  assert.equal(await content.get('withdrawn'),null);
  // The only mutations here are to this synthetic, locally isolated cluster.
  await denied(()=>reader.index({index,id:'reader-cannot-write',body:doc('reader-cannot-write','fixture')}));
  await denied(()=>reader.indices.create({index:'papel-unrelated-fixture'}));
  await denied(()=>writer.indices.delete({index}));
  await denied(()=>writer.indices.create({index:'papel-unrelated-fixture'}));
  await denied(()=>bootstrapClient.index({index,id:'bootstrap-cannot-write',body:doc('bootstrap-cannot-write','fixture')}));
  await denied(()=>bootstrapClient.indices.delete({index}));
  await denied(()=>reader.search({index:'papel-unrelated-fixture',body:{query:{match_all:{}}}}));
  assert.equal((await q()).body.hits.hits.length,2);
  console.log(JSON.stringify({proof:'papel-opensearch-scoped-roles',verifiedTls:true,bootstrap:true,writerBulkAndLifecycle:true,reader:true,roleSeparation:true}));
}finally{await Promise.all([reader.close(),writer.close(),bootstrapClient.close(),bootstrap.close()]);}
