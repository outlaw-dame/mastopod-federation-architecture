import assert from "node:assert/strict";
import { Kafka, logLevel } from "kafkajs";
import { Client } from "@opensearch-project/opensearch";
import { InboundWorker } from "../src/delivery/inbound-worker.js";
import { createRedPandaProducer } from "../src/streams/redpanda-producer.js";
import { SearchIndexerService } from "../src/search/service/SearchIndexerService.js";
import { SearchDocIdStrategy } from "../src/search/identity/SearchDocIdStrategy.js";
import { DefaultOpenSearchClient } from "../src/search/writer/OpenSearchClient.js";

assert.equal(process.env.CI,"true");
assert.equal(process.env.PAPEL_WITHDRAWAL_PROOF,"confirmed");
const memory="http://127.0.0.1:18794";
const osUrl="http://127.0.0.1:19200";
const brokers=["127.0.0.1:19092"];
const stream1Topic="receipt-proof.stream1";
const stream2Topic="receipt-proof.stream2";
const firehoseTopic="receipt-proof.firehose";
const tombstoneTopic="receipt-proof.tombstones";
const dlqTopic="receipt-proof.dlq";
const groupId="receipt-proof-indexer";
const target="https://receipt-proof.example/notes/withdraw";
const author="https://receipt-proof.example/users/alice";
const foreign="https://receipt-proof.example/notes/foreign";
const unknown="https://receipt-proof.example/notes/unknown";
const privateNeighbor="https://receipt-proof.example/notes/private";
const unaffected="https://receipt-proof.example/notes/unaffected";
const PUBLIC="https://www.w3.org/ns/activitystreams#Public";
const secret="s".repeat(48);
const expectedReceipt={received:true,ingested:0,skipped:0,errors:0,author};
const id=(uri:string)=>SearchDocIdStrategy.forRemoteAp(uri);
const kafka=new Kafka({brokers,clientId:"receipt-proof-admin",logLevel:logLevel.WARN});
const admin=kafka.admin();
const observation=kafka.consumer({groupId:"receipt-proof-observation"});
const producer=createRedPandaProducer({brokers,clientId:"receipt-proof-producer",stream1Topic,stream2Topic,firehoseTopic,tombstoneTopic});
const native=new Client({node:osUrl});
const store=new DefaultOpenSearchClient(native);
const indexer=new SearchIndexerService({
  brokers,clientId:"receipt-proof-indexer-client",groupId,firehoseTopic,tombstoneTopic,dlqTopic,
  searchBackend:"opensearch",redis:null,backpressureRetryDelayMs:1000,maxProcessingAttempts:5,
  maxBatchSize:32,outboxIntentDedupTtlSec:600,standardSitePublicationFetch:false,bridgedCopyTracing:false,
  opensearchUrl:osUrl,opensearchSslVerify:true,
});
const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(label:string,fn:()=>Promise<boolean>,maxMs=30000){
  const start=Date.now();
  while(Date.now()-start<maxMs){if(await fn())return Date.now()-start;await delay(100);}
  throw new Error("Timed out: "+label);
}
async function request(path:string,options?:RequestInit){
  const response=await fetch(memory+path,options);
  assert.equal(response.status,200);
  return response.json() as Promise<any>;
}
async function receipt(object:string,s=secret){
  return fetch(memory+"/ap/webhook/ingress",{method:"POST",headers:{"content-type":"application/json","x-bridge-secret":s,"x-origin-fetch":"gone"},body:JSON.stringify({type:"Delete",object})});
}
async function state(){return request("/proof/state");}
const item=(s:any,uri:string)=>s.data.find((x:any)=>x.uri===uri);
async function high(topic:string){
  const rows=await admin.fetchTopicOffsets(topic);
  return rows.reduce((n,r)=>n+Number(r.high),0);
}
async function committed(topic:string){
  const rows=await admin.fetchOffsets({groupId,topics:[topic]});
  return rows.flatMap(r=>r.partitions).reduce((n,r)=>n+Math.max(0,Number(r.offset)),0);
}
async function publish(uri:string,text:string,activityId:string){
  await producer.publishToStream2({
    activity:{id:activityId,type:"Create",actor:author,to:[PUBLIC],object:{id:uri,type:"Note",attributedTo:author,content:text,to:[PUBLIC],searchableBy:[PUBLIC]}},
    actorUri:author,receivedAt:Date.now(),origin:"remote",
    meta:{originFetch:{objectId:uri,authorUri:author,fetchedAt:Date.now(),via:"conversation-backfill"}},
  });
}
async function searchable(uri:string){
  await native.indices.refresh({index:"public-content-v1"});
  const v=await native.count({index:"public-content-v1",body:{query:{bool:{filter:[{term:{"ap.objectUri":uri}},{term:{isDeleted:false}}]}}}});
  return Number(v.body.count);
}
const queue={getCachedActorDoc(){throw Error("unexpected queue read");},cacheActorDoc(){throw Error("unexpected queue write");}};
const savedPublish=producer.publishTombstone.bind(producer);
let fault=true;
const attempted:any[]=[];
producer.publishTombstone=async event=>{
  attempted.push(event);
  if(fault){fault=false;throw Error("synthetic publication rejection before broker append");}
  await savedPublish(event);
};
const worker=new InboundWorker(queue as any,producer,{
  concurrency:1,activityPodsUrl:"http://127.0.0.1:3000",activityPodsToken:"fixture",
  requestTimeoutMs:5000,userAgent:"receipt-proof",fedifyRuntimeIntegrationEnabled:false,domain:"local.example",
  seenActivityIds:new Set(),apRemoteWebhookUrl:memory+"/ap/webhook/ingress",apRemoteWebhookSecret:secret,
} as any);
const observed:any[]=[];
let started=false,connected=false,adminConnected=false,observerConnected=false;
try{
  await admin.connect();adminConnected=true;
  for(const topic of [stream1Topic,stream2Topic,firehoseTopic,tombstoneTopic,dlqTopic])assert.equal(await high(topic),0);
  await producer.connect();connected=true;
  await indexer.initialize();await indexer.start();started=true;
  await until("real indexer group assigned",async()=>{
    const d=await admin.describeGroups([groupId]);return d.groups.some(g=>g.state==="Stable"&&g.members.length>0);
  });
  await publish(target,"withdrawal fixture only","urn:receipt-proof:initial");
  await publish(unaffected,"unaffected fixture only","urn:receipt-proof:unaffected");
  const initialIndexedMs=await until("both actual documents searchable",async()=>await searchable(target)===1&&await searchable(unaffected)===1);
  const before=await state();
  assert.equal(before.allJobs,0);assert.equal(item(before,target).isPublic,true);
  assert.equal((await receipt(target,"wrong")).status,401);
  assert.deepEqual(await state(),before);
  // Real Memory HTTP ack succeeds, but the first append is deliberately rejected.
  await assert.rejects(worker.passGone(target),/Withdrawal tombstone publication failed/);
  assert.equal(attempted.length,1);assert.equal(attempted[0].actorUri,author);assert.equal(attempted[0].objectId,target);
  assert.equal(await high(tombstoneTopic),0);
  assert.equal(await searchable(target),1);
  const queued=await state();
  assert.equal(queued.allJobs,1);assert.equal(item(queued,target).jobCount,1);
  const preCommit=await receipt(target);assert.equal(preCommit.status,200);assert.deepEqual(await preCommit.json(),expectedReceipt);
  assert.equal((await state()).allJobs,1);
  const resolution=await request("/proof/resolve",{method:"POST"});
  assert.equal(resolution.originReads,1);
  const deleted=await state();
  assert.equal(deleted.allJobs,0);assert.equal(deleted.originReads,1);
  assert(item(deleted,target).deletedAt);assert.equal(item(deleted,target).content,"");assert.equal(item(deleted,target).isPublic,false);
  assert.equal(await searchable(target),1,"search is intentionally stale after lost publication");
  // Verification actually committed in Memory before retry; both author receipts
  // and the actual RedPanda records are bound to the original actor.
  for(let n=0;n<2;n++){
    const replay=await receipt(target);assert.equal(replay.status,200);assert.deepEqual(await replay.json(),expectedReceipt);
    await worker.passGone(target);assert.deepEqual(await state(),deleted);
  }
  assert.equal(await high(tombstoneTopic),2);
  const removalMs=await until("consumed both real replay events; target excluded from public search",async()=>{
    const doc=await store.get(id(target));
    return await committed(tombstoneTopic)===2&&doc?.isDeleted===true&&doc.text===""&&await searchable(target)===0;
  });
  assert.equal(attempted.length,3);
  assert.equal(new Set(attempted.map(x=>x.activityId)).size,1);
  for(const uri of [foreign,unknown]){
    const response=await receipt(uri);assert.equal(response.status,200);assert.deepEqual(await response.json(),{received:true,ingested:0,skipped:0,errors:0});
    await worker.passGone(uri);
  }
  assert.equal(attempted.length,3);
  assert.equal(await high(tombstoneTopic),2);
  assert.deepEqual(await state(),deleted);
  assert.deepEqual(item(deleted,privateNeighbor),item(before,privateNeighbor));
  assert.deepEqual(item(deleted,unaffected),item(before,unaffected));
  assert.equal(await searchable(unaffected),1);assert.equal(await searchable(privateNeighbor),0);
  // A late real broker Create cannot re-expose the deleted document.
  await publish(target,"stale replay must not return","urn:receipt-proof:late-create");
  await until("late create consumed",async()=>await committed(firehoseTopic)===3);
  assert.equal(await searchable(target),0);assert.equal((await store.get(id(target)))?.text,"");
  assert.equal(await high(dlqTopic),0);
  await observation.connect();observerConnected=true;
  await observation.subscribe({topic:tombstoneTopic,fromBeginning:true});
  await observation.run({eachMessage:async({message})=>{if(message.value)observed.push(JSON.parse(message.value.toString()));}});
  await until("observed real broker tombstone records",async()=>observed.length===2);
  assert.deepEqual(observed.map(e=>[e.activityId,e.objectId,e.actorUri]),Array(2).fill([attempted[0].activityId,target,author]));
  console.log(JSON.stringify({proof:"actual-memory-sidecar-receipt",initialIndexedMs,removalMs,originReads:deleted.originReads,
    jobsBeforeCommit:queued.allJobs,jobsAfterCommit:deleted.allJobs,brokerRecords:observed.length,logicalId:attempted[0].activityId,
    publicTargetAfterReplay:await searchable(target),publicUnaffected:await searchable(unaffected),lateCreateExcluded:true,
    privateUnchanged:true,foreignUnknownRefused:true,dlqRecords:await high(dlqTopic),duplicateStateUnchanged:true},null,2));
}finally{
  if(observerConnected)await observation.disconnect();
  if(started)await indexer.stop();
  if(connected)await producer.disconnect();
  if(adminConnected)await admin.disconnect();
  await native.close();
}
