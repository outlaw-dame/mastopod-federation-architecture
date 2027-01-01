/** Disposable downstream search qualification; no runtime route or producer changes. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Kafka, logLevel } from "kafkajs";
import { createClient } from "redis";
import { Client } from "@opensearch-project/opensearch";
import { createSearchIndexerService } from "../../search/service/SearchIndexerService.js";
import type { OutboxIntent } from "../../queue/sidecar-redis-queue.js";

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
  live.child.send("stop");assert.equal((await live.exit).code,0);live=undefined;
  assert.equal((await admin.fetchTopicOffsets(dlq))[0]!.high,"0");
  console.log(JSON.stringify({positive,realPhysical:2,committed:high,docs:positive?1:0,postEffectCrash:positive,completionMarker:true,canonicalAliasCount:positive?2:0,unexpectedAliases:0}));
}finally{
  if(live){live.child.kill("SIGKILL");await live.exit;}
  await reader.disconnect().catch(()=>{});await producer.disconnect().catch(()=>{});
  await admin.disconnect().catch(()=>{});await redis.quit();await os.close();
}
