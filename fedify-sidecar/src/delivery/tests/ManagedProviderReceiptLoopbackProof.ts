/** Controlled fixture HTTP boundary, not the production sidecar route.
 * Actual provider Bull3 job processing + actual sidecar queue receipt.
 * No provider store CAS, active managed worker, event, or remote delivery.
 */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createServer,type ServerResponse} from "node:http";
import type {AddressInfo} from "node:net";
import {createRequire} from "node:module";
import {pathToFileURL} from "node:url";
import {join} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {RedisStreamsQueue,createOutboxIntent,type OutboxIntent} from "../../queue/sidecar-redis-queue.js";
import {deriveDisposableManagedOutboxBinding,type DisposableManagedSourceBinding,type DisposableManagedAdmissionReceipt} from "../../queue/managed-outbox-admission-proof.js";
import {normalizeAndDedupeOutboundTargets,validateApdmWebhookIdentity} from "../outbound-webhook.js";

assert.equal(process.env["NODE_ENV"],"development");
assert.equal(process.env["MANAGED_OUTBOX_ADMISSION_DISPOSABLE"],"confirmed");
assert.equal(process.env["MANAGED_PROVIDER_RECEIPT_DISPOSABLE"],"confirmed");
const provider=process.env["MANAGED_PROVIDER_PROOF_DIR"],redisUrl=process.env["MANAGED_RECEIPT_REDIS_URL"],file=process.env["MANAGED_RECEIPT_EVIDENCE"];
assert.ok(provider&&redisUrl&&file&&new URL(redisUrl).hostname==="127.0.0.1");
const mode=process.argv[2]??"prepare",verify=mode==="verify";
const backend=join(provider,"pod-provider/backend"),providerRequire=createRequire(join(backend,"package.json"));
const delivery=await import(pathToFileURL(join(backend,"utils/activitypub-delivery-handoff.mts")).href);
const planContract=await import(pathToFileURL(join(backend,"utils/activitypub-delivery-plan.mts")).href);
assert.equal(providerRequire("bull/package.json").version,"3.29.3");
assert.equal(providerRequire("moleculer-bull/package.json").version,"0.2.8");
const queueUrl=new URL(redisUrl);queueUrl.pathname="/1";const providerRedis=queueUrl.href;
const sidecarUrl=new URL(redisUrl);sidecarUrl.pathname="/0";
const queue=new RedisStreamsQueue({redisUrl:sidecarUrl.href,consumerGroup:"managed-ack-fixture",consumerId:mode,
  maxStreamLength:10,readBatchCount:1,claimBatchCount:1,payloadCompression:{writeEnabled:true,minBytes:1,brotliQuality:4}});
const token="disposable-managed-receipt-only",sha=(s:string)=>createHash("sha256").update(s).digest("hex");
type Json=Record<string,any>;
type WirePayload={actorUri:string;activityId:string;activity:Json;remoteTargets:Json[];meta:Json};
type ProviderPlan={schema:string;intentId:string;activityId:string;actorUri:string;activity:Json;localRecipients:unknown[];
  remoteRecipients:Array<{actorUri:string;inboxUrl:string;targetDomain:string;sharedInboxUrl?:string}>;meta:Json};
type Prepared={plan:ProviderPlan;source:DisposableManagedSourceBinding;bindingDigest:string;payload:WirePayload};
const owner="https://owner.example/alice",PUBLIC="https://www.w3.org/ns/activitystreams#Public",recipient="https://remote.example/users/bob";
function prepare(kind:"Create"|"Add",published:string):Prepared{
  const activityId=owner+"/activities/"+kind.toLowerCase(),objectId=owner+"/posts/root";
  const nested={id:owner+"/activities/create",actor:owner,type:"Create",to:PUBLIC,published,
    object:{id:objectId,type:"Note",attributedTo:owner,to:PUBLIC,content:"Disposable immutable receipt fixture"}};
  const activity=kind==="Create"?nested:{id:activityId,actor:owner,type:"Add",to:PUBLIC,published,
    target:{id:objectId+"/context/managed-history",type:"OrderedCollection",attributedTo:owner},object:nested};
  const remoteRecipients:ProviderPlan["remoteRecipients"]=kind==="Create"?[]:[{actorUri:recipient,inboxUrl:recipient+"/inbox",targetDomain:"remote.example"}];
  const intentId=planContract.computeDeliveryPlanIntentId({activityId,actorUri:owner,localRecipientUris:[],remoteRecipientUris:remoteRecipients.map(t=>t.actorUri)});
  const plan:ProviderPlan={schema:"ap.delivery-plan.v1",intentId,activityId,actorUri:owner,activity,localRecipients:[],remoteRecipients,
    meta:{visibility:"public",isPublicActivity:true,isPublicIndexable:false}};
  assert.equal(planContract.validateDeliveryPlanV1(plan),true);
  assert.equal(JSON.stringify(planContract.sanitizeDeliveryActivity(activity)),JSON.stringify(activity));
  const {activity:_body,...withoutBody}=plan;void _body;
  const source:DisposableManagedSourceBinding={sourceId:"urn:apods:managed-conversation:v2:event-source:"+sha(activityId),
    epoch:"1".repeat(64),rootRawSha:"2".repeat(64),rawSha:sha(JSON.stringify(activity)),
    providerPlanDigest:planContract.deliveryPlanFingerprint(withoutBody),sourcePublished:published};
  const payload=delivery.toSidecarOutboxPayload(plan) as WirePayload;
  const targets=remoteRecipients.map(target=>{
    assert.equal(target.sharedInboxUrl,undefined);assert.equal(new URL(target.inboxUrl).href,target.inboxUrl);
    return {inboxUrl:target.inboxUrl,deliveryUrl:target.inboxUrl,targetDomain:target.targetDomain};
  });
  const meta={...payload.meta,managedSourceBinding:source};
  const bindingDigest=planContract.deliveryPlanFingerprint({version:"managed-source-admission-v1",source,
    intentId,activityId,actorUri:owner,targets,meta,bridgeHints:null});
  return {plan,source,bindingDigest,payload:{...payload,meta}};
}
type Evidence={prepared:Prepared[];receipts:DisposableManagedAdmissionReceipt[]};
const saved:Evidence|undefined=verify?JSON.parse(await readFile(file,"utf8")):undefined;
const plans=saved?.prepared??(["Create","Add"] as const).map(kind=>prepare(kind,new Date(Date.now()-1000).toISOString()));
const byId=new Map(plans.map(p=>[p.plan.intentId,p]));
const received=new Map<string,DisposableManagedAdmissionReceipt>(),requestCount=new Map<string,number>();
function json(res:ServerResponse,status:number,body:unknown){res.statusCode=status;res.setHeader("content-type","application/json");res.end(JSON.stringify(body));}
const server=createServer(async(req,res)=>{
  try{
    if(req.method!=="POST"||req.url!=="/disposable/outbox"||req.headers.authorization!=="Bearer "+token)return json(res,401,{error:"unauthorized"});
    let data="";
    for await(const part of req){data+=String(part);if(Buffer.byteLength(data)>256*1024)return json(res,413,{error:"size"});}
    const payload=JSON.parse(data) as WirePayload;
    if(!payload||typeof payload!=="object"||typeof payload.actorUri!=="string"||typeof payload.activityId!=="string"||
      !payload.activity||typeof payload.activity!=="object"||!Array.isArray(payload.remoteTargets)||!payload.meta)return json(res,400,{error:"shape"});
    // Exact personal targets, no shared-inbox recipient reinterpretation.
    if(payload.remoteTargets.some((t:Json)=>t["sharedInboxUrl"]!==undefined||t["deliveryUrl"]!==undefined))return json(res,400,{error:"shared"});
    const normalized=normalizeAndDedupeOutboundTargets(payload.remoteTargets,{maxTargetsPerRequest:50,maxPending:100,maxQueueDepth:100,retryAfterSeconds:1,sharedInboxMinRecipients:2});
    if(normalized.invalidTargetCount||normalized.duplicateTargetCount||normalized.targets.length!==payload.remoteTargets.length||
      normalized.targets.some((t,i)=>t.deliveryUrl!==t.inboxUrl||t.inboxUrl!==payload.remoteTargets[i]!["inboxUrl"]||
        t.targetDomain!==payload.remoteTargets[i]!["targetDomain"]))return json(res,400,{error:"normalization"});
    const intentId=validateApdmWebhookIdentity({normalizedTargets:normalized,headerIntentId:req.headers["x-apdm-intent-id"],meta:payload.meta});
    if(!intentId)return json(res,400,{error:"identity"});
    const source=payload.meta["managedSourceBinding"] as DisposableManagedSourceBinding;
    const intent={...createOutboxIntent({intentId,actorUri:payload.actorUri,activityId:payload.activityId,activity:JSON.stringify(payload.activity),
      targets:normalized.targets,meta:payload.meta}),createdAt:Date.parse(source.sourcePublished)};
    const exact=deriveDisposableManagedOutboxBinding(intent,source);
    if(exact.bindingDigest!==req.headers["x-managed-binding-digest"])return json(res,409,{error:"digest"});
    const receipt=await queue.qualifyDisposableManagedOutboxAdmission(intent,source);
    if(!receipt)return json(res,503,{error:"unproven"});
    const prior=received.get(intentId);if(prior)assert.deepEqual(receipt,prior);received.set(intentId,receipt);
    const count=(requestCount.get(intentId)??0)+1;requestCount.set(intentId,count);
    // Actual acceptance occurs first; simulate only a lost or corrupt ACK,
    // not queue durability or successful delivery.
    if(!verify&&count===1&&payload.activity["type"]==="Create"){req.socket.destroy();return;}
    const digest=!verify&&count===1&&payload.activity["type"]==="Add"?"0".repeat(64):receipt.bindingDigest;
    return json(res,202,{accepted:true,intentId,jobCount:normalized.targets.length,managedBindingDigest:digest,managedRawSha:receipt.rawSha,
      managedAdmissionId:receipt.messageId,sourcePublished:receipt.sourcePublished});
  }catch{return json(res,400,{error:"rejected"});}
});
await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
const endpoint="http://127.0.0.1:"+(server.address() as AddressInfo).port+"/disposable/outbox";
const mixin=providerRequire("moleculer-bull")(providerRedis),service={...mixin.methods,$queues:{},schema:{},
  broker:{},logger:{warn(){return undefined;},info(){return undefined;},debug(){return undefined;},error(){return undefined;}},
  settings:{remoteDeliveryMode:"external",queueServiceUrl:providerRedis,deliveryHandoffUrl:endpoint,deliveryHandoffToken:token,deliveryHandoffTimeoutMs:5000}};
mixin.created.call(service);
const bull=service.getQueue(delivery.DELIVERY_HANDOFF_QUEUE);
const expectedReceipts=new Map<string,DisposableManagedAdmissionReceipt>();
if(saved)for(const r of saved.receipts)expectedReceipts.set(r.intentId,r);

async function processJob(job:any){
  const p=byId.get(job.data.deliveryPlan.intentId);assert.ok(p);assert.deepEqual(job.data.deliveryPlan,p.plan);
  return delivery.processDeliveryHandoffJob(service,job,async(url:string,init:{body:string;headers:Record<string,string>;method:string;signal:AbortSignal})=>{
    assert.equal(url,endpoint);assert.deepEqual(JSON.parse(init.body),delivery.toSidecarOutboxPayload(p.plan));
    const response=await fetch(url,{...init,body:JSON.stringify(p.payload),headers:{...init.headers,"X-Managed-Binding-Digest":p.bindingDigest}});
    if(response.status!==202)return response;
    const ack=await response.json() as Json;
    if(ack["accepted"]!==true||ack["intentId"]!==p.plan.intentId||ack["jobCount"]!==p.plan.remoteRecipients.length||
      ack["managedBindingDigest"]!==p.bindingDigest||ack["managedRawSha"]!==p.source.rawSha||ack["sourcePublished"]!==p.source.sourcePublished||
      typeof ack["managedAdmissionId"]!=="string"||!/^[0-9]+-[0-9]+$/u.test(ack["managedAdmissionId"]))throw new Error("Exact managed durable acknowledgement mismatch");
    const receipt:DisposableManagedAdmissionReceipt={intentId:ack["intentId"],bindingDigest:ack["managedBindingDigest"],rawSha:ack["managedRawSha"],messageId:ack["managedAdmissionId"],sourcePublished:ack["sourcePublished"]};
    const previous=expectedReceipts.get(receipt.intentId);if(previous)assert.deepEqual(receipt,previous);
    expectedReceipts.set(receipt.intentId,receipt);
    return {status:202,json:async()=>ack};
  });
}
try{
  await queue.connect();
  if(!verify){
    // Actual receiver refusals before any queue acceptance.
    const p=plans.find(x=>x.plan.activity["type"]==="Add")!;
    const send=(payload:WirePayload,bindingDigest=p.bindingDigest)=>fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token,
      "X-APDM-Intent-Id":p.plan.intentId,"X-Managed-Binding-Digest":bindingDigest},body:JSON.stringify(payload)});
    const bodyChanged=structuredClone(p.payload);bodyChanged.activity["object"].object.content="tampered";
    assert.equal((await send(bodyChanged)).status,400);
    const shared=structuredClone(p.payload);shared.remoteTargets[0]!["sharedInboxUrl"]="https://remote.example/shared";
    assert.equal((await send(shared)).status,400);
    const duplicate=structuredClone(p.payload);duplicate.remoteTargets.push(duplicate.remoteTargets[0]!);
    assert.equal((await send(duplicate)).status,400);
    assert.equal((await send(p.payload,"0".repeat(64))).status,409);
    assert.equal(await queue.getStreamLength("outbox_intent"),0);
    // Existing actual Bull queue runs the incumbent handoff job processor.
    bull.process(delivery.DELIVERY_HANDOFF_JOB_NAME,2,processJob);
    for(const p of plans)await delivery.enqueueDeliveryHandoff(service,p.plan);
    for(const p of plans){
      const job=await bull.getJob(p.plan.intentId);assert.ok(job);
      const result=await Promise.race([job.finished(),new Promise<never>((_,reject)=>{
        const t=setTimeout(()=>reject(Error("Disposable actual Bull retry deadline")),75000);t.unref();
      })]);
      assert.equal(result.status,"accepted");assert.equal(result.deliveryPlanIntentId,p.plan.intentId);assert.equal(result.sidecarIntentId,p.plan.intentId);
      const durable=await bull.getJob(p.plan.intentId);assert.ok(durable);assert.ok(durable.attemptsMade>=1);assert.equal(durable.progress(),100);
      assert.equal(requestCount.get(p.plan.intentId),2);
      assert.deepEqual(expectedReceipts.get(p.plan.intentId),received.get(p.plan.intentId));
    }
    assert.equal(await bull.getCompletedCount(),2);assert.equal(await queue.getStreamLength("outbox_intent"),2);
    assert.equal(await queue.getStreamLength("outbound"),0);
    await writeFile(file,JSON.stringify({prepared:plans,receipts:[...expectedReceipts.values()]}),{mode:0o600});
    console.log("ok actual provider Bull retry after lost valid Redis ACK and corrupted ACK; independently computed raw/plan/recipient digest, two exact sidecar admissions, no outbound/event");
  }else{
    assert.ok(saved);assert.equal(await bull.getCompletedCount(),2);assert.equal(await queue.getStreamLength("outbox_intent"),2);
    for(const p of plans){
      const job=await bull.getJob(p.plan.intentId);assert.ok(job);assert.equal(await job.getState(),"completed");
      assert.deepEqual(job.data.deliveryPlan,p.plan);
      await delivery.enqueueDeliveryHandoff(service,p.plan); // incumbent completed-job dedupe
      const replay=await processJob(job);assert.equal(replay.status,"accepted");
      assert.deepEqual(expectedReceipts.get(p.plan.intentId),saved.receipts.find(r=>r.intentId===p.plan.intentId));
    }
    assert.equal(await bull.getCompletedCount(),2);assert.equal(await bull.getWaitingCount(),0);
    assert.equal(await queue.getStreamLength("outbox_intent"),2);assert.equal(await queue.getStreamLength("outbound"),0);
    console.log("ok actual replacement Valkey retains exact Bull completed job and sidecar receipt; controlled HTTP replay returns same digest/admission ID, no duplicate stream or remote/event claim");
  }
}finally{
  await bull.close();await queue.disconnect();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
}
