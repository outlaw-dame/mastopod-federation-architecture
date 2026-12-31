/**
 * Explicit disposable native Node proof; no production caller, routes, store
 * or signer changes. Run against an isolated Valkey binary using an AOF
 * directory and random loopback port. The managed URI here is a hypothetical
 * distinct collection, not the current f228 history or any deployed scope.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { generateCryptoKeyPair, preloadedContexts, signObject, verifyObject } from "@fedify/fedify";
import { Add, Create, Multikey, OrderedCollection, Remove } from "@fedify/fedify/vocab";
import stable from "fast-json-stable-stringify";
import { base58btc } from "multiformats/bases/base58";
import { createClient } from "redis";
import { COMPLETED_DELIVERY_CUTOVER_SENTINEL_KEY } from "../outbound-delivery-claims.js";
import { RedisStreamsQueue, createInboundEnvelope, createOutboxIntent, type OutboundJob } from "../../queue/sidecar-redis-queue.js";

type Json=Record<string,unknown>;
const AS="https://www.w3.org/ns/activitystreams",DI="https://w3id.org/security/data-integrity/v2",PUBLIC=AS+"#Public";
const owner="https://owner.example/alice",author="https://remote.example/bob",root=owner+"/posts/root";
const oldF228History=root+"/context/history",managed=root+"/context/managed-history";
const remoteKey=author+"#author-key",ownerKey=owner+"#owner-key";
const activity=author+"/activities/reply", note=author+"/posts/reply", epoch="1".repeat(64);
const target={id:managed,type:"OrderedCollection",attributedTo:owner};
const sha=(v:unknown)=>createHash("sha256").update(stable(v)).digest();
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const addId=owner+"/activities/managed-add-"+digest(JSON.stringify([owner,managed,activity]));
const removeId=owner+"/activities/managed-remove-"+digest(JSON.stringify([owner,managed,activity,epoch]));
const intentId=digest(JSON.stringify(["managed-add",owner,managed,activity]));
const destination="https://reader.example/inbox";
const ctx=async(url:string)=>{
  const document=(preloadedContexts as Record<string,unknown>)[url];
  if(!document) throw Error("Unexpected context");
  return {documentUrl:url,contextUrl:null,document};
};
async function actorDoc(id:string,method:string,pair:CryptoKeyPair) {
  const key=await new Multikey({id:new URL(method),controller:new URL(id),publicKey:pair.publicKey}).toJsonLd({contextLoader:ctx}) as Json;
  const {"@context":_context,...assertion}=key;void _context;
  return {"@context":[AS,"https://w3id.org/security/v1","https://w3id.org/security/multikey/v1",
    {assertionMethod:{"@id":"https://w3id.org/security#assertionMethod","@type":"@id"}}],type:"Person",id,assertionMethod:[assertion]};
}
// Test-only independent standards-based raw-map signing, never a runtime signer.
async function signedRaw(document:Json,method:string,pair:CryptoKeyPair):Promise<Json> {
  const options={"@context":document["@context"],type:"DataIntegrityProof",cryptosuite:"eddsa-jcs-2022",
    proofPurpose:"assertionMethod",verificationMethod:method,created:"2026-01-01T00:00:00Z"};
  const signature=await crypto.subtle.sign("Ed25519",pair.privateKey,Buffer.concat([sha(options),sha(document)]));
  return {...document,proof:{...options,proofValue:base58btc.encode(new Uint8Array(signature))}};
}
async function verifiesExact(map:Json,pair:CryptoKeyPair,method:string):Promise<boolean> {
  const {proof,...document}=map;
  if(!proof||typeof proof!=="object"||Array.isArray(proof))return false;
  const {proofValue,...options}=proof as Json;
  if(typeof proofValue!=="string"||options["verificationMethod"]!==method||!isContextEqual(options["@context"],document["@context"]))return false;
  return crypto.subtle.verify("Ed25519",pair.publicKey,new Uint8Array(base58btc.decode(proofValue)),Buffer.concat([sha(options),sha(document)]));
}
const isContextEqual=(a:unknown,b:unknown)=>stable(a)===stable(b);
function exactTarget(value:unknown) { return stable(value)===stable(target); }
function singlePublic(value:unknown) {
  const addresses=Array.isArray(value)?value:[value];
  return addresses.length===1&&typeof addresses[0]==="string"&&[PUBLIC,"as:Public","Public"].includes(addresses[0]);
}
function isOwnerAdd(map:Json) {
  const inner=map["object"] as Json,post=inner?.["object"] as Json;
  return map["type"]==="Add"&&map["actor"]===owner&&map["id"]===addId&&map["to"]===PUBLIC&&exactTarget(map["target"])&&
    inner?.["id"]===activity&&inner["actor"]===author&&inner["context"]===managed&&inner["type"]==="Create"&&
    post?.["id"]===note&&post["inReplyTo"]===root&&post["attributedTo"]===author&&singlePublic(inner["to"])&&singlePublic(post["to"])&&
    ["cc","bto","bcc","audience"].every(name=>inner[name]===undefined&&post[name]===undefined);
}
function isOwnerRemove(map:Json) {
  return map["type"]==="Remove"&&map["id"]===removeId&&map["actor"]===owner&&map["object"]===note&&
    map["context"]===managed&&exactTarget(map["target"])&&map["to"]===PUBLIC;
}
async function fixture() {
  const remotePair=await generateCryptoKeyPair("Ed25519"),ownerPair=await generateCryptoKeyPair("Ed25519");
  const remoteActor=await actorDoc(author,remoteKey,remotePair),ownerActor=await actorDoc(owner,ownerKey,ownerPair);
  const loader=async(url:string)=>{
    const id=url.split("#")[0];
    if(id===author)return {documentUrl:author,contextUrl:null,document:remoteActor};
    if(id===owner)return {documentUrl:owner,contextUrl:null,document:ownerActor};
    return ctx(url);
  };
  const inner=await signedRaw({"@context":[AS,DI],id:activity,type:"Create",actor:author,context:managed,to:"as:Public",
    object:{id:note,type:"Note",attributedTo:author,inReplyTo:root,to:"as:Public",content:"Exact disposable nested reply"}},remoteKey,remotePair);
  const base={"@context":[AS,DI],id:addId,type:"Add",actor:owner,target,object:inner,to:PUBLIC};
  const wrapper=await signedRaw(base,ownerKey,ownerPair);
  const remove=await signedRaw({"@context":[AS,DI],id:removeId,type:"Remove",actor:owner,target,context:managed,object:note,to:PUBLIC},ownerKey,ownerPair);
  const verifyWrapper=async(map:Json)=>{
    return isOwnerAdd(map)&&await verifiesExact(map,ownerPair,ownerKey)&&
      await verifiesExact(map["object"] as Json,remotePair,remoteKey)&&
      !!await verifyObject(Add,map,{contextLoader:ctx,documentLoader:loader})&&
      !!await verifyObject(Create,map["object"] as Json,{contextLoader:ctx,documentLoader:loader});
  };
  return {inner,base,wrapper,remove,loader,remotePair,ownerPair,verifyWrapper};
}

test("actual pinned serializer: exact raw nested Add survives parse/serialization; typed reconstruction or native outer signObject destroys inner JCS",async()=>{
  const f=await fixture();
  assert.notEqual(managed,oldF228History);
  assert.ok(await f.verifyWrapper(f.wrapper));
  const parser=await Add.fromJsonLd(f.wrapper,{contextLoader:ctx,documentLoader:f.loader});
  const parsed=await parser.toJsonLd({contextLoader:ctx}) as Json;
  assert.equal(stable(parsed),stable(f.wrapper));
  assert.ok(await f.verifyWrapper(parsed));
  assert.deepEqual(parsed["target"],target);
  const verified=await verifyObject(Create,f.inner,{contextLoader:ctx,documentLoader:f.loader});
  assert.ok(verified);
  const rebuilt=new Add({id:new URL(addId),actor:new URL(owner),target:new OrderedCollection({id:new URL(managed),attribution:new URL(owner)}),
    object:verified,to:new URL(PUBLIC)});
  const normalized=await rebuilt.toJsonLd({contextLoader:ctx}) as Json;
  assert.notEqual(stable(normalized["object"]),stable(f.inner));
  assert.equal(await verifiesExact(normalized["object"] as Json,f.remotePair,remoteKey),false);
  const untouched=await Add.fromJsonLd(f.base,{contextLoader:ctx,documentLoader:f.loader});
  const nativeOuter=await signObject(untouched,f.ownerPair.privateKey,new URL(ownerKey),{contextLoader:ctx,documentLoader:f.loader});
  const nativeMap=await nativeOuter.toJsonLd({contextLoader:ctx}) as Json;
  assert.ok(await verifyObject(Add,nativeMap,{contextLoader:ctx,documentLoader:f.loader}));
  assert.equal(await verifiesExact(nativeMap["object"] as Json,f.remotePair,remoteKey),false);
  assert.equal(await f.verifyWrapper(nativeMap),false);
  const tampered={...f.wrapper,object:{...f.inner,object:{...(f.inner["object"] as Json),content:"Tampered reply"}}};
  assert.equal(await f.verifyWrapper(tampered),false);
  const changedTarget={...f.wrapper,target:{...target,id:oldF228History}};
  assert.equal(await f.verifyWrapper(changedTarget),false);
  assert.equal(await f.verifyWrapper({...f.wrapper,target:{...target,attributedTo:author}}),false);
  assert.equal(await f.verifyWrapper({...f.wrapper,actor:author}),false);
  // Even a genuine new owner proof cannot bless a foreign/tampered inner Create.
  const rewrapped=await signedRaw({...f.base,object:tampered["object"]},ownerKey,f.ownerPair);
  assert.ok(await verifiesExact(rewrapped,f.ownerPair,ownerKey));
  assert.equal(await f.verifyWrapper(rewrapped),false);
  const wrongScopeInner={...f.inner};delete wrongScopeInner["proof"];
  for(const wrong of [
    {...wrongScopeInner,context:oldF228History},
    {...wrongScopeInner,object:{...(wrongScopeInner["object"] as Json),inReplyTo:root+"/wrong"}},
    {...wrongScopeInner,to:"https://remote.example/private",object:{...(wrongScopeInner["object"] as Json),to:"https://remote.example/private"}}
  ]){
    const wrongSigned=await signedRaw(wrong,remoteKey,f.remotePair);
    const wrongWrapper=await signedRaw({...f.base,object:wrongSigned},ownerKey,f.ownerPair);
    assert.ok(await verifiesExact(wrongSigned,f.remotePair,remoteKey));
    assert.ok(await verifiesExact(wrongWrapper,f.ownerPair,ownerKey));
    assert.equal(await f.verifyWrapper(wrongWrapper),false);
  }
  const wrongOwnerTarget=await signedRaw({...f.base,target:{...target,id:oldF228History}},ownerKey,f.ownerPair);
  assert.ok(await verifiesExact(wrongOwnerTarget,f.ownerPair,ownerKey));
  assert.equal(await f.verifyWrapper(wrongOwnerTarget),false);
  // The local moderation extension is a scoped Remove, not a global Delete.
  assert.ok(isOwnerRemove(f.remove));
  assert.ok(await verifiesExact(f.remove,f.ownerPair,ownerKey));
  assert.ok(await verifyObject(Remove,f.remove,{contextLoader:ctx,documentLoader:f.loader}));
  assert.equal(isOwnerRemove({...f.remove,type:"Delete"}),false);
  assert.equal(isOwnerRemove({...f.remove,target:{...target,id:oldF228History}}),false);
  assert.equal(isOwnerRemove({...f.remove,actor:author}),false);
  assert.equal(isOwnerRemove({...f.remove,object:root}),false);
  assert.ok(await verifiesExact(f.inner,f.remotePair,remoteKey)); // original remote object never deleted/mutated.
});

async function randomPort():Promise<number>{
  const listener=createServer();await new Promise<void>(resolve=>{listener.listen(0,"127.0.0.1",resolve);});
  const port=(listener.address() as AddressInfo).port;await new Promise<void>(resolve=>{listener.close(()=>resolve());});return port;
}
async function startValkey(binary:string,dir:string,port:number):Promise<ChildProcess>{
  const process=spawn(binary,["--bind","127.0.0.1","--port",String(port),"--protected-mode","yes","--appendonly","yes",
    "--appendfsync","always","--save","","--dir",dir,"--loglevel","notice","--daemonize","no"],{stdio:["ignore","pipe","pipe"]});
  try{
    await new Promise<void>((resolve,reject)=>{
      let readyText="";
      const timeout=setTimeout(()=>reject(Error("Disposable Valkey startup timeout")),10000);
      const done=()=>{clearTimeout(timeout);resolve();};
      process.once("error",error=>{clearTimeout(timeout);reject(error);});
      process.once("exit",(code)=>{clearTimeout(timeout);reject(Error("Valkey exited before ready: "+code));});
      process.stdout?.on("data",buffer=>{
        readyText=(readyText+String(buffer)).slice(-2048);
        if(readyText.includes("Ready to accept connections"))done();
      });
      process.stderr?.resume();
    });
    return process;
  }catch(error){await kill(process);throw error;}
}
async function kill(process:ChildProcess){if(process.exitCode!==null||process.signalCode!==null)return;const exited=once(process,"exit");process.kill("SIGKILL");await exited;}
function actualQueue(url:string,consumerId:string) {
  return new RedisStreamsQueue({redisUrl:url,consumerId,consumerGroup:"managed-fixture",
    blockTimeoutMs:100,claimIdleTimeMs:1,readBatchCount:1,claimBatchCount:1,maxStreamLength:20,
    payloadCompression:{writeEnabled:true,minBytes:1,brotliQuality:4}});
}
function outJob(body:string,id:string):OutboundJob {
  return {jobId:digest(JSON.stringify([id,destination])),activityId:id,actorUri:owner,activity:body,targetInbox:destination,
    targetDomain:"reader.example",attempt:0,maxAttempts:8,notBeforeMs:0};
}
async function take<T>(queue:RedisStreamsQueue,iter:AsyncIterable<T>,timeoutMs=5000):Promise<T>{
  const iterator=iter[Symbol.asyncIterator]();
  let timer:ReturnType<typeof setTimeout>|undefined,timedOut=false;
  try{
    const item=await Promise.race([iterator.next(),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>{timedOut=true;reject(Error("Queue proof read timeout"));},timeoutMs);
    })]);
    assert.equal(item.done,false);return item.value!;
  }finally{
    if(timer)clearTimeout(timer);
    // A pending async generator next() polls until the queue disconnects.
    // Returning first would queue behind that next() and hang this fixture.
    if(timedOut)await queue.disconnect();
    await iterator.return?.();
  }
}

test("actual Valkey AOF crashes/restarts: stable owner Add intent/outbound raw wrapper and nested exact proof; ACK follows durable handoff, Remove scoped independently",{timeout:30000},async()=>{
  const binary=process.env["MANAGED_FIXTURE_VALKEY_SERVER"];
  assert.ok(binary,"Supply the disposable actual Valkey server binary; never substitute a mock");
  const dir=await mkdtemp(join(tmpdir(),"managed-add-aof-")),port=await randomPort(),url="redis://127.0.0.1:"+port;
  let broker:ChildProcess|undefined,queue:RedisStreamsQueue|undefined,inspector:ReturnType<typeof createClient>|undefined;
  const oldCutover=process.env["APDM_COMPLETION_MARKER_V2_CUTOVER"];
  const oldNodeEnv=process.env["NODE_ENV"];
  try{
    // This fixture owns a brand-new mkdtemp Valkey directory, never an existing
    // deployment. Exercise the real first-start declaration and persisted fence.
    process.env["NODE_ENV"]="production";
    process.env["APDM_COMPLETION_MARKER_V2_CUTOVER"]="fresh";
    const f=await fixture(),rawInner=JSON.stringify(f.inner),rawWrapper=JSON.stringify(f.wrapper),rawRemove=JSON.stringify(f.remove);
    broker=await startValkey(binary,dir,port);
    const connect=async(consumer:string)=>{
      queue=actualQueue(url,consumer);await queue.connect();
      inspector=createClient({url});await inspector.connect();
      assert.equal(await inspector.exists(COMPLETED_DELIVERY_CUTOVER_SENTINEL_KEY),1);
    };
    const restart=async(consumer:string)=>{
      await queue!.disconnect();await inspector!.quit();await kill(broker!);
      broker=await startValkey(binary,dir,port);await connect(consumer);
    };
    await connect("first");
    delete process.env["APDM_COMPLETION_MARKER_V2_CUTOVER"]; // later restarts must use durable sentinel.
    const inbound=createInboundEnvelope({method:"POST",path:"/users/alice/inbox",body:rawInner,headers:{},remoteIp:"127.0.0.1",
      verification:{source:"sidecar-native",actorUri:author,verifiedAt:Date.now()}});
    await queue!.enqueueInbound(inbound);
    const received=await take(queue!,queue!.consumeInbound());
    assert.equal(received.envelope.body,rawInner);
    // A local membership-only observation/aborted attempt is not a durable Add.
    assert.equal(await inspector!.xLen("ap:queue:inbound:v1"),1);
    assert.equal(await inspector!.xLen("ap:queue:outbox-intent:v1"),0);
    await restart("after-aborted");
    const recovered=await take(queue!,queue!.consumeInbound());
    assert.equal(recovered.messageId,received.messageId);
    assert.equal(recovered.envelope.body,rawInner);
    const intent=createOutboxIntent({intentId,activityId:addId,actorUri:owner,activity:rawWrapper,
      targets:[{inboxUrl:destination,deliveryUrl:destination,targetDomain:"reader.example"}]});
    await queue!.enqueueOutboxIntent(intent);
    const pending=await take(queue!,queue!.consumeOutboxIntents());
    assert.equal(pending.intent.activity,rawWrapper);
    assert.ok(await f.verifyWrapper(JSON.parse(pending.intent.activity)));
    assert.equal(await inspector!.xLen("ap:queue:inbound:v1"),1);
    const stream=await inspector!.xRange("ap:queue:outbox-intent:v1","-","+");
    assert.equal(stream.length,1);
    assert.ok(stream[0]!.message["activity"]?.startsWith("apq1:br:"));
    assert.equal(stream[0]!.message["body"],undefined); // no second full witness body.
    await restart("after-intent");
    const current=await take(queue!,queue!.consumeOutboxIntents());
    assert.equal(current.messageId,pending.messageId);
    assert.equal(current.intent.intentId,intentId);assert.equal(current.intent.activityId,addId);
    assert.equal(current.intent.activity,rawWrapper);
    assert.ok(await f.verifyWrapper(JSON.parse(current.intent.activity)));
    const job=outJob(rawWrapper,addId);
    assert.deepEqual(await queue!.enqueueOutboundBatchForIntent(intentId,[job]),{enqueued:true,jobCount:1});
    assert.deepEqual(await queue!.enqueueOutboundBatchForIntent(intentId,[job]),{enqueued:false,jobCount:1});
    assert.equal(await inspector!.xLen("ap:queue:outbound:v1"),1);
    const state=await queue!.getOutboxIntentState(intentId);
    assert.ok(state.outboundEnqueuedAt);assert.equal(state.jobCount,1);
    // Existing durable outbox marker is present before we ACK original.
    await queue!.ack("inbound",recovered.messageId);
    await queue!.markOutboxIntentCompleted(intentId);
    await queue!.ack("outbox_intent",current.messageId);
    assert.equal(await inspector!.xLen("ap:queue:inbound:v1"),0);
    assert.equal(await inspector!.xLen("ap:queue:outbox-intent:v1"),0);
    const pendingOutbound=await take(queue!,queue!.consumeOutbound());
    assert.equal(pendingOutbound.job.activity,rawWrapper);
    await restart("after-outbound");
    assert.deepEqual(await queue!.enqueueOutboundBatchForIntent(intentId,[job]),{enqueued:false,jobCount:1});
    assert.equal((await queue!.getOutboxIntentState(intentId)).jobCount,1);
    const outbound=await take(queue!,queue!.consumeOutbound());
    assert.equal(outbound.messageId,pendingOutbound.messageId);
    assert.equal(outbound.job.activityId,addId);assert.equal(outbound.job.jobId,job.jobId);
    assert.equal(outbound.job.activity,rawWrapper);
    assert.equal(digest(outbound.job.activity),digest(rawWrapper));
    assert.ok(await f.verifyWrapper(JSON.parse(outbound.job.activity)));
    assert.equal(stable(JSON.parse(outbound.job.activity)["object"]),stable(f.inner));
    await queue!.ack("outbound",outbound.messageId);
    // Moderation Remove is a distinct owner-signed scoped event, not a
    // destructive global delete. No change to the original nested activity.
    const removeIntentId=digest(JSON.stringify(["managed-remove",owner,managed,activity,epoch]));
    const removeJob=outJob(rawRemove,removeId);
    assert.notEqual(removeJob.jobId,job.jobId);
    assert.deepEqual(await queue!.enqueueOutboundBatchForIntent(removeIntentId,[removeJob]),{enqueued:true,jobCount:1});
    assert.deepEqual(await queue!.enqueueOutboundBatchForIntent(removeIntentId,[removeJob]),{enqueued:false,jobCount:1});
    await restart("after-remove");
    const removal=await take(queue!,queue!.consumeOutbound());
    assert.equal(removal.job.activity,rawRemove);assert.equal(removal.job.activityId,removeId);
    const [addTime,addSeq]=outbound.messageId.split("-").map(BigInt);
    const [removeTime,removeSeq]=removal.messageId.split("-").map(BigInt);
    assert.ok(removeTime!>addTime!||(removeTime===addTime&&removeSeq!>addSeq!));
    const removalMap=JSON.parse(removal.job.activity) as Json;
    assert.ok(isOwnerRemove(removalMap));assert.ok(await verifiesExact(removalMap,f.ownerPair,ownerKey));
    assert.ok(await verifyObject(Remove,removalMap,{contextLoader:ctx,documentLoader:f.loader}));
    assert.ok(await verifiesExact(f.inner,f.remotePair,remoteKey));
    await queue!.ack("outbound",removal.messageId);
    assert.equal(await inspector!.xLen("ap:queue:outbound:v1"),0);
    // Actual empty stream with next() actively polling: timeout must stop
    // the consumer before returning the generator and remain bounded.
    assert.equal(await inspector!.xLen("ap:queue:inbound:v1"),0);
    const emptySince=performance.now();
    await assert.rejects(take(queue!,queue!.consumeInbound(),200),/Queue proof read timeout/);
    assert.ok(performance.now()-emptySince<3000,"empty stream timeout and consumer cleanup must be bounded");
    assert.equal(await inspector!.ping(),"PONG");
    console.log("ok actual empty-stream timeout cancels polling consumer before iterator cleanup");
    // Actual chronology within this fixture's single outbox group; not a
    // deployed provider managed OrderedCollection or origin deletion.
  }finally{
    if(oldCutover===undefined)delete process.env["APDM_COMPLETION_MARKER_V2_CUTOVER"];
    else process.env["APDM_COMPLETION_MARKER_V2_CUTOVER"]=oldCutover;
    if(oldNodeEnv===undefined)delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"]=oldNodeEnv;
    await queue?.disconnect().catch(()=>undefined);await inspector?.quit().catch(()=>undefined);
    if(broker)await kill(broker);await rm(dir,{recursive:true,force:true});
  }
});
