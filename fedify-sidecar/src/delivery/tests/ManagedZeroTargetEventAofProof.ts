/** Hosted actual broker proof; negative-only mode runs disposable Valkey
 * without pretending a producer call or broker ACK occurred.
 */
import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import {readFile,writeFile} from "node:fs/promises";
import {createClient} from "redis";
import {Kafka,CompressionTypes,logLevel} from "kafkajs";
import {RedisStreamsQueue,createOutboxIntent,type OutboxIntent} from "../../queue/sidecar-redis-queue.js";
import type {DisposableManagedAdmissionReceipt,DisposableManagedSourceBinding} from "../../queue/managed-outbox-admission-proof.js";
import {activityPubDeliveryPlanFingerprint} from "../ActivityPubDeliveryPlanContract.js";
import {OutboxIntentWorker} from "../outbox-intent-worker.js";
import {RedPandaProducer,type ActivityEvent} from "../../streams/redpanda-producer.js";
import {DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY} from "../../protocol-bridge/projectors/activitypub/ActivityPubDeliveryPolicy.js";
import {proveManagedEventSourceHttps} from "./ManagedZeroTargetEventSourceHttps.js";
import {DisposableManagedZeroTargetEventMarker} from "./ManagedZeroTargetEventMarkerFixture.js";
import {OutboxIntentDeduper,extractOutboxIntentId} from "../../utils/OutboxIntentDeduper.js";
import {resolvePublicSearchConsent,isPublicSearchIndexable} from "../../utils/searchConsent.js";

assert.equal(process.env["NODE_ENV"],"development");
assert.equal(process.env["MANAGED_OUTBOX_ADMISSION_DISPOSABLE"],"confirmed");
assert.equal(process.env["MANAGED_EVENT_MARKER_DISPOSABLE"],"confirmed");
const mode=process.argv[2]??"negative",negative=mode==="negative",prepare=mode==="prepare",verify=mode==="verify";
const redisUrl=process.env["MANAGED_EVENT_REDIS_URL"],file=process.env["MANAGED_EVENT_EVIDENCE"],broker=process.env["MANAGED_EVENT_BROKER"];
assert.ok(redisUrl&&new URL(redisUrl).hostname==="127.0.0.1");
if(!negative){assert.ok(file);assert.equal(broker,"127.0.0.1:30502");}
type Evidence={intent:OutboxIntent;source:DisposableManagedSourceBinding;receipt:DisposableManagedAdmissionReceipt;topics:string[];expires:number};
const saved=!negative&&!prepare?JSON.parse(await readFile(file!,"utf8")) as Evidence:null;
const id=randomUUID(),owner="https://local.example/alice",PUBLIC="https://www.w3.org/ns/activitystreams#Public";
const sha=(s:string)=>createHash("sha256").update(s).digest("hex");
function fixture(){
  const published=new Date(Date.now()-1000).toISOString(),activityId=owner+"/activities/"+id;
  const positive=process.env["MANAGED_EVENT_CONSENT_POSITIVE"]==="confirmed";
  assert.ok(!positive||!negative);
  const activity={id:activityId,type:"Create",actor:owner,to:PUBLIC,published,
    object:{id:owner+"/posts/"+id,type:"Note",attributedTo:owner,to:PUBLIC,content:"Controlled authored observation",...(positive?{searchableBy:PUBLIC}:{})}};
  const intentId="apdm-v1-"+activityPubDeliveryPlanFingerprint({schema:"ap.delivery-plan.v1",activityId,actorUri:owner,localRecipientUris:[],remoteRecipientUris:[]});
  const raw=JSON.stringify(activity),source:DisposableManagedSourceBinding={sourceId:"urn:apods:managed-conversation:v2:event-source:"+sha(activityId),
    epoch:"1".repeat(64),rootRawSha:"2".repeat(64),rawSha:sha(raw),providerPlanDigest:sha("plan:"+id),sourcePublished:published};
  const searchConsent=positive?resolvePublicSearchConsent(activity.object):undefined;
  if(positive)assert.ok(searchConsent?.isPublic&&searchConsent.explicitlySet&&isPublicSearchIndexable(activity.object,{consent:searchConsent}));
  const meta={visibility:"public" as const,isPublicActivity:true,isPublicIndexable:positive,managedSourceBinding:source,...(searchConsent?{searchConsent}:{})};
  const intent={...createOutboxIntent({intentId,activityId,actorUri:owner,activity:raw,targets:[],meta}),createdAt:Date.parse(published)};
  return {intent,source};
}
const {intent,source}=saved??fixture();
const topics=saved?.topics??["stream1","stream2","firehose","tombstone"].map(name=>"fixture.managed-observed."+id+"."+name);
const stream="ap:queue:outbox-intent:v1",group="managed-observed-fixture",consumerId=mode,state="ap:outbox-intent:state:"+intent.intentId;
const client=createClient({url:redisUrl});
const queue=new RedisStreamsQueue({redisUrl,consumerGroup:group,consumerId,blockTimeoutMs:100,claimIdleTimeMs:50,
  maxStreamLength:10,readBatchCount:1,claimBatchCount:1,payloadCompression:{writeEnabled:true,minBytes:1,brotliQuality:4}});
const marker=new DisposableManagedZeroTargetEventMarker(client as any,stream,group,consumerId);
const kafka=negative?null:new Kafka({clientId:"managed-observation-proof",brokers:[broker!],logLevel:logLevel.WARN});
const producer=negative?null:new RedPandaProducer({brokers:[broker!],clientId:"managed-observation-producer",
  connectionTimeout:5000,requestTimeout:5000,
  stream1Topic:topics[0]!,stream2Topic:topics[1]!,firehoseTopic:topics[2]!,tombstoneTopic:topics[3]!,
  compressionType:CompressionTypes.None,batchSize:1,lingerMs:0});
const worker=producer?new OutboxIntentWorker(queue,producer,{concurrency:1,outboundJobMaxAttempts:2,
  activityPubOutboundDeliveryPolicy:DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY}):null;
// Controlled fixture calls the exact incumbent event mapper, not a copied
// encoder or an active managed worker. Only its public event projection loses
// internal source binding; actual admitted intent stays immutable.
async function publishActual(i:OutboxIntent){
  assert.ok(worker&&producer);
  const {managedSourceBinding:_private,...publicMeta}=i.meta as Record<string,unknown>;void _private;
  const projected={...i,meta:publicMeta as OutboxIntent["meta"]};
  assert.equal(i.activity,intent.activity);assert.equal(i.intentId,intent.intentId);
  await (worker as unknown as {publishEventLog:(intent:OutboxIntent,activity:Record<string,unknown>)=>Promise<void>})
    .publishEventLog(projected,JSON.parse(i.activity));
}
async function take(){
  const iter=queue.consumeOutboxIntents()[Symbol.asyncIterator]();let timer:ReturnType<typeof setTimeout>|undefined,timedOut=false;
  try{
    const result=await Promise.race([iter.next(),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{timedOut=true;reject(Error("Managed event fixture queue timeout"));},5000);
    })]);assert.equal(result.done,false);return result.value;
  }finally{if(timer)clearTimeout(timer);if(timedOut)await queue.disconnect();await iter.return?.();}
}
async function offsets(count:number){
  assert.ok(kafka);const admin=kafka.admin();await admin.connect();
  try{for(const [index,topic] of topics.entries()){
    const values=await admin.fetchTopicOffsets(topic);
    assert.equal(values.reduce((n,x)=>n+BigInt(x.high)-BigInt(x.low),0n),index===0||index===2?BigInt(count):0n);
  }}finally{await admin.disconnect();}
}
async function verifyPhysicalAndLogical(){
  assert.ok(kafka);await offsets(2);
  const consumer=kafka.consumer({groupId:"fixture-independent-"+randomUUID()}),records:Array<{topic:string;event:ActivityEvent;header:string|Buffer;wire:Buffer}>=[];
  try{await consumer.connect();await consumer.subscribe({topics:[topics[0]!,topics[2]!],fromBeginning:true});
    await consumer.run({eachMessage:async({topic,message})=>{const header=message.headers?.["outbox-intent-id"];
      assert.ok(typeof header==="string"||header instanceof Buffer);
      assert.ok(message.value);
      records.push({topic,event:JSON.parse(message.value.toString("utf8")),header,wire:message.value});}});
    const deadline=Date.now()+15000;while(records.length<4&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
  }finally{await consumer.disconnect();}
  assert.equal(records.length,4);
  for(const topic of [topics[0],topics[2]]){
    const matching=records.filter(r=>r.topic===topic);
    assert.equal(matching.length,2);
    if(verify&&topic===topics[2]){
      assert.ok(saved);
      const record=matching[0]!;
      await proveManagedEventSourceHttps(record.wire,record.header,intent,source,saved.receipt);
    }
    // Independent consumer sees actual replay physically, but just one
    // canonical intent/body. This is NOT proof of every downstream app's dedupe.
    assert.deepEqual([...new Set(matching.map(r=>r.event.outboxIntentId))],[intent.intentId]);
    const deduper=new OutboxIntentDeduper({prefix:"fixture:managed-event:"+intent.intentId+":"+topic,ttlSeconds:3600,
      store:{get:key=>client.get(key),set:(key,value,...args)=>client.sendCommand(["SET",key,value,...args.map(String)])}});
    let logicalCompletions=0;
    for(const {event,header} of matching){
      assert.equal(typeof header==="string"?header:header?.toString("utf8"),intent.intentId);
      assert.equal(extractOutboxIntentId(event,{"outbox-intent-id":header}),event.outboxIntentId);
      assert.deepEqual(event.activity,JSON.parse(intent.activity));assert.equal(event.actorUri,intent.actorUri);
      assert.equal(event.streamTimestamp,intent.createdAt);assert.equal(event.origin,"local");
      assert.ok(event.meta&&!Object.hasOwn(event.meta,"managedSourceBinding"));
      assert.equal(event.meta.visibility,"public");assert.equal(event.meta.isPublicActivity,true);
      // Existing completion deduper operates only after this controlled
      // consumer's exact record verification. It is not the app projector.
      if(!await deduper.has(intent.intentId)){
        assert.equal(await deduper.claim(intent.intentId),true);logicalCompletions++;
      }
    }
    assert.equal(logicalCompletions,verify?1:0);
  }
  console.log("ok actual independent broker sees two physical replay records per Stream1/firehose, matching header/body identity, one logical completion via existing real Redis deduper, private marker absent, no Stream2/tombstone");
}
try{
  if(prepare&&kafka){
    const admin=kafka.admin();await admin.connect();
    try{assert.equal(await admin.createTopics({topics:topics.map(topic=>({topic,numPartitions:1,replicationFactor:1})),waitForLeaders:true}),true);}
    finally{await admin.disconnect();}
  }
  if(producer)await producer.connect();
  await client.connect();await queue.connect();
  const receipt=await queue.qualifyDisposableManagedOutboxAdmission(intent,source);
  assert.ok(receipt);
  const expires=await client.expireTime(state);
  if(negative||prepare){
    const ready=await take();
    assert.equal(await marker.fence(ready.messageId,ready.intent,source),"ready");
    assert.equal(await marker.completeObservedZero(ready.messageId,ready.intent,source),false);
    assert.equal(await new DisposableManagedZeroTargetEventMarker(client as any,stream,group,"wrong-consumer").fence(ready.messageId,ready.intent,source),null);
    assert.equal(await queue.getPendingCount("outbox_intent"),1);
    assert.equal(await client.hGet(state,"eventLogPublishedAt"),null);
    assert.equal(await client.hGet(state,"managedEventDigest"),null);
    if(negative){
      await client.sendCommand(["XCLAIM",stream,group,"replacement-consumer","0",ready.messageId]);
      assert.equal(await marker.fence(ready.messageId,ready.intent,source),null);
      await client.sendCommand(["XCLAIM",stream,group,consumerId,"0",ready.messageId]);
      assert.equal(await marker.fence(ready.messageId,ready.intent,source),"ready");
      // Explicit corruption negative: an incumbent generic state marker is
      // not actual broker ACK and must never satisfy managed completion.
      await queue.markOutboxIntentEventLogPublished(intent.intentId);
      assert.equal(await marker.fence(ready.messageId,ready.intent,source),null);
      assert.equal(await marker.completeObservedZero(ready.messageId,ready.intent,source),false);
      assert.equal(await client.hGet(state,"managedEventDigest"),null);
      assert.equal(await client.hGet(state,"completedAt"),null);
      assert.equal(await queue.getPendingCount("outbox_intent"),1);
      console.log("ok actual Valkey negative-only event marker fence denies premature/generic completion and reclaimed stale consumer; no producer or event claim");
    }else{
      await publishActual(ready.intent);await offsets(1);
      // Deliberately lose state ACK AFTER actual broker ACK. Pending source
      // remains for replacement; don't fabricate a marker or claim completion.
      assert.equal(await client.hGet(state,"eventLogPublishedAt"),null);
      await writeFile(file!,JSON.stringify({intent,source,receipt,topics,expires}),{mode:0o600});
      console.log("ok actual broker first publication without state acknowledgement; source remains pending for deliberate replay");
    }
  }else if(verify){
    assert.ok(saved);assert.deepEqual(receipt,saved.receipt);assert.equal(expires,saved.expires);
    const ready=await take();assert.equal(await marker.fence(ready.messageId,ready.intent,source),"ready");
    await publishActual(ready.intent);
    assert.equal(await marker.markAfterActualBrokerAck(ready.messageId,ready.intent,source),true);
    assert.equal(await marker.fence(ready.messageId,ready.intent,source),"published");
    const eventAt=await client.hGet(state,"eventLogPublishedAt");assert.ok(eventAt);
    assert.equal(await marker.markAfterActualBrokerAck(ready.messageId,ready.intent,source),true);
    assert.equal(await client.hGet(state,"eventLogPublishedAt"),eventAt);
    assert.equal(await marker.completeObservedZero(ready.messageId,ready.intent,source),true);
    assert.equal(await marker.completeObservedZero(ready.messageId,ready.intent,source),true);
    assert.equal(await queue.getPendingCount("outbox_intent"),0);assert.equal(await client.xLen(stream),0);
    assert.equal(await queue.getStreamLength("outbound"),0);
    const terminal=await queue.getOutboxIntentState(intent.intentId);assert.ok(terminal.completedAt&&terminal.eventLogPublishedAt&&terminal.outboundEnqueuedAt);assert.equal(terminal.jobCount,0);
    assert.equal(await client.expireTime(state),expires);
    assert.deepEqual(await queue.qualifyDisposableManagedOutboxAdmission(intent,source),receipt);
    await verifyPhysicalAndLogical();
  }else{
    assert.equal(mode,"completed");assert.ok(saved);assert.deepEqual(receipt,saved.receipt);assert.equal(expires,saved.expires);
    assert.equal(await client.xLen(stream),0);assert.equal(await queue.getStreamLength("outbound"),0);
    assert.equal(await client.hGet(state,"managedCompletionKind"),"observed-zero-target");
    await verifyPhysicalAndLogical();
    assert.ok(kafka);const admin=kafka.admin();await admin.connect();try{await admin.deleteTopics({topics});}finally{await admin.disconnect();}
    console.log("ok second actual Valkey replacement retains exact digest-bound observed disposition without requeue or new broker event");
  }
}finally{await queue.disconnect();await client.disconnect();await producer?.disconnect();}
