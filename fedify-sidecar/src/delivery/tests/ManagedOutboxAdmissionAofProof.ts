/** Actual disposable Valkey existing queue/state digest qualification only. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile,writeFile} from "node:fs/promises";
import {createClient} from "redis";
import {RedisStreamsQueue,createOutboxIntent,type OutboxIntent} from "../../queue/sidecar-redis-queue.js";
import {deriveDisposableManagedOutboxBinding,type DisposableManagedSourceBinding,type DisposableManagedAdmissionReceipt} from "../../queue/managed-outbox-admission-proof.js";
import { activityPubDeliveryPlanFingerprint } from "../ActivityPubDeliveryPlanContract.js";
assert.equal(process.env["MANAGED_OUTBOX_ADMISSION_DISPOSABLE"],"confirmed");
assert.equal(process.env["NODE_ENV"],"development");
const redisUrl=process.env["MANAGED_ADMISSION_REDIS_URL"],file=process.env["MANAGED_ADMISSION_EVIDENCE"];
assert.ok(redisUrl&&file&&new URL(redisUrl).hostname==="127.0.0.1");
const verify=process.argv.includes("verify"),stream="ap:queue:outbox-intent:v1";
const stateKey=(id:string)=>"ap:outbox-intent:state:"+id;
const client=createClient({url:redisUrl});
const queue=new RedisStreamsQueue({redisUrl,consumerGroup:"managed-admission-fixture",consumerId:verify?"replacement":"writer",
  blockTimeoutMs:100,claimIdleTimeMs:50,maxStreamLength:2,readBatchCount:1,claimBatchCount:1,
  payloadCompression:{writeEnabled:true,minBytes:1,brotliQuality:4}});
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const owner="https://owner.example/users/alice",PUBLIC="https://www.w3.org/ns/activitystreams#Public";
function plan(suffix:string,published:string){
  const activityId=owner+"/activities/"+suffix,object=owner+"/posts/"+suffix;
  const body=JSON.stringify({"@context":"https://www.w3.org/ns/activitystreams",id:activityId,
    actor:owner,type:"Create",published,to:PUBLIC,object:{id:object,type:"Note",attributedTo:owner,to:PUBLIC,content:"Disposable fixture"}});
  const intentId="apdm-v1-"+activityPubDeliveryPlanFingerprint({schema:"ap.delivery-plan.v1",activityId,actorUri:owner,localRecipientUris:[],remoteRecipientUris:[]});
  const source:DisposableManagedSourceBinding={sourceId:"urn:apods:managed-conversation:v2:event-source:"+sha(suffix),
    epoch:"1".repeat(64),rootRawSha:"2".repeat(64),rawSha:sha(body),providerPlanDigest:sha("plan:"+suffix),sourcePublished:published};
  const meta={visibility:"public" as const,isPublicActivity:true,managedSourceBinding:source};
  const intent={...createOutboxIntent({intentId,activityId,actorUri:owner,activity:body,targets:[],meta}),createdAt:Date.parse(published)};
  return {intent,source};
}
type Plan=ReturnType<typeof plan>;
type Saved={proof:Plan;receipt:DisposableManagedAdmissionReceipt;ordinary:OutboxIntent;expires:number};
const admit=(p:Plan,readOnly=false)=>queue.qualifyDisposableManagedOutboxAdmission(p.intent,p.source,readOnly);
const changed=(p:Plan,source:DisposableManagedSourceBinding,intent:OutboxIntent=p.intent):Plan=>
  ({source,intent:{...intent,meta:{...intent.meta,managedSourceBinding:source} as OutboxIntent["meta"]}});
async function take<T>(stream:AsyncIterable<T>):Promise<T>{
  const iter=stream[Symbol.asyncIterator]();let timer:ReturnType<typeof setTimeout>|undefined,timedOut=false;
  try{
    const value=await Promise.race([iter.next(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;reject(Error("Managed admission read timeout"));},5000);})]);
    assert.equal(value.done,false);return value.value;
  }finally{if(timer)clearTimeout(timer);if(timedOut)await queue.disconnect();await iter.return?.();}
}
try{
  await client.connect();await queue.connect();
  if(!verify){
    assert.equal(await client.xLen(stream),0);
    const published=new Date(Date.now()-60000).toISOString(),proof=plan("first",published);
    const ordinary=createOutboxIntent({intentId:"ordinary-fixture",activityId:owner+"/ordinary",actorUri:owner,
      activity:JSON.stringify({id:owner+"/ordinary",type:"Create",actor:owner}),targets:[]});
    await queue.enqueueOutboxIntent(ordinary);
    assert.equal(await client.exists(stateKey(ordinary.intentId)),0); // incumbent behavior
    const [a,b]=await Promise.all([admit(proof),admit(proof)]);
    assert.ok(a&&b);assert.deepEqual(a,b);assert.equal(await client.xLen(stream),2);
    assert.deepEqual(await admit(proof,true),a);
    const expiry=await client.expireTime(stateKey(proof.intent.intentId));
    assert.equal(expiry,Math.floor(Date.parse(published)/1000)+7*24*60*60);
    // Full stream: retry exact receipt without append; fresh managed plan gets
    // no receipt and cannot bypass the existing queue capacity.
    assert.deepEqual(await admit(proof),a);
    const full=plan("full",published);await assert.rejects(()=>admit(full),/REDIS_STREAM_AT_CAPACITY/);
    assert.equal(await client.exists(stateKey(full.intent.intentId)),0);
    const bodyChanged={...proof.intent,activity:proof.intent.activity.replace("Disposable fixture","Changed body")};
    await assert.rejects(()=>admit(changed(proof,{...proof.source,rawSha:sha(bodyChanged.activity)},bodyChanged)),/CONFLICT/);
    const relay={inboxUrl:"https://relay.example/inbox",deliveryUrl:"https://relay.example/inbox",targetDomain:"relay.example"};
    const expanded={...proof.intent,targets:[relay]};
    assert.notEqual(deriveDisposableManagedOutboxBinding(expanded,proof.source).bindingDigest,a.bindingDigest);
    await assert.rejects(()=>admit(changed(proof,proof.source,expanded)),/CONFLICT/);
    await assert.rejects(()=>admit(changed(proof,{...proof.source,epoch:"3".repeat(64)})),/CONFLICT/);
    await assert.rejects(()=>admit({intent:{...proof.intent,meta:{visibility:"public"}},source:proof.source}),/unsupported undefined|marker mismatch/);
    const ancient=plan("ancient",new Date(Date.now()-48*60*60*1000-5000).toISOString());
    await assert.rejects(()=>admit(ancient),/horizon mismatch/);
    assert.equal(await client.exists(stateKey(ancient.intent.intentId)),0);
    // A pre-existing ordinary completed state is not managed proof.
    const collision=plan("ordinary-collision",published);
    await queue.markOutboxIntentCompleted(collision.intent.intentId);
    await assert.rejects(()=>admit(collision),/CONFLICT/);
    assert.equal(await client.hGet(stateKey(collision.intent.intentId),"managedBindingDigest"),null);
    assert.equal(await client.expireTime(stateKey(proof.intent.intentId)),expiry);
    assert.equal(await client.xLen(stream),2);
    const untrustedRow=(await client.xRange(stream,"-","+"))[0]!;
    assert.notEqual(untrustedRow.id,a.messageId);
    await client.hSet(stateKey(proof.intent.intentId),"managedMessageId",untrustedRow.id);
    try{await assert.rejects(()=>admit(proof,true),/marker mismatch|unsupported undefined|raw digest mismatch|horizon mismatch|identity mismatch|Invalid disposable managed binding/);}
    finally{await client.hSet(stateKey(proof.intent.intentId),"managedMessageId",a.messageId);}
    assert.deepEqual(await admit(proof,true),a);
    const first=await take(queue.consumeOutboxIntents());
    assert.equal(first.intent.intentId,ordinary.intentId);await queue.ack("outbox_intent",first.messageId);
    const second=await take(queue.consumeOutboxIntents());
    assert.equal(second.messageId,a.messageId);
    assert.equal(second.intent.activity,proof.intent.activity);
    assert.equal(deriveDisposableManagedOutboxBinding(second.intent,proof.source).bindingDigest,a.bindingDigest);
    await writeFile(file,JSON.stringify({proof,receipt:a,ordinary,expires:expiry}),{mode:0o600});
    console.log("ok actual incumbent queue admission: exact concurrent retries one compressed record/state digest, bounded capacity refusal, changed body/targets/epoch/expired and ordinary existing state rejected; original TTL unchanged, ordinary serialization unaffected");
  }else{
    const {proof,receipt,expires}=JSON.parse(await readFile(file,"utf8")) as Saved;
    assert.equal(await client.xLen(stream),1);assert.equal(await client.expireTime(stateKey(proof.intent.intentId)),expires);
    assert.deepEqual(await admit(proof,true),receipt);assert.deepEqual(await admit(proof),receipt);
    const next=await take(queue.consumeOutboxIntents());
    assert.equal(next.messageId,receipt.messageId);assert.equal(next.intent.activity,proof.intent.activity);
    assert.equal(deriveDisposableManagedOutboxBinding(next.intent,proof.source).bindingDigest,receipt.bindingDigest);
    // This fixture does NOT claim event/broker completion. Only prove missing
    // pending record cannot be silently accepted/requeued without actual state.
    await queue.ack("outbox_intent",next.messageId);
    assert.equal(await admit(proof,true),null);
    await assert.rejects(()=>admit(proof),/UNPROVEN/);
    assert.equal(await client.expireTime(stateKey(proof.intent.intentId)),expires);
    // Generic worker state does not establish digest-bound completion.
    await queue.markOutboxIntentCompleted(proof.intent.intentId);
    assert.equal(await admit(proof,true),null);
    await assert.rejects(()=>admit(proof),/UNPROVEN/);
    assert.equal(await client.xLen(stream),0);
    // The ordinary completed helper preserves its existing TTL behavior; no
    // managed replay can create a new source or extend the original horizon.
    console.log("ok actual Valkey SIGKILL/AOF replacement retains exact pending envelope and immutable digest/receipt/TTL; absent uncompleted source cannot be acknowledged or blindly requeued; no broker or delivery ACK");
  }
}finally{await queue.disconnect();await client.disconnect();}
