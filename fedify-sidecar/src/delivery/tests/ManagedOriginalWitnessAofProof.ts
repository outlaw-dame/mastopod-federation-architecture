/** Actual disposable existing Valkey envelope AOF/replacement proof. Run
 * prepare and verify in separate processes around actual broker replacement.
 * No active managed receiver; ordinary worker must quarantine candidates. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile,writeFile } from "node:fs/promises";
import { generateCryptoKeyPair,preloadedContexts } from "@fedify/fedify";
import { Multikey } from "@fedify/fedify/vocab";
import stable from "fast-json-stable-stringify";
import { base58btc } from "multiformats/bases/base58";
import { createClient } from "redis";
import { CompressionTypes } from "kafkajs";
import { RedisStreamsQueue,createVerifiedInboundEnvelope,createInboundEnvelope,type InboundEnvelope } from "../../queue/sidecar-redis-queue.js";
import { InboundWorker } from "../inbound-worker.js";
import { RedPandaProducer } from "../../streams/redpanda-producer.js";
import { buildManagedOriginalWitness,reverifyManagedOriginalWitness,type ManagedOriginalWitness } from "../managed-original-witness.js";
import type { PublishedManagedCreateScope } from "../managed-original-create-proof.js";
assert.equal(process.env["MANAGED_WITNESS_FIXTURE"],"confirmed");
assert.equal(process.env["NODE_ENV"],"development");
const redisUrl=process.env["MANAGED_WITNESS_REDIS_URL"],file=process.env["MANAGED_WITNESS_EVIDENCE"];
assert.ok(redisUrl&&file&&new URL(redisUrl).hostname==="127.0.0.1");
const verifyOnly=process.argv.includes("verify");
const queue=new RedisStreamsQueue({redisUrl,consumerGroup:"managed-original-fixture",consumerId:verifyOnly?"replacement":"writer",
  claimIdleTimeMs:25,blockTimeoutMs:100,readBatchCount:1,claimBatchCount:1,maxStreamLength:20,maxDlqLength:20});
const client=createClient({url:redisUrl});
const stream="ap:queue:inbound:v1",dlq="ap:queue:dlq:inbound:v1";
const AS="https://www.w3.org/ns/activitystreams",DI="https://w3id.org/security/data-integrity/v2",PUBLIC=AS+"#Public";
const owner="https://local.example/alice",author="https://remote.example/bob",root=owner+"/posts/root",method=author+"#key";
const scope:PublishedManagedCreateScope={version:"published-managed-v2",ownerUri:owner,rootUri:root,rootCreateUri:owner+"/activities/root",
  historyUri:root+"/context/managed-history",parentUri:root,authorUri:author,activityUri:author+"/activities/reply",objectUri:author+"/posts/reply",
  epoch:"1".repeat(64),rootRawSha:"2".repeat(64),audienceMode:"public-followers",followersUri:owner+"/followers"};
const context=async(url:string)=>{
  const document=(preloadedContexts as Record<string,unknown>)[url];if(!document)throw Error("Unknown fixture context");
  return {documentUrl:url,contextUrl:null,document};
};
type Json=Record<string,unknown>;
interface Evidence {body:string;actorDoc:Json;envelope:InboundEnvelope;ordinary:InboundEnvelope;invalidId:string;witness:ManagedOriginalWitness}
const fetchActor=(doc:Json)=>async(url:string)=>url===author?{resolvedUrl:url,document:structuredClone(doc)}:null;
async function take<T>(input:AsyncIterable<T>):Promise<T>{
  const iter=input[Symbol.asyncIterator]();let timer:ReturnType<typeof setTimeout>|undefined,timedOut=false;
  try{
    const value=await Promise.race([iter.next(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;reject(Error("Managed queue read timeout"));},5000);})]);
    assert.equal(value.done,false);return value.value;
  }finally{if(timer)clearTimeout(timer);if(timedOut)await queue.disconnect();await iter.return?.();}
}
const digest=(v:unknown)=>createHash("sha256").update(stable(v)).digest();
try{
  await client.connect();await queue.connect();
  if(!verifyOnly){
    assert.equal(await client.xLen(stream),0);assert.equal(await client.xLen(dlq),0);
    const pair=await generateCryptoKeyPair("Ed25519");
    const publicDoc=await new Multikey({id:new URL(method),controller:new URL(author),publicKey:pair.publicKey}).toJsonLd({contextLoader:context}) as Json;
    const {"@context":_context,...key}=publicDoc;void _context;
    const actorDoc={"@context":[AS,"https://w3id.org/security/v1","https://w3id.org/security/multikey/v1",
      {assertionMethod:{"@id":"https://w3id.org/security#assertionMethod","@type":"@id"}}],id:author,type:"Person",assertionMethod:[key]};
    const doc={"@context":[AS,DI],id:scope.activityUri,type:"Create",actor:author,context:scope.historyUri,to:"as:Public",cc:scope.followersUri,
      object:{id:scope.objectUri,type:"Note",attributedTo:author,inReplyTo:root,to:"as:Public",cc:scope.followersUri,content:"Disposable witnessed reply"}};
    const options={"@context":[AS,DI],type:"DataIntegrityProof",cryptosuite:"eddsa-jcs-2022",proofPurpose:"assertionMethod",verificationMethod:method,created:"2026-01-01T00:00:00Z"};
    const signature=await crypto.subtle.sign("Ed25519",pair.privateKey,Buffer.concat([digest(options),digest(doc)]));
    const original={...doc,proof:{...options,proofValue:base58btc.encode(new Uint8Array(signature))}};
    const body=JSON.stringify(original),normalizedBody=JSON.stringify({...original,to:PUBLIC,object:{...original.object,to:PUBLIC}});
    const envelope=createVerifiedInboundEnvelope({path:"/users/alice/inbox",body,remoteIp:"127.0.0.1",verifiedActorUri:author});
    const witness=await buildManagedOriginalWitness({body,normalizedBody,scope,verification:envelope.verification},fetchActor(actorDoc));
    assert.ok(witness);
    await assert.rejects(queue.enqueueInbound({...envelope,managedOriginal:{...witness,originalDigest:"0".repeat(64)}}),/Invalid managed original candidate/u);
    await assert.rejects(queue.enqueueInbound({...envelope,headers:{"x-origin-reconciliation":"true"},managedOriginal:witness}),/Synthetic managed original candidate refused/u);
    assert.equal(await client.xLen(stream),0);
    await queue.enqueueInbound({...envelope,managedOriginal:witness});
    const retained=await client.xRange(stream,"-","+");
    assert.equal(retained.length,1);assert.equal(retained[0]?.message["body"],body);
    assert.equal(retained[0]?.message["managedOriginal"],JSON.stringify(witness));
    assert.equal(Object.hasOwn(retained[0]!.message,"normalizedBody"),false);
    assert.equal(Object.hasOwn(witness,"body"),false);assert.equal(Object.hasOwn(witness,"projection"),false);
    const pending=await take(queue.consumeInbound());assert.equal(pending.envelope.body,body);assert.deepEqual(pending.envelope.managedOriginal,witness);
    // Leave pending across replacement. Enqueue a genuine ordinary envelope
    // and inject one corrupt persisted candidate only into the disposable store.
    const ordinary=createInboundEnvelope({method:"POST",path:"/users/alice/inbox",headers:{},body:JSON.stringify({id:author+"/ordinary",actor:author,type:"Follow",object:owner}),remoteIp:"127.0.0.1"});
    await queue.enqueueInbound(ordinary);
    const invalidId="invalid-managed-fixture";
    await client.xAdd(stream,"*",{...retained[0]!.message,envelopeId:invalidId,managedOriginal:JSON.stringify({...witness,originalDigest:"0".repeat(64)})});
    await writeFile(file,JSON.stringify({body,actorDoc,envelope,ordinary,invalidId,witness}),{mode:0o600});
    assert.equal(await queue.getPendingCount("inbound"),1);assert.equal(await queue.getStreamLength("inbound"),3);
    console.log("ok actual existing queue stores one original body and exact managed witness metadata; rejects invalid/synthetic candidate, leaves genuine pending envelope for replacement");
  }else{
    const saved=JSON.parse(await readFile(file,"utf8")) as Evidence;
    let requests=0;
    const server=createServer((_req,res)=>{requests++;res.statusCode=500;res.end();});
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    const producer=new RedPandaProducer({brokers:["127.0.0.1:1"],clientId:"unused-managed-inbound-quarantine",connectionTimeout:1000,requestTimeout:1000,
      stream1Topic:"unused.stream1",stream2Topic:"unused.stream2",firehoseTopic:"unused.firehose",tombstoneTopic:"unused.tombstone",compressionType:CompressionTypes.None,batchSize:1,lingerMs:0});
    class FixtureWorker extends InboundWorker{
      run(id:string,envelope:InboundEnvelope){return this.processEnvelope(id,envelope);}
    }
    const worker=new FixtureWorker(queue,producer,{concurrency:1,activityPodsUrl:"http://127.0.0.1:"+(server.address() as AddressInfo).port,
      activityPodsToken:"fixture-only",requestTimeoutMs:1000,userAgent:"managed-proof",fedifyRuntimeIntegrationEnabled:false});
    try{
      const seen=new Set<string>();
      for(let n=0;n<3;n++){
        const {messageId,envelope}=await take(queue.consumeInbound());
        assert.equal(seen.has(envelope.envelopeId),false);seen.add(envelope.envelopeId);
        if(envelope.envelopeId===saved.envelope.envelopeId){
          assert.equal(envelope.body,saved.body);assert.deepEqual(envelope.managedOriginal,saved.witness);assert.deepEqual(envelope.verification,saved.envelope.verification);
          const candidate={witness:envelope.managedOriginal,body:envelope.body,verification:envelope.verification,currentScope:scope};
          assert.deepEqual(await reverifyManagedOriginalWitness(candidate,fetchActor(saved.actorDoc)),saved.witness);
          assert.equal(await reverifyManagedOriginalWitness({...candidate,currentScope:{...scope,epoch:"0".repeat(64)}},fetchActor(saved.actorDoc)),null);
          assert.equal(await reverifyManagedOriginalWitness({...candidate,currentScope:{...scope,rootRawSha:"0".repeat(64)}},fetchActor(saved.actorDoc)),null);
          assert.equal(await reverifyManagedOriginalWitness(candidate,fetchActor({...saved.actorDoc,assertionMethod:[]})),null);
          await worker.run(messageId,envelope);
        }else if(envelope.envelopeId===saved.ordinary.envelopeId){
          assert.equal(Object.hasOwn(envelope,"managedOriginal"),false);assert.equal(envelope.body,saved.ordinary.body);
          await queue.ack("inbound",messageId);
        }else{
          assert.equal(envelope.envelopeId,saved.invalidId);assert.equal(envelope.managedOriginal,null);assert.equal(envelope.verification,undefined);
          await worker.run(messageId,envelope);
        }
      }
      assert.equal(seen.size,3);assert.equal(requests,0);assert.equal(await queue.getPendingCount("inbound"),0);assert.equal(await queue.getStreamLength("inbound"),0);
      const blocked=await client.xRange(dlq,"-","+");
      assert.equal(blocked.length,2);
      assert.ok(blocked.every(row=>row.message["reason"]==="Managed original receiver not enabled"));
      assert.equal(await queue.getStreamLength("outbound"),0);
      console.log("ok actual Valkey AOF replacement recovers exact original/witness, independently reverifies current proof/epoch, strips invalid preverified metadata and actual worker quarantines both managed candidates; ordinary queue record unchanged, zero provider POST");
    }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
  }
}finally{await queue.disconnect();await client.quit();}
