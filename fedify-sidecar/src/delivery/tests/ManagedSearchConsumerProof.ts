/** Disposable downstream search qualification; no runtime route or producer changes. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Kafka, logLevel, CompressionTypes } from "kafkajs";
import { createClient } from "redis";
import { Client } from "@opensearch-project/opensearch";
import { createSearchIndexerService } from "../../search/service/SearchIndexerService.js";
import { RedisStreamsQueue, createOutboxIntent, type OutboxIntent } from "../../queue/sidecar-redis-queue.js";
import { RedPandaProducer } from "../../streams/redpanda-producer.js";
import { OutboxIntentWorker } from "../outbox-intent-worker.js";
import { DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY } from "../../protocol-bridge/projectors/activitypub/ActivityPubDeliveryPolicy.js";
import { resolvePublicSearchConsent, isPublicSearchIndexable } from "../../utils/searchConsent.js";

assert.equal(process.env["MANAGED_EVENT_MARKER_DISPOSABLE"],"confirmed");
assert.equal(process.env["NODE_ENV"],"development");
const redisUrl=process.env["MANAGED_EVENT_REDIS_URL"]!;
const broker=process.env["MANAGED_EVENT_BROKER"]!;
const location=process.env["OPENSEARCH_URL"]!;
assert.equal(new URL(redisUrl).hostname,"127.0.0.1");
assert.equal(broker,"127.0.0.1:30502");
assert.equal(location,"http://127.0.0.1:19200");
const positive=process.env["MANAGED_EVENT_CONSENT_POSITIVE"]==="confirmed";
const evidence=JSON.parse(await readFile(process.env["MANAGED_EVENT_EVIDENCE"]!,"utf8")) as {intent:OutboxIntent,topics:string[]};
const {intent}=evidence;
const object=JSON.parse(intent.activity).object;
const readyFile=process.env["MANAGED_CONSUMER_READY"]!;
const group=process.env["MANAGED_CONSUMER_GROUP"]!;
const topic=group+".firehose",tomb=group+".tombstone",dlq=group+".dlq";
const marker="search:completed-outbox-intent:v1:"+intent.intentId;
assert.ok(group.startsWith("fixture.managed-search."));
const redis=createClient({url:redisUrl});
await redis.connect();
const os=new Client({node:location});
const kafka=new Kafka({brokers:[broker],clientId:group,logLevel:logLevel.WARN});
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function until<T>(f:()=>Promise<T>,accept:(x:T)=>boolean,ms=60000){
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){const x=await f();if(accept(x))return x;await delay(100);}
  throw Error("bounded managed search fixture deadline exceeded");
}
async function docs(){
  await os.indices.refresh({index:"public-content-v1"});
  const r=await os.search({index:"public-content-v1",body:{size:10,query:{match_all:{}}}});
  return r.body.hits.hits as Array<{_id:string,_source:any}>;
}
async function assertDoc(){
  const hit=await docs();
  assert.equal(hit.length,positive?1:0);
  if(positive){
    assert.equal(hit[0]!._id,object.id);
    assert.equal(hit[0]!._source.ap.objectUri,object.id);
    assert.equal(hit[0]!._source.author.apUri,intent.actorUri);
    assert.equal(hit[0]!._source.text,object.content);
    assert.ok(!JSON.stringify(hit[0]!._source).includes("managedSourceBinding"));
  }
  // Local canonical identity is the bare URI, distinct from the remote
  // fallback ap:<URI>. Both local alias keys must resolve to the same document.
  const apKey="search:doc:ap:"+object.id,canonicalKey="search:doc:canonical:"+object.id;
  assert.equal(await redis.get(apKey),positive?object.id:null);
  assert.equal(await redis.get(canonicalKey),positive?object.id:null);
  // This runner's isolated Valkey only receives the two controlled cases.
  const actualKeys=new Set<string>();let cursor="0";
  do {
    const page=await redis.sendCommand(["SCAN",cursor,"MATCH","search:doc:*","COUNT","100"]) as [string,string[]];
    cursor=String(page[0]);for(const key of page[1])actualKeys.add(key);
    assert.ok(actualKeys.size<=2,"unexpected search aliases");
  }while(cursor!=="0");
  assert.deepEqual([...actualKeys].sort(),positive?[apKey,canonicalKey].sort():[]);
}
if(process.argv[2]==="consume"){
  const service=createSearchIndexerService({brokers:[broker],groupId:group,clientId:group,firehoseTopic:topic,tombstoneTopic:tomb,dlqTopic:dlq,
    atCommitTopic:null,atIngressTopic:null,searchBackend:"opensearch",opensearchUrl:location,redis:{
      get:k=>redis.get(k),set:(k,v,...args)=>redis.sendCommand(["SET",k,v,...args.map(String)]),del:k=>redis.del(k)
    },bridgedCopyTracing:false,standardSitePublicationFetch:false,maxBatchSize:100});
  const seam=service as any;
  const originalGroup=seam.processContentGroup.bind(service);
  let batchSeen=false;
  seam.processContentGroup=async(messages:any[],payload:any)=>{
    if(messages.length===2)batchSeen=true;
    return originalGroup(messages,payload);
  };
  if(process.env["MANAGED_CONSUMER_CRASH"]==="confirmed"){
    const originalMark=seam.markCompleted.bind(service);
    seam.markCompleted=async(t:string,id:string)=>{
      if(t===topic&&id===intent.intentId){
        assert.ok(batchSeen,"duplicate records must appear in one real content group");
        await assertDoc();
        assert.equal(await redis.get(marker),null);
        await writeFile(readyFile+".crash","post-effect-before-marker",{mode:0o600});
        process.kill(process.pid,"SIGKILL");
        throw Error("SIGKILL did not terminate");
      }
      return originalMark(t,id);
    };
  }
  const joined=new Promise<void>(resolve=>seam.consumer.on(seam.consumer.events.GROUP_JOIN,(event:any)=>{
    if(event.payload.memberAssignment[topic]?.includes(0))resolve();
  }));
  await service.initialize();
  await service.start();
  await joined;
  await writeFile(readyFile,"group joined",{mode:0o600});
  await new Promise<void>((resolve)=>process.once("message",()=>resolve()));
  await service.stop(); await redis.quit(); await os.close(); process.exit(0);
}
const admin=kafka.admin(),producer=kafka.producer(),reader=kafka.consumer({groupId:group+".wire"});
async function committed(){
  const r=await admin.fetchOffsets({groupId:group,topics:[topic]});
  return r[0]?.partitions[0]?.offset;
}
async function launch(crash:boolean){
  const { unlink }=await import("node:fs/promises");
  await unlink(readyFile).catch(()=>{});
  const child=fork(fileURLToPath(import.meta.url),["consume"],{execArgv:["--import","tsx"],env:{...process.env,MANAGED_CONSUMER_CRASH:crash?"confirmed":"no"},stdio:["ignore","inherit","inherit","ipc"]});
  const exit=new Promise<{code:number|null,signal:NodeJS.Signals|null}>(resolve=>child.once("exit",(code,signal)=>resolve({code,signal})));
  try{await until(async()=>{const ready=await readFile(readyFile,"utf8").catch(()=>null);if(child.exitCode!==null||child.signalCode!==null){if(crash&&await readFile(readyFile+".crash","utf8").catch(()=>null)==="post-effect-before-marker")return "group joined";throw Error("consumer exited before join");}return ready},v=>v==="group joined");}
  catch(e){child.kill("SIGKILL");await exit;throw e;}
  return {child,exit};
}
/**
 * Scope: actual producer mapper + OS4 downstream ownership, not native
 * signature/admission qualification. The control actor identities are synthetic.
 * A successful Delete replay must be independent of the completion cache.
 * The final separately logged hard-withdrawal cache-loss diagnostic is a
 * readiness gate, not an expected-pass loophole.
 */
async function qualifyWithdrawal(records:{key:Buffer|null,value:Buffer,headers:any}[]){
  const owner=intent.actorUri,other="https://local.example/collection-owner",PUBLIC="https://www.w3.org/ns/activitystreams#Public";
  const otherPost={...object,id:owner+"/standalone/"+randomUUID(),content:"Independent standalone post"};
  const collection=other+"/conversation/"+randomUUID(),history=collection+"/history";
  const stream1=group+".stream1",stream2=group+".stream2";
  await admin.createTopics({topics:[stream1,stream2].map(topic=>({topic,numPartitions:1,replicationFactor:1})),waitForLeaders:true});
  const mappedProducer=new RedPandaProducer({brokers:[broker],clientId:group+".mapper",connectionTimeout:5000,requestTimeout:5000,
    stream1Topic:stream1,stream2Topic:stream2,firehoseTopic:topic,tombstoneTopic:tomb,
    compressionType:CompressionTypes.None,batchSize:1,lingerMs:0});
  // This queue remains disconnected; only the exact existing mapper is called.
  const queue=new RedisStreamsQueue({redisUrl});
  const worker=new OutboxIntentWorker(queue,mappedProducer,{concurrency:1,outboundJobMaxAttempts:2,
    activityPubOutboundDeliveryPolicy:DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY});
  const mapper=worker as unknown as {publishEventLog:(intent:OutboxIntent,activity:Record<string,unknown>)=>Promise<void>};
  const markerFor=(i:OutboxIntent,t:string)=>"search:completed-outbox-intent:"+(t===tomb?"tombstone:":"")+"v1:"+i.intentId;
  function make(actor:string,type:string,target:unknown,extra:Record<string,unknown>={},meta:OutboxIntent["meta"]={visibility:"public",isPublicActivity:true,isPublicIndexable:false}){
    const id=actor+"/activities/"+randomUUID();
    return createOutboxIntent({intentId:randomUUID(),activityId:id,actorUri:actor,
      activity:JSON.stringify({id,type,actor,object:target,to:PUBLIC,published:new Date().toISOString(),...extra}),targets:[],meta});
  }
  const high=async(t:string)=>(await admin.fetchTopicOffsets(t))[0]!.high;
  async function waitOffset(t:string,offset:string){
    await until(async()=>{
      const result=await admin.fetchOffsets({groupId:group,topics:[t]});
      return result[0]?.partitions[0]?.offset;
    },v=>v===offset);
  }
  async function publish(i:OutboxIntent,deltaFire:number,deltaTomb:number){
    const beforeFire=BigInt(await high(topic)),beforeTomb=BigInt(await high(tomb));
    await mapper.publishEventLog(i,JSON.parse(i.activity));
    const nextFire=await high(topic),nextTomb=await high(tomb);
    assert.equal(BigInt(nextFire)-beforeFire,BigInt(deltaFire));
    assert.equal(BigInt(nextTomb)-beforeTomb,BigInt(deltaTomb));
    if(deltaFire){await waitOffset(topic,nextFire);assert.equal(await redis.get(markerFor(i,topic)),"1");}
    if(deltaTomb){await waitOffset(tomb,nextTomb);assert.equal(await redis.get(markerFor(i,tomb)),"1");}
  }
  async function byUri(uri:string){return (await docs()).find(h=>h._id===uri)?._source??null;}
  function publishable(post:unknown):OutboxIntent["meta"]{
    const consent=resolvePublicSearchConsent(post);
    assert.ok(consent.isPublic&&consent.explicitlySet&&isPublicSearchIndexable(post,{consent}));
    return {visibility:"public",isPublicActivity:true,isPublicIndexable:true,searchConsent:consent};
  }
  try{
    await mappedProducer.connect();
    const standalone=make(owner,"Create",otherPost,{},publishable(otherPost));
    await publish(standalone,1,0);
    const beforeA=await byUri(object.id),beforeB=await byUri(otherPost.id);
    assert.ok(beforeA&&!beforeA.isDeleted&&beforeB&&!beforeB.isDeleted);
    assert.equal(beforeB.author.apUri,owner);assert.equal(beforeB.text,otherPost.content);

    const remove=make(other,"Remove",object.id,{target:{id:history,type:"OrderedCollection",attributedTo:other},context:collection});
    await publish(remove,1,0);
    const wrongDelete=make(other,"Delete",object.id);
    await publish(wrongDelete,1,1);
    assert.deepEqual(await byUri(object.id),beforeA);
    assert.deepEqual(await byUri(otherPost.id),beforeB);
    console.log(JSON.stringify({managedRemove:true,wrongAuthorDeleteDenied:true,authorDocsUnchanged:true,
      observedEngagement:beforeA.engagement??null,unrelatedEngagement:beforeB.engagement??null}));

    const authoredDelete=make(owner,"Delete",object.id);
    await publish(authoredDelete,1,1);
    const deleted=await byUri(object.id);
    assert.ok(deleted?.isDeleted);assert.equal(deleted.text,"");assert.equal(deleted.author.apUri,owner);
    assert.deepEqual(await byUri(otherPost.id),beforeB);
    assert.equal(await redis.del(marker),1);
    // Explicit marker-loss simulation in the actual disposable store, not a
    // new TTL or a claim that such a loss happened in production.
    await producer.send({topic,messages:records.map(x=>({...x,partition:0}))});
    await waitOffset(topic,await high(topic));
    assert.equal(await redis.get(marker),"1");
    assert.deepEqual(await byUri(object.id),deleted);
    assert.deepEqual(await byUri(otherPost.id),beforeB);
    console.log(JSON.stringify({authorDelete:true,storedTombstone:true,createMarkerRemoved:true,staleCreateRejected:true,unrelatedDocUnchanged:true}));

    // An unauthorized co-hosted actor cannot withdraw another author's post,
    // even if both the object URI and policy are otherwise valid.
    const withdrawnPost={...otherPost,searchableBy:owner};
    const withdrawnConsent=resolvePublicSearchConsent(withdrawnPost);
    assert.equal(withdrawnConsent.isPublic,false);assert.equal(withdrawnConsent.explicitlySet,true);
    const optout={visibility:"public" as const,isPublicActivity:true,isPublicIndexable:false,searchConsent:withdrawnConsent};
    await publish(make(other,"Update",withdrawnPost,{},optout),1,0);
    assert.deepEqual(await byUri(otherPost.id),beforeB);
    await publish(make(owner,"Update",withdrawnPost,{},optout),1,0);
    assert.equal(await byUri(otherPost.id),null);
    await publish(standalone,1,0);
    assert.equal(await byUri(otherPost.id),null);
    console.log(JSON.stringify({wrongAuthorWithdrawalDenied:true,authorConsentWithdrawal:true,sameIntentReplayWithMarkerRetainedDenied:true}));

    // Separate diagnostic: an authoritative sticky consent fence is not a
    // Redis dedupe cache. Missing marker must not turn stale consent into
    // current consent. If it does, this readiness gate must fail.
    assert.equal(await redis.del(markerFor(standalone,topic)),1);
    await publish(standalone,1,0);
    const resurrected=await byUri(otherPost.id);
    assert.deepEqual(await byUri(object.id),deleted);
    assert.equal(await high(dlq),"0");
    console.log(JSON.stringify({diagnostic:"hard-consent-withdrawal-after-marker-loss",resurrected:resurrected!==null,
      stableDocId:resurrected?.stableDocId??null,otherOriginDeleteStillTombstoned:true,
      activationQualified:resurrected===null}));
    assert.equal(resurrected,null,"sticky AP consent withdrawal must survive completion-marker loss");
  }finally{await mappedProducer.disconnect();}
}

let live:Awaited<ReturnType<typeof launch>>|undefined;
try{
  assert.equal(await redis.get(marker),null);
  await admin.connect();
  await admin.createTopics({topics:[topic,tomb,dlq].map(topic=>({topic,numPartitions:1,replicationFactor:1})),waitForLeaders:true});
  const original=evidence.topics[2]!;
  const offsets=await admin.fetchTopicOffsets(original);
  assert.equal(offsets.reduce((n,x)=>n+BigInt(x.high)-BigInt(x.low),0n),2n);
  const records:{key:Buffer|null,value:Buffer,headers:any}[]=[];
  await reader.connect(); await reader.subscribe({topic:original,fromBeginning:true});
  await reader.run({eachMessage:async({message})=>{
    assert.ok(message.value);const value=JSON.parse(message.value.toString());
    assert.equal(message.headers?.["outbox-intent-id"]?.toString(),intent.intentId);
    assert.equal(value.outboxIntentId,intent.intentId);
    assert.deepEqual(value.activity,JSON.parse(intent.activity));
    assert.equal(value.meta.isPublicIndexable,positive);
    assert.ok(!Object.hasOwn(value.meta,"managedSourceBinding"));
    records.push({key:message.key,value:message.value,headers:message.headers});
  }});
  await until(async()=>records.length,x=>x===2);await reader.disconnect();
  assert.deepEqual(records[0]!.value,records[1]!.value);
  // Establish actual group on empty topic, stop it, and explicitly set its
  // offset to earliest before publishing both records in one broker request.
  live=await launch(false);live.child.send("stop");assert.equal((await live.exit).code,0);live=undefined;
  await admin.setOffsets({groupId:group,topic,partitions:[{partition:0,offset:"0"}]});
  await producer.connect();await producer.send({topic,messages:records.map(x=>({...x,partition:0}))});
  const high=(await admin.fetchTopicOffsets(topic))[0]!.high;
  assert.equal(high,"2");
  live=await launch(positive);
  if(positive){
    await until(async()=>live!.child.exitCode!==null||live!.child.signalCode!==null,Boolean);const crash=await live.exit;live=undefined;
    assert.equal(crash.signal,"SIGKILL");
    assert.equal(await readFile(readyFile+".crash","utf8"),"post-effect-before-marker");
    assert.equal(await committed(),"0");assert.equal(await redis.get(marker),null);await assertDoc();
    live=await launch(false);
  }
  await until(committed,x=>x===high);
  assert.equal(await redis.get(marker),"1");assert.ok(await redis.ttl(marker)>0);
  await assertDoc();
  if(positive&&process.env["MANAGED_CONSUMER_WITHDRAWAL_PROOF"]==="confirmed"){
    assert.equal((await admin.fetchTopicOffsets(dlq))[0]!.high,"0");
    console.log(JSON.stringify({baselineManagedConsumer:true,realPhysical:2,committed:high,docs:1,postEffectCrash:true,completionMarker:true,unexpectedAliases:0}));
    await qualifyWithdrawal(records);
  }
  live.child.send("stop");assert.equal((await live.exit).code,0);live=undefined;
  assert.equal((await admin.fetchTopicOffsets(dlq))[0]!.high,"0");
  console.log(JSON.stringify({positive,realPhysical:2,committed:high,docs:positive?1:0,postEffectCrash:positive,completionMarker:true,canonicalAliasCount:positive?2:0,unexpectedAliases:0}));
}finally{
  if(live){live.child.kill("SIGKILL");await live.exit;}
  await reader.disconnect().catch(()=>{});await producer.disconnect().catch(()=>{});
  await admin.disconnect().catch(()=>{});await redis.quit();await os.close();
}
