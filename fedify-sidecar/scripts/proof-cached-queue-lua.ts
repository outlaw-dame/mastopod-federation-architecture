import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { cachedQueueLua } from "../src/queue/cached-queue-lua.js";
import { OUTBOX_INTENT_PROMOTION_LUA } from "../src/delivery/outbox-intent-delay-scheduler.js";
import { OUTBOUND_PROMOTION_LUA } from "../src/queue/sidecar-redis-queue.js";
if(process.env.CI!=="true"||process.env.REDIS_URL!=="redis://127.0.0.1:6379") throw Error("Disposable CI only");
const client=createClient({url:process.env.REDIS_URL});
client.on("error",()=>undefined);
const prefix="proof:cached-lua:"+randomUUID();
const keys=[prefix+":schedule",prefix+":payload",prefix+":ready",prefix+":dlq"];
const args=["1","100","1000","1000"];
const net=async()=>Number(/^total_net_input_bytes:(\d+)/m.exec(await client.info("stats"))?.[1]??NaN);
const samples=1000;
const results=[];

type PromotionKind = "outbox" | "outbound";

// Exercise the same production scripts with due, future and already-pending
// work. Use fresh fixture keys for every arm; never flush the server cache.
async function activeArm(kind: PromotionKind, script: string, mode: "false" | "true") {
 const stem=prefix+":active:"+randomUUID();
 const k=[stem+":schedule",stem+":payload",stem+":ready",stem+":dlq"];
 const scriptKeys=kind==="outbox"?k:k.slice(0,3);
 const group="proof-workers",consumer="proof-worker";
 const ready=k[2]!;
 const run=cachedQueueLua(script);
 const counts:number[]=[],rows:Array<Record<string,string>>=[];
 const due=23,future=3,capacity=10,batch=7,now=200;
 let promotionMs=0,promotionInputBytes=0;
 const logicalId=(i:number)=>"fixture-"+String(i).padStart(2,"0");
 const pendingCount=async()=> {
   const reply=await client.sendCommand(["XPENDING",ready,group]);
   assert(Array.isArray(reply));
   return Number(reply[0]);
 };
 const promote=async(at:number,expected:number)=>{
   const before=await net(),start=performance.now();
   const count=await run(client,{keys:scriptKeys,arguments:[String(at),String(batch),String(capacity),"100"]});
   promotionMs+=performance.now()-start;
   promotionInputBytes+=(await net())-before;
   assert.equal(count,expected);
   counts.push(Number(count));
 };
 const drain=async(expected:number,alreadyPending=0)=>{
   const records=await client.xRange(ready,"-","+");
   assert.equal(records.length,expected);
   // Read before acknowledging: only disposable, already-admitted fixture
   // entries may be deleted. Assert the PEL matches exactly.
   await client.sendCommand(["XREADGROUP","GROUP",group,consumer,"COUNT",String(capacity),"STREAMS",ready,">"]);
   assert.equal(await pendingCount(),expected);
   const entries=records.filter(r=>r.message["fixtureSentinel"]!=="1");
   assert.equal(entries.length,expected-alreadyPending);
   rows.push(...entries.map(r=>r.message));
   const ids=records.map(r=>r.id);
   if(ids.length){
     assert.equal(await client.xAck(ready,group,ids),expected);
     assert.equal(await client.xDel(ready,ids),expected);
   }
   assert.equal(await pendingCount(),0);
 };
 try {
   process.env.QUEUE_CACHED_LUA=mode;
   await client.xAdd(ready,"*",{fixtureSentinel:"1"});
   await client.xGroupCreate(ready,group,"0");
   await client.sendCommand(["XREADGROUP","GROUP",group,consumer,"COUNT","1","STREAMS",ready,">"]);
   assert.equal(await pendingCount(),1);
   const seed=client.multi();
   for(let i=0;i<due+future;i++){
     const id=logicalId(i),score=i<due?100+i:300+i;
     const common={
       activityId:"https://fixture.invalid/activities/"+id,
       actorUri:"https://fixture.invalid/users/alice",
       activity:JSON.stringify({type:"Create",id:"https://fixture.invalid/activities/"+id}),
       attempt:2,maxAttempts:8,notBeforeMs:score,lastError:"fixture transient",
       meta:{visibility:"public",apdmFirstQueuedAtMs:1}
     };
     const payload=kind==="outbox"
       ? {...common,intentId:id,targets:["https://remote.invalid/inbox"],createdAt:1}
       : {...common,jobId:id,targetInbox:"https://remote.invalid/inbox",targetDomain:"remote.invalid",deferCount:1};
     seed.hSet(k[1]!,id,JSON.stringify(payload));
     seed.zAdd(k[0]!,{score,value:id});
   }
   await seed.exec();
   await promote(now,7);
   await promote(now,2);
   await promote(now,0);
   assert.equal(await pendingCount(),1,"promotion changed the existing PEL");
   assert.equal(await client.zCard(k[0]!),due+future-9,"full ready stream lost scheduled work");
   assert.equal(await client.hLen(k[1]!),due+future-9);
   await drain(10,1);
   await promote(now,7);
   await promote(now,3);
   await promote(now,0);
   await drain(10);
   await promote(now,4);
   await promote(now,0);
   await drain(4);
   assert.equal(await client.zCard(k[0]!),future,"future jobs were promoted or lost early");
   assert.equal(await client.hLen(k[1]!),future);
   await promote(400,3);
   await drain(3);
   await promote(400,0);
   assert.equal(await client.zCard(k[0]!),0);
   assert.equal(await client.hLen(k[1]!),0);
   assert.equal(await client.xLen(k[3]!),0);
   const idField=kind==="outbox"?"intentId":"jobId";
   assert.deepEqual(rows.map(r=>r[idField]),Array.from({length:due+future},(_,i)=>logicalId(i)));
   for(const [i,row] of rows.entries()){
     assert.equal(row["attempt"],"2");
     assert.equal(row["maxAttempts"],"8");
     assert.equal(row["notBeforeMs"],String(i<due?100+i:300+i));
     assert.equal(row["lastError"],"fixture transient");
     assert.deepEqual(JSON.parse(row["meta"]!),{visibility:"public",apdmFirstQueuedAtMs:1});
   }
   assert(Number.isFinite(promotionInputBytes)&&promotionInputBytes>0);
   return {mode,counts,rows,promotionInputBytes,promotionMs};
 }finally{
   await client.del(k);
 }
}

try{
 await client.connect();
 // Unique script guarantees a first-use miss without flushing any cache.
 process.env.QUEUE_CACHED_LUA="true";
 const cold=cachedQueueLua("return 7 -- "+randomUUID());
 assert.equal(await cold(client,{keys:[],arguments:[]}),7);
 assert.equal(await cold(client,{keys:[],arguments:[]}),7);
 for(const [name,script,scriptKeys] of [
   ["outbox",OUTBOX_INTENT_PROMOTION_LUA,keys],
   ["outbound",OUTBOUND_PROMOTION_LUA,keys.slice(0,3)]
 ] as const){
   const run=cachedQueueLua(script);
   await client.eval(script,{keys:scriptKeys,arguments:args});
   const measure=async(mode:string)=>{
     process.env.QUEUE_CACHED_LUA=mode;
     const before=await net(),start=performance.now();
     for(let i=0;i<samples;i++) assert.equal(await run(client,{keys:scriptKeys,arguments:args}),0);
     const ms=performance.now()-start,bytes=await net()-before;
     assert(Number.isFinite(bytes)&&bytes>0);
     return {mode,bytes,ms};
   };
   const first=await measure("false"),second=await measure("true");
   const third=await measure("true"),fourth=await measure("false");
   const baseline=(first.bytes+fourth.bytes)/2,cached=(second.bytes+third.bytes)/2;
   assert(cached<baseline*.3,"cached script transport did not reduce input bytes at least 70%");
   results.push({name,samplesPerArm:samples,baselineBytes:baseline,cachedBytes:cached,reduction:1-cached/baseline,arms:[first,second,third,fourth]});
 }
 assert.equal(await client.exists(keys),0,"idle promotion mutated fixture state");
 const active=[];
 for(const [kind,script] of [["outbox",OUTBOX_INTENT_PROMOTION_LUA],["outbound",OUTBOUND_PROMOTION_LUA]] as const){
   const baseline=await activeArm(kind,script,"false");
   const cached=await activeArm(kind,script,"true");
   assert.deepEqual(cached.counts,baseline.counts);
   assert.deepEqual(cached.rows,baseline.rows,"cached promotion changed delivered fields");
   active.push({kind,promoted:baseline.rows.length,promotionCalls:baseline.counts.length,baselineInputBytes:baseline.promotionInputBytes,cachedInputBytes:cached.promotionInputBytes,baselineMs:baseline.promotionMs,cachedMs:cached.promotionMs,semanticEquivalence:true});
 }
 console.log(JSON.stringify({ok:true,coldCacheFallback:true,results,active}));
}finally{if(client.isOpen){await client.del(keys).catch(()=>undefined);await client.quit().catch(()=>undefined)}}
