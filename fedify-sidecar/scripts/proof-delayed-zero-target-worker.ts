/** Actual existing scheduler + Valkey queue + worker fixture. Optional actual
 * isolated Kafka-compatible broker additionally verifies independent records.
 */
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createClient} from "redis";
import {CompressionTypes, Kafka, logLevel} from "kafkajs";
import {RedisStreamsQueue,createOutboxIntent,type OutboxIntent} from "../src/queue/sidecar-redis-queue.js";
import {RedisOutboxIntentDelayScheduler} from "../src/delivery/outbox-intent-delay-scheduler.js";
import {OutboxIntentWorker} from "../src/delivery/outbox-intent-worker.js";
import {RedPandaProducer,type ActivityEvent,type TombstoneEvent} from "../src/streams/redpanda-producer.js";
import {DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY} from "../src/protocol-bridge/projectors/activitypub/ActivityPubDeliveryPolicy.js";

const redisUrl=process.env["REDIS_URL"];
assert.equal(process.env["DELAYED_ZERO_TARGET_DISPOSABLE"],"confirmed");
assert.ok(redisUrl && new URL(redisUrl).hostname==="127.0.0.1");
const broker=process.env["DELAYED_ZERO_TARGET_REDPANDA"];
if(broker)assert.equal(broker,"127.0.0.1:19092");
const id=randomUUID(),prefix="ap:proof:delayed-zero:"+id,group=prefix+":group",ready=prefix+":ready",outbound=prefix+":outbound",dlq=prefix+":dlq";
const topics=["stream1","stream2","firehose","tombstone"].map(name=>"fixture.delayed-zero."+id+"."+name);
const kafka=broker?new Kafka({clientId:"delayed-zero-proof",brokers:[broker],logLevel:logLevel.WARN}):null;
const config={brokers:[broker??"127.0.0.1:1"],clientId:"delayed-zero-worker",connectionTimeout:5000,requestTimeout:5000,
  stream1Topic:topics[0]!,stream2Topic:topics[1]!,firehoseTopic:topics[2]!,tombstoneTopic:topics[3]!,
  compressionType:CompressionTypes.None,batchSize:1,lingerMs:0};
// Local fixture observes real worker publication calls but does not pretend
// they reached a broker. Hosted optional broker uses actual producer network.
class ProofProducer extends RedPandaProducer {
  readonly events:ActivityEvent[]=[];
  override async publishToStream1(event:ActivityEvent){
    if(broker)await super.publishToStream1(event);
    this.events.push(structuredClone(event));
  }
  override async publishTombstone(_event:TombstoneEvent){throw new Error("Unexpected tombstone");}
}
const producer=new ProofProducer(config);
const client=createClient({url:redisUrl});
const queue=new RedisStreamsQueue({redisUrl,consumerGroup:group,consumerId:prefix+":consumer",blockTimeoutMs:100,
  inboundStreamKey:prefix+":inbound",outboundStreamKey:outbound,outboxIntentStreamKey:ready,originReconcileStreamKey:prefix+":origin",
  inboundDlqStreamKey:prefix+":inbound-dlq",outboundDlqStreamKey:prefix+":outbound-dlq",outboxIntentDlqStreamKey:dlq,
  originReconcileDlqStreamKey:prefix+":origin-dlq",readBatchCount:1,claimBatchCount:1,maxStreamLength:10,maxDlqLength:10});
const scheduler=new RedisOutboxIntentDelayScheduler({redisUrl,readyStreamKey:ready,dlqStreamKey:dlq,consumerGroup:group,
  maxStreamLength:10,maxDlqLength:10,promotionIntervalMs:60_000});
class Worker extends OutboxIntentWorker{
  run(messageId:string,intent:OutboxIntent){return this.processIntent(messageId,intent);}
}
const committed:string[]=[];
const worker=new Worker(queue,producer,{concurrency:1,outboundJobMaxAttempts:2,delayScheduler:scheduler,
  activityPubOutboundDeliveryPolicy:DEFAULT_ACTIVITYPUB_OUTBOUND_DELIVERY_POLICY,
  onCommitted:(activity)=>{committed.push(String(activity["id"]));}});
const actorUri="https://local.example/alice",activityId=actorUri+"/activities/"+id;
const activity={id:activityId,type:"Create",actor:actorUri,to:["https://www.w3.org/ns/activitystreams#Public"],
  object:{id:actorUri+"/posts/"+id,type:"Note",attributedTo:actorUri,content:"Disposable zero-recipient observation"}};
const intent=createOutboxIntent({intentId:"delayed-zero-proof-"+id,actorUri,activityId,
  activity:JSON.stringify(activity),targets:[],meta:{visibility:"public",isPublicActivity:true}});
async function take(){
  const iter=queue.consumeOutboxIntents()[Symbol.asyncIterator]();let timer:ReturnType<typeof setTimeout>|undefined,timedOut=false;
  try{
    const result=await Promise.race([iter.next(),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{timedOut=true;reject(new Error("Timed out reading actual delayed worker queue"));},5000);
    })]);
    assert.equal(result.done,false);return result.value;
  }finally{if(timer)clearTimeout(timer);if(timedOut)await queue.disconnect();await iter.return?.();}
}
const keys=[ready,outbound,dlq,ready+":delayed:v1",ready+":delayed-payload:v1",prefix+":inbound",prefix+":origin",
  prefix+":inbound-dlq",prefix+":outbound-dlq",prefix+":origin-dlq","ap:outbox-intent:state:"+intent.intentId];
let topicsCreated=false;
try{
  if(kafka){
    const admin=kafka.admin();await admin.connect();
    try{assert.equal(await admin.createTopics({topics:topics.map(topic=>({topic,numPartitions:1,replicationFactor:1})),waitForLeaders:true}),true);topicsCreated=true;}
    finally{await admin.disconnect();}
    await producer.connect();
  }
  await client.connect();await queue.connect();await scheduler.start();
  const future={...intent,attempt:1,notBeforeMs:Date.now()+2000,lastError:"fixture retry"};
  await queue.enqueueOutboxIntent(future);
  const before=await take();await worker.run(before.messageId,before.intent);
  assert.equal(await queue.getPendingCount("outbox_intent"),0);
  assert.equal(await client.xLen(ready),0);
  assert.equal(await client.zCard(ready+":delayed:v1"),1);
  assert.equal(producer.events.length,0);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,future.notBeforeMs-Date.now()+20)));
  assert.equal(await scheduler.promoteDue(),1);
  const promoted=await take();
  assert.deepEqual(promoted.intent.targets,[]);assert.equal(promoted.intent.activity,intent.activity);
  assert.equal(promoted.intent.createdAt,intent.createdAt);assert.equal(promoted.intent.attempt,future.attempt);
  assert.equal(promoted.intent.notBeforeMs,future.notBeforeMs);assert.equal(promoted.intent.lastError,future.lastError);
  await worker.run(promoted.messageId,promoted.intent);
  const state=await queue.getOutboxIntentState(intent.intentId);
  assert.ok(state.completedAt&&state.eventLogPublishedAt&&state.outboundEnqueuedAt);assert.equal(state.jobCount,0);
  assert.equal(await queue.getPendingCount("outbox_intent"),0);assert.equal(await client.xLen(ready),0);
  assert.equal(await client.xLen(outbound),0);assert.equal(await client.xLen(dlq),0);
  assert.equal(await client.zCard(ready+":delayed:v1"),0);assert.equal(await client.hLen(ready+":delayed-payload:v1"),0);
  await queue.enqueueOutboxIntent(intent);const duplicate=await take();await worker.run(duplicate.messageId,duplicate.intent);
  assert.deepEqual(producer.events.map(e=>({id:e.outboxIntentId,activity:e.activity,timestamp:e.streamTimestamp})),
    [{id:intent.intentId,activity,timestamp:intent.createdAt}]);
  assert.deepEqual(committed,[activityId]);assert.equal(await client.xLen(ready),0);
  assert.equal(await queue.getPendingCount("outbox_intent"),0);
  assert.deepEqual(await queue.getOutboxIntentState(intent.intentId),state);
  if(kafka){
    const admin=kafka.admin();await admin.connect();
    try{for(const [index,topic] of topics.entries()){
      const offsets=await admin.fetchTopicOffsets(topic);
      assert.equal(offsets.reduce((n,p)=>n+BigInt(p.high)-BigInt(p.low),0n),index===0||index===2?1n:0n);
    }}finally{await admin.disconnect();}
    const received:Array<{topic:string;event:ActivityEvent}>=[];
    const consumer=kafka.consumer({groupId:"fixture-delayed-zero-"+id});
    try{
      await consumer.connect();await consumer.subscribe({topics:[topics[0]!,topics[2]!],fromBeginning:true});
      await consumer.run({eachMessage:async({topic,message})=>{
        received.push({topic,event:JSON.parse(message.value?.toString("utf8")??"null")});
      }});
      const deadline=Date.now()+15000;
      while(received.length<2&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));
    }finally{await consumer.disconnect();}
    assert.equal(received.length,2);
    for(const topic of [topics[0],topics[2]]){
      const event=received.filter(row=>row.topic===topic);assert.equal(event.length,1);
      assert.equal(event[0]?.event.outboxIntentId,intent.intentId);
      assert.deepEqual(event[0]?.event.activity,activity);assert.equal(event[0]?.event.streamTimestamp,intent.createdAt);
    }
    console.log("ok actual broker independent Stream1/firehose exact logical zero-target observation, one each, no Stream2/tombstone");
  }
  console.log("ok actual Valkey scheduler and worker park/promote/consume/ACK, zero-target no outbound/DLQ, one logical publication"+(broker?" and actual broker":" at recording producer boundary (no broker)"));
}finally{
  await scheduler.stop().catch(()=>undefined);await queue.disconnect().catch(()=>undefined);
  await producer.disconnect().catch(()=>undefined);
  if(client.isOpen){await client.del(keys).catch(()=>undefined);await client.disconnect();}
  if(kafka&&topicsCreated){const admin=kafka.admin();await admin.connect();try{await admin.deleteTopics({topics});}finally{await admin.disconnect();}}
}
