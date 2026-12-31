/** Actual disposable existing queue/ready/delayed/state lifecycle proof.
 * No active worker/webhook and no broker event or remote delivery claim.
 */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFile,writeFile} from "node:fs/promises";
import {createClient} from "redis";
import {RedisStreamsQueue,createOutboxIntent,type OutboxIntent} from "../../queue/sidecar-redis-queue.js";
import {deriveDisposableManagedOutboxBinding,type DisposableManagedSourceBinding,type DisposableManagedAdmissionReceipt} from "../../queue/managed-outbox-admission-proof.js";
import {activityPubDeliveryPlanFingerprint} from "../ActivityPubDeliveryPlanContract.js";
import {ContentTermFilter,resolveContentTermConfig} from "../../content-terms/ContentTermFilter.js";
import {ContentTermScreen} from "../../content-terms/ContentTermScreen.js";
assert.equal(process.env["MANAGED_OUTBOX_ADMISSION_DISPOSABLE"],"confirmed");
assert.equal(process.env["NODE_ENV"],"development");
const redisUrl=process.env["MANAGED_ADMISSION_REDIS_URL"],file=process.env["MANAGED_ADMISSION_EVIDENCE"];
assert.ok(redisUrl&&file&&new URL(redisUrl).hostname==="127.0.0.1");
const mode=process.argv[2]??"prepare",stream="ap:queue:outbox-intent:v1",delayed=stream+":delayed:v1",payloads=stream+":delayed-payload:v1";
const state=(id:string)=>"ap:outbox-intent:state:"+id;
const client=createClient({url:redisUrl});
const queue=new RedisStreamsQueue({redisUrl,consumerGroup:"managed-lifecycle-fixture",consumerId:mode,
  blockTimeoutMs:100,claimIdleTimeMs:50,maxStreamLength:2,readBatchCount:1,claimBatchCount:1,
  payloadCompression:{writeEnabled:true,minBytes:1,brotliQuality:4}});
const sha=(v:string)=>createHash("sha256").update(v).digest("hex");
const owner="https://owner.example/users/alice",PUBLIC="https://www.w3.org/ns/activitystreams#Public";
function plan(suffix:string,published:string){
  const activityId=owner+"/activities/"+suffix,object=owner+"/posts/"+suffix;
  const body=JSON.stringify({"@context":"https://www.w3.org/ns/activitystreams",id:activityId,
    actor:owner,type:"Create",published,to:PUBLIC,object:{id:object,type:"Note",attributedTo:owner,to:PUBLIC,content:"Disposable withheldfixture"}});
  const intentId="apdm-v1-"+activityPubDeliveryPlanFingerprint({schema:"ap.delivery-plan.v1",activityId,actorUri:owner,localRecipientUris:[],remoteRecipientUris:[]});
  const source:DisposableManagedSourceBinding={sourceId:"urn:apods:managed-conversation:v2:event-source:"+sha(suffix),
    epoch:"1".repeat(64),rootRawSha:"2".repeat(64),rawSha:sha(body),providerPlanDigest:sha("plan:"+suffix),sourcePublished:published};
  const meta={visibility:"public" as const,isPublicActivity:true,managedSourceBinding:source};
  const intent={...createOutboxIntent({intentId,activityId,actorUri:owner,activity:body,targets:[],meta}),createdAt:Date.parse(published)};
  return {intent,source};
}
type Plan=ReturnType<typeof plan>;
type Saved={proof:Plan;receipt:DisposableManagedAdmissionReceipt;replacement:OutboxIntent;expires:number};
const admit=(p:Plan,readOnly=false)=>queue.qualifyDisposableManagedOutboxAdmission(p.intent,p.source,readOnly);
const ordinary=(p:Plan):OutboxIntent=>({...p.intent,meta:{visibility:"public",isPublicActivity:true}});
const screen=(enforce:boolean)=>new ContentTermScreen(new ContentTermFilter(resolveContentTermConfig({
  CONTENT_TERMS:"withheldfixture",CONTENT_TERMS_MODE:enforce?"enforce":"report",
})));
async function take<T>(stream:AsyncIterable<T>):Promise<T>{
  const iter=stream[Symbol.asyncIterator]();let timer:ReturnType<typeof setTimeout>|undefined,timedOut=false;
  try{
    const value=await Promise.race([iter.next(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;reject(Error("Managed lifecycle read timeout"));},5000);})]);
    assert.equal(value.done,false);return value.value;
  }finally{if(timer)clearTimeout(timer);if(timedOut)await queue.disconnect();await iter.return?.();}
}
try{
  await client.connect();await queue.connect();
  if(mode==="prepare"){
    const published=new Date(Date.now()-1000).toISOString(),proof=plan("park-and-withhold",published);
    const first=plan("ordinary-first",published);
    await queue.enqueueOutboxIntent(ordinary(first));const pending=await take(queue.consumeOutboxIntents());
    assert.equal(await queue.qualifyDisposableOrdinaryOutboxLane(pending.intent),true);
    await assert.rejects(()=>admit(first),/CONFLICT/);
    await queue.ack("outbox_intent",pending.messageId);

    const race=plan("lane-race",published),raceResults=await Promise.allSettled([admit(race),queue.qualifyDisposableOrdinaryOutboxLane(ordinary(race))]);
    const [managed,plain]=raceResults;assert.equal(plain?.status,"fulfilled");
    assert.equal((managed?.status==="fulfilled"&&managed.value!==null)?1:0,
      plain?.status==="fulfilled"&&plain.value?0:1);
    if(managed?.status==="fulfilled"&&managed.value){
      const candidate=await take(queue.consumeOutboxIntents());assert.equal(candidate.intent.intentId,race.intent.intentId);
      // The disposable race fixture is not an event or completion.
      await queue.ack("outbox_intent",candidate.messageId);
    }

    // Ordinary envelope already pending with the same ID does not confer
    // publication authority. Once exact managed admission wins, ordinary
    // lane claim fails before any proposed event, delay, or completion.
    await queue.enqueueOutboxIntent(ordinary(proof));
    const receipt=await admit(proof);assert.ok(receipt);
    const collision=await take(queue.consumeOutboxIntents());assert.equal(collision.intent.intentId,proof.intent.intentId);
    assert.equal(await queue.qualifyDisposableOrdinaryOutboxLane(collision.intent),false);
    // Explicit fixture cleanup after refusal; no ordinary worker was invoked.
    await queue.ack("outbox_intent",collision.messageId);
    const actual=await take(queue.consumeOutboxIntents());
    assert.equal(actual.messageId,receipt.messageId);
    assert.equal(await queue.qualifyDisposableOrdinaryOutboxLane(actual.intent),false); // cannot strip managed authority
    const expires=await client.expireTime(state(proof.intent.intentId));
    const replacement={...actual.intent,attempt:1,notBeforeMs:Date.now()+8000,lastError:"disposable retry"};
    const park=(next:OutboxIntent)=>queue.qualifyDisposableManagedOutboxPark(actual.messageId,actual.intent,next,proof.source);
    await assert.rejects(()=>park({...replacement,targets:[{inboxUrl:"https://relay.example/inbox",deliveryUrl:"https://relay.example/inbox",targetDomain:"relay.example"}]}),/replacement mismatch/);
    await client.sendCommand(["XCLAIM",stream,"managed-lifecycle-fixture","other-consumer","0",actual.messageId]);
    assert.equal(await park(replacement),null);
    await client.sendCommand(["XCLAIM",stream,"managed-lifecycle-fixture",mode,"0",actual.messageId]);
    const [a,b]=await Promise.all([park(replacement),park(replacement)]);
    assert.deepEqual(a,receipt);assert.deepEqual(b,receipt);
    assert.equal(await park({...replacement,lastError:"conflict"}),null);
    assert.equal(await client.xLen(stream),0);assert.equal(await queue.getPendingCount("outbox_intent"),0);
    assert.equal(await client.zCard(delayed),1);assert.equal(await client.hLen(payloads),1);
    assert.deepEqual(await admit(proof,true),receipt);assert.deepEqual(await admit(proof),receipt);
    assert.equal(await queue.qualifyDisposableManagedOutboxPromote(proof.intent,proof.source),null);
    const original=await client.hGet(payloads,proof.intent.intentId);assert.ok(original);
    await client.hSet(payloads,proof.intent.intentId,JSON.stringify({...replacement,activity:replacement.activity.replace("withheldfixture","changed")}));
    try{await assert.rejects(()=>admit(proof,true),/digest mismatch/);}
    finally{await client.hSet(payloads,proof.intent.intentId,original);}
    assert.deepEqual(await admit(proof,true),receipt);
    assert.equal(await client.expireTime(state(proof.intent.intentId)),expires);
    await writeFile(file,JSON.stringify({proof,receipt,replacement,expires}),{mode:0o600});
    console.log("ok actual ordinary-vs-managed state claim race, ordinary pending collision fenced, exact parked source/receipt and retry fields, corrupt delayed denial, unchanged original expiry; no event");
  }else{
    const {proof,receipt,replacement,expires}=JSON.parse(await readFile(file,"utf8")) as Saved;
    assert.deepEqual(await admit(proof,true),receipt);assert.deepEqual(await admit(proof),receipt);
    assert.equal(await client.expireTime(state(proof.intent.intentId)),expires);
    if(mode==="promote"){
      assert.equal(await client.xLen(stream),0);assert.equal(await client.hLen(payloads),1);
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,replacement.notBeforeMs-Date.now()+20)));
      for(const suffix of ["filler-one","filler-two"])await queue.enqueueOutboxIntent(ordinary(plan(suffix,proof.source.sourcePublished)));
      await assert.rejects(()=>queue.qualifyDisposableManagedOutboxPromote(proof.intent,proof.source),/REDIS_STREAM_AT_CAPACITY/);
      assert.equal(await client.hLen(payloads),1);assert.equal(await client.zCard(delayed),1);
      for(let n=0;n<2;n++){const filler=await take(queue.consumeOutboxIntents());await queue.ack("outbox_intent",filler.messageId);}
      const [a,b]=await Promise.all([queue.qualifyDisposableManagedOutboxPromote(proof.intent,proof.source),
        queue.qualifyDisposableManagedOutboxPromote(proof.intent,proof.source)]);
      assert.deepEqual(a,receipt);assert.deepEqual(b,receipt);assert.equal(await client.xLen(stream),1);
      assert.equal(await client.hLen(payloads),0);assert.equal(await client.zCard(delayed),0);
      const ready=await take(queue.consumeOutboxIntents());
      assert.notEqual(ready.messageId,receipt.messageId);assert.deepEqual(ready.intent.targets,[]);
      assert.equal(ready.intent.attempt,replacement.attempt);assert.equal(ready.intent.notBeforeMs,replacement.notBeforeMs);
      assert.equal(ready.intent.createdAt,proof.intent.createdAt);assert.equal(ready.intent.lastError,replacement.lastError);
      assert.equal(deriveDisposableManagedOutboxBinding(ready.intent,proof.source).bindingDigest,receipt.bindingDigest);
      const report=screen(false),enforce=screen(true);
      try{
        assert.equal(await queue.qualifyDisposableManagedOutboxWithhold(ready.messageId,ready.intent,proof.source,report),null);
        assert.equal(await queue.qualifyDisposableManagedOutboxWithhold("1-0",ready.intent,proof.source,enforce),null);
        assert.equal(await queue.getPendingCount("outbox_intent"),1);
        await client.sendCommand(["XCLAIM",stream,"managed-lifecycle-fixture","other-consumer","0",ready.messageId]);
        assert.equal(await queue.qualifyDisposableManagedOutboxWithhold(ready.messageId,ready.intent,proof.source,enforce),null);
        await client.sendCommand(["XCLAIM",stream,"managed-lifecycle-fixture",mode,"0",ready.messageId]);
        const [x,y]=await Promise.all([queue.qualifyDisposableManagedOutboxWithhold(ready.messageId,ready.intent,proof.source,enforce),
          queue.qualifyDisposableManagedOutboxWithhold(ready.messageId,ready.intent,proof.source,enforce)]);
        assert.deepEqual(x,receipt);assert.deepEqual(y,receipt);
      }finally{await report.stop();await enforce.stop();}
      assert.equal(await client.xLen(stream),0);assert.equal(await queue.getPendingCount("outbox_intent"),0);
      assert.equal(await queue.getStreamLength("outbound"),0);
      assert.equal(await client.hGet(state(proof.intent.intentId),"managedCompletedDigest"),receipt.bindingDigest);
      assert.equal(await client.hGet(state(proof.intent.intentId),"managedCompletionKind"),"withheld-terms");
      const actual=await queue.getOutboxIntentState(proof.intent.intentId);
      assert.ok(actual.completedAt);assert.equal(actual.eventLogPublishedAt,undefined);assert.equal(actual.outboundEnqueuedAt,undefined);
      assert.deepEqual(await admit(proof),receipt);
      assert.equal(await queue.qualifyDisposableOrdinaryOutboxLane(ordinary(proof)),false);
      assert.equal(await client.expireTime(state(proof.intent.intentId)),expires);
      console.log("ok actual replaced parked source, bounded promotion/lost ACK, exact same original receipt and retry fields; real ContentTermScreen report-only denied completion, enforced withholding digest-bound atomic ACK with no event or outbound");
    }else{
      assert.equal(mode,"completed");
      assert.equal(await client.hGet(state(proof.intent.intentId),"managedCompletedDigest"),receipt.bindingDigest);
      assert.equal(await client.hGet(state(proof.intent.intentId),"managedCompletionKind"),"withheld-terms");
      assert.equal(await client.xLen(stream),0);assert.equal(await queue.getPendingCount("outbox_intent"),0);
      assert.equal(await client.hLen(payloads),0);assert.equal(await queue.getStreamLength("outbound"),0);
      assert.equal(await queue.qualifyDisposableOrdinaryOutboxLane(ordinary(proof)),false);
      assert.equal(await client.expireTime(state(proof.intent.intentId)),expires);
      console.log("ok actual second AOF replacement retains digest-bound withheld receipt without original body or requeue, no broker publication");
    }
  }
}finally{await queue.disconnect();await client.disconnect();}
