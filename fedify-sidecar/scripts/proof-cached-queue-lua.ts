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
 console.log(JSON.stringify({ok:true,coldCacheFallback:true,results}));
}finally{if(client.isOpen){await client.del(keys).catch(()=>undefined);await client.quit().catch(()=>undefined)}}
