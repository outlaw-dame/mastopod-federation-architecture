/** Disposable hosted TLS proof; never a production route or signer. */
import assert from "node:assert/strict";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import Fastify from "fastify";
import { generateCryptoKeyPair, preloadedContexts } from "@fedify/fedify";
import { Multikey } from "@fedify/fedify/vocab";
import stable from "fast-json-stable-stringify";
import { base58btc } from "multiformats/bases/base58";
import { RemoteFetchService } from "./RemoteFetchService.js";
import { registerRemoteFetchRoute } from "./routes.js";
import { verifyPublishedManagedOriginalCreate, type PublishedManagedCreateScope } from "../delivery/managed-original-create-proof.js";

assert.equal(process.env["CI"],"true");
assert.equal(process.env["NODE_ENV"],"development");
assert.equal(process.env["AP_INTEROP_ENABLE_MEDIA_FIXTURES"],"true");
assert.equal(process.env["APDM_INTEROP_PRIVATE_HOSTS"],"managed-assertion.test");
const bind=process.env["MANAGED_ASSERTION_PRIVATE_IP"];
assert.ok(bind&&/^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u.test(bind));
const certificate=process.env["MANAGED_ASSERTION_CERT"],privateKey=process.env["MANAGED_ASSERTION_KEY"];
assert.ok(certificate&&privateKey&&process.env["NODE_EXTRA_CA_CERTS"]);
const origin="https://managed-assertion.test:18443", actor=origin+"/users/bob",keyUri=origin+"/keys/current#assertion";
const owner="https://owner.example/alice",root=owner+"/posts/root";
const scope:PublishedManagedCreateScope={version:"published-managed-v2",ownerUri:owner,rootUri:root,rootCreateUri:owner+"/activities/root",
  historyUri:root+"/context/managed-history",parentUri:root,authorUri:actor,activityUri:actor+"/activities/reply",objectUri:actor+"/posts/reply",
  epoch:"1".repeat(64),rootRawSha:"2".repeat(64),audienceMode:"public-followers",followersUri:owner+"/followers"};
const AS="https://www.w3.org/ns/activitystreams",DI="https://w3id.org/security/data-integrity/v2",PUBLIC=AS+"#Public";
const context=async(url:string)=>{
  const document=(preloadedContexts as Record<string,unknown>)[url];
  if(!document)throw Error("Unknown fixture context");
  return {documentUrl:url,contextUrl:null,document};
};
const pair=await generateCryptoKeyPair("Ed25519");
const keyDocument=await new Multikey({id:new URL(keyUri),controller:new URL(actor),publicKey:pair.publicKey}).toJsonLd({contextLoader:context});
const actorDocument={"@context":[AS,"https://w3id.org/security/v1","https://w3id.org/security/multikey/v1",
  {assertionMethod:{"@id":"https://w3id.org/security#assertionMethod","@type":"@id"}}],type:"Person",id:actor,assertionMethod:[keyUri]};
let current:unknown=actorDocument,redirect=false;
const hits:string[]=[];
const peer=createServer({key:await readFile(privateKey),cert:await readFile(certificate)},(req,res)=>{
  hits.push(req.url??"");
  if(req.url==="/users/bob"&&redirect){res.statusCode=302;res.setHeader("location","/elsewhere");res.end();return;}
  const node=req.url==="/users/bob"?current:req.url==="/keys/current"?keyDocument:null;
  if(!node){res.statusCode=404;res.end();return;}
  res.setHeader("content-type","application/activity+json");res.end(JSON.stringify(node,null,2));
});
const cache=new Map<string,string>();
let cacheReads=0,cacheWrites=0;
const service=new RemoteFetchService({sign:async()=>null,isDomainBlocked:async()=>false,checkDomainRateLimit:async()=>true,
  instanceActorUri:owner,userAgent:"managed-disposable-tls-proof",cache:{
    get:async key=>{cacheReads++;return cache.get(key)??null;},
    set:async(key,value)=>{cacheWrites++;cache.set(key,value);}
  }});
// Use current default DNS-pinned egress and existing internal route. Public
// identity docs use the incumbent unsigned fallback (no new signer or owner keys).
const app=Fastify();const token=crypto.randomUUID();
registerRemoteFetchRoute(app,{service,token,localActorOrigins:[],enableManagedAssertionRead:true});
try{
  await new Promise<void>((resolve,reject)=>{peer.once("error",reject);peer.listen(18443,bind,resolve);});
  await app.listen({host:"127.0.0.1",port:0});
  const endpoint="http://127.0.0.1:"+(app.server.address() as AddressInfo).port+"/internal/ap/fetch";
  const fetchFresh=async(url:string)=>{
    if(url!==actor&&url!==keyUri.split("#")[0])return null;
    const selector={actorUri:actor,verificationMethodUri:url===actor?null:keyUri};
    const r=await fetch(endpoint,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      body:JSON.stringify({url,accept:"application/activity+json",managedAssertionRead:selector}),signal:AbortSignal.timeout(12000)});
    if(!r.ok)return null;
    const result=await r.json() as Record<string,unknown>;
    assert.equal(result["cached"],false);assert.equal(result["finalUrl"],url);assert.deepEqual(result["managedAssertionRead"],selector);
    const body=result["body"];
    if(!body||typeof body!=="object"||Array.isArray(body))return null;
    return {resolvedUrl:url,document:body as Record<string,unknown>};
  };
  assert.ok((await service.fetch({url:actor})).ok);
  assert.ok((await service.fetch({url:keyUri.split("#")[0]!})).ok);
  const warmed=[...cache.entries()],reads=cacheReads,writes=cacheWrites;
  const document={"@context":[AS,DI],id:scope.activityUri,type:"Create",actor,context:scope.historyUri,to:PUBLIC,cc:scope.followersUri,
    object:{id:scope.objectUri,type:"Note",attributedTo:actor,inReplyTo:root,to:PUBLIC,cc:scope.followersUri,content:"Disposable JCS reply"}};
  const options={"@context":[AS,DI],type:"DataIntegrityProof",cryptosuite:"eddsa-jcs-2022",proofPurpose:"assertionMethod",
    verificationMethod:keyUri,created:"2026-01-01T00:00:00Z"};
  const hash=(v:unknown)=>createHash("sha256").update(stable(v)).digest();
  const signature=await crypto.subtle.sign("Ed25519",pair.privateKey,Buffer.concat([hash(options),hash(document)]));
  const rawBody=JSON.stringify({...document,proof:{...options,proofValue:base58btc.encode(new Uint8Array(signature))}});
  const input={rawBody,normalizedBody:rawBody,transportActorUri:actor,scope};
  const evidence=await verifyPublishedManagedOriginalCreate(input,fetchFresh);
  assert.ok(evidence);assert.equal(evidence.verificationMethod,keyUri);
  assert.equal(evidence.originalDigest,createHash("sha256").update(rawBody).digest("hex"));
  current={...actorDocument,assertionMethod:[]};
  assert.equal(await verifyPublishedManagedOriginalCreate(input,fetchFresh),null);
  assert.deepEqual([...cache.entries()],warmed);assert.equal(cacheReads,reads);assert.equal(cacheWrites,writes);
  redirect=true;const before=hits.length;
  assert.equal(await fetchFresh(actor),null);assert.deepEqual(hits.slice(before),["/users/bob"]);
  assert.ok(hits.includes("/keys/current"));
  assert.deepEqual(await service.fetchManagedAssertionDocument({actorUri:"https://127.0.0.1:18443/users/bob"}),{ok:false,status:403,reason:"unsafe-target"});
  console.log("ok genuine trusted HTTPS/DNS-pinned exact actor+key read over existing authenticated internal route, independent Ed25519 JCS, warm-cache withdrawal and redirect/unsafe-target denial");
}finally{
  await app.close();
  peer.closeAllConnections();await new Promise<void>(resolve=>peer.close(()=>resolve()));
}
