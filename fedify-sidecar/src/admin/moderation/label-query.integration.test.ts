import {afterAll,beforeAll,describe,expect,it} from "vitest";
import { Redis } from "ioredis";
import {randomUUID,generateKeyPairSync,sign as cryptoSign} from "node:crypto";
import {createFencedLabelEmitter} from "./label-fenced-emitter.js";
import {K256_ORDER} from "./label-signature.js";
import {createAtLabelEmitter} from "./label-emitter.js";
import {projectLabelNegationPage,readIndexedLabelBackfill,readLabelNegationCheckpoint} from "./label-negation-index.js";
import {LabelReplaySession} from "./label-replay-session.js";
import {attachVerifiedLabelTransport,LABEL_SUBSCRIPTION_PATH} from "./label-stream-transport.js";
import {LabelProjectionCoordinator} from "./label-projection-coordinator.js";
import {createServer} from "node:http";
import {once} from "node:events";
import {WebSocket} from "ws";
import * as dagCbor from "@ipld/dag-cbor";
import {RedisModerationBridgeStore} from "./store.redis.js";
import {queryNativeLabels,queryPublicLabels} from "./label-query.js";
import {createIsolatedPublicLabelPublication} from "./isolated-public-label-publication.js";
import {publicLabelIdentity} from "./public-label-admission.js";
import {createRedisLabelDisclosureReader,createRedisLabelDisclosureWriter,type SubjectDisclosureState} from "./label-disclosure-authority.js";
const enabled=process.env["LABEL_QUERY_REDIS_INTEGRATION"]==="1";
describe.runIf(enabled)("native label query on real Valkey",()=>{
  const prefix="label-query-proof:"+randomUUID();
  let redis:Redis;
  beforeAll(async()=>{
    const url=process.env["REDIS_URL"];
    if(url!=="redis://127.0.0.1:6379")throw Error("Disposable loopback Valkey required");
    redis=new Redis(url,{lazyConnect:true,maxRetriesPerRequest:1,enableOfflineQueue:false,connectTimeout:3000});
    await redis.connect();
    await redis.ping();
  });
  afterAll(async()=>{
    if(!redis)return;
    try{
      await redis.del(...["label:seq","label:index","label:1","label:2","label:3",
        "label:by-subject:did:plc:alice","label:by-subject:did:plc:bob"].map(key=>prefix+":"+key));
    }finally{await redis.quit();}
  });
  it("atomically admits concurrent publishers and replays by sequence, not timestamp",async()=>{
    const p=prefix+":atomic",peer=redis.duplicate({lazyConnect:true,maxRetriesPerRequest:1,enableOfflineQueue:false});
    const one=new RedisModerationBridgeStore(redis,{prefix:p}),two=new RedisModerationBridgeStore(peer,{prefix:p});
    const uri="did:plc:alice",src="did:plc:labeler";
    const newer={uri,src,val:"newer",cts:"2026-12-12T00:00:01.000Z"};
    const older={uri,src,val:"older",cts:"2026-12-12T00:00:00.000Z"};
    try{
      await peer.connect();
      await one.addAtLabel(newer);
      await two.addAtLabel(older);
      await Promise.all([one.addAtLabel({...newer,val:"third"}),two.addAtLabel({...older,val:"fourth"})]);
      const page=await one.readAtLabelEvents(0,2);
      expect(page.head).toBe(4);expect(page.cursor).toBe(2);
      expect(page.events.map(e=>e.label.val)).toEqual(["newer","older"]);
      const next=await two.readAtLabelEvents(page.cursor,250);
      expect(next.events.map(e=>e.seq)).toEqual([3,4]);
      expect(next.events.map(e=>e.label.val).sort()).toEqual(["fourth","third"]);
      expect(next.events.every(e=>!("_publicationId" in e.label))).toBe(true);
      expect(await redis.zcard(p+":label:index")).toBe(4);
      expect(await redis.zcard(p+":label:by-subject:"+uri)).toBe(4);
      // Wrong-type subject must fail before any record or counter write.
      const foreign="did:plc:wrong";
      await redis.set(p+":label:by-subject:"+foreign,"wrong-type");
      await expect(two.addAtLabel({...newer,uri:foreign})).rejects.toThrow("reconciliation");
      expect(await redis.get(p+":label:seq")).toBe("4");
      expect(await redis.exists(p+":label:5")).toBe(0);
      expect(await redis.zcard(p+":label:index")).toBe(4);
      // Simulate a lost response only AFTER a real authoritative commit.
      let lost=false;
      const uncertain=new Proxy(peer,{get(target,key){
        if(key==="eval")return async (...args: Parameters<Redis["eval"]>)=>{
          const result=await target.eval(...args);
          if(!lost&&args.at(-1)==="append"){lost=true;throw Error("lost committed response");}
          return result;
        };
        const value=Reflect.get(target,key,target);
        return typeof value==="function"?value.bind(target):value;
      }});
      await new RedisModerationBridgeStore(uncertain,{prefix:p}).addAtLabel({...older,val:"lost-response"});
      expect(lost).toBe(true);
      expect(await redis.get(p+":label:seq")).toBe("5");
      expect((await one.readAtLabelEvents(4,1)).events[0]?.label.val).toBe("lost-response");
      // Replay is one authoritative Redis command, not a head read followed
      // by independently timed record/index reads. No partial page on damage.
      let commands=0;
      const snapshotClient=new Proxy(peer,{get(target,key){
        if(key==="eval")return async (...args:Parameters<Redis["eval"]>)=>{commands++;return target.eval(...args);};
        if(key==="mget"||key==="zmscore"||key==="get")return ()=>{throw Error("split replay read");};
        const value=Reflect.get(target,key,target);
        return typeof value==="function"?value.bind(target):value;
      }});
      const snapshotStore=new RedisModerationBridgeStore(snapshotClient,{prefix:p});
      const snapshot=await snapshotStore.readAtLabelEvents(0,250);
      expect(commands).toBe(1);
      expect(snapshot.events.map(e=>e.seq)).toEqual([1,2,3,4,5]);
      expect(snapshot.head).toBe(5);
      expect(await snapshotStore.readAtLabelEvents(5,250)).toEqual({events:[],cursor:5,head:5});
      const saved=await redis.get(p+":label:5");
      try {
        await redis.set(p+":label:5","x".repeat(8193));
        await expect(snapshotStore.readAtLabelEvents(4,1)).rejects.toThrow("Oversized stored label");
      } finally {await redis.set(p+":label:5",saved!);}
      const originalScore=await redis.zscore(p+":label:index","5");
      try{
        await redis.zadd(p+":label:index",Number(originalScore)+1,"5");
        await expect(snapshotStore.readAtLabelEvents(4,1)).rejects.toThrow("Contradictory label replay index");
      }finally{await redis.zadd(p+":label:index",Number(originalScore),"5");}
      // Missing counter cannot cause a fresh sequence to overwrite history.
      await redis.del(p+":label:seq");
      await expect(two.addAtLabel(newer)).rejects.toThrow("reconciliation");
      expect(await redis.exists(p+":label:seq")).toBe(0);
      await expect(one.readAtLabelEvents(0,1)).rejects.toThrow("SEQUENCE_INDEX_MISMATCH");
      expect((await queryNativeLabels(new Request("https://labeler.example/?uriPatterns=*"),one)).status).toBe(503);
      await redis.set(p+":label:seq","5");
      // A historic missing record is never treated as an empty successful page.
      await redis.del(p+":label:2");
      await expect(one.readAtLabelEvents(0,4)).rejects.toThrow("gap");
      await expect(one.readAtLabelEvents(6,1)).rejects.toThrow("ahead");
    }finally{
      await peer.quit();
      await redis.del(...["label:seq","label:index","label:1","label:2","label:3","label:4","label:5",
        "label:by-subject:"+uri,"label:by-subject:did:plc:wrong"].map(k=>p+":"+k));
    }
  });
  it("resumes a signed negation projection, fences lag and refuses missing tuples",async()=>{
    const p=prefix+":negation",store=new RedisModerationBridgeStore(redis,{prefix:p});
    const peer=redis.duplicate({lazyConnect:true,maxRetriesPerRequest:1,enableOfflineQueue:false});
    const keys={counter:p+":label:seq",index:p+":label:index",projection:p+":label:negation:v1",fence:p+":label:publication-fence:v1",record:(seq:number)=>p+":label:"+seq};
    const uri="did:plc:alice",did="did:plc:labeler";
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    let tick=0;
    const emitter=createAtLabelEmitter(store,{labelerDid:did,
      signingKeyHex:Buffer.from(privateKey.export({format:"jwk"}).d!,"base64url").toString("hex"),
      now:()=>new Date(Date.UTC(2026,11,12)+tick).toISOString()});
    const authority={did,key:publicKey};
    try{
      await peer.connect();
      await emitter.emit({uri,val:"spam"});tick++;
      await emitter.emit({uri,val:"other"});tick++;
      await emitter.negate(uri,"spam");tick++;
      await emitter.emit({uri,val:"spam"});
      await expect(readIndexedLabelBackfill(redis,keys,authority,0)).rejects.toThrow("NOT_CURRENT");
      const competing=await Promise.all([projectLabelNegationPage(redis,keys,authority,0,2),projectLabelNegationPage(peer,keys,authority,0,2)]);
      expect(competing.map(x=>x.status).sort()).toEqual(["committed","raced"]);
      expect(competing.every(x=>x.cursor===2)).toBe(true);
      await expect(readIndexedLabelBackfill(peer,keys,authority,0)).rejects.toThrow("NOT_CURRENT");
      let lost=false;
      const uncertain=new Proxy(peer,{get(target,key){
        if(key==="eval")return async(...args:Parameters<Redis["eval"]>)=>{
          const result=await target.eval(...args);
          if(Array.isArray(result)&&result[0]==="committed"&&!lost){lost=true;throw Error("lost projection acknowledgement");}
          return result;
        };
        const value=Reflect.get(target,key,target);
        return typeof value==="function"?value.bind(target):value;
      }});
      await expect(projectLabelNegationPage(uncertain,keys,authority,2,2)).rejects.toThrow("lost projection acknowledgement");
      expect(lost).toBe(true);
      expect(await readLabelNegationCheckpoint(redis,keys,authority)).toEqual({cursor:4,head:4});
      expect(await projectLabelNegationPage(peer,keys,authority,2,2)).toMatchObject({cursor:4,head:4,status:"raced"});
      const first=await readIndexedLabelBackfill(redis,keys,authority,0,2);
      expect(first.events.map(x=>x.seq)).toEqual([2]);expect(first.cursor).toBe(2);
      expect((await readIndexedLabelBackfill(peer,keys,authority,2,2)).events.map(x=>x.seq)).toEqual([3,4]);
      const otherKey=generateKeyPairSync("ec",{namedCurve:"secp256k1"}).publicKey;
      await expect(projectLabelNegationPage(peer,keys,{did,key:otherKey},4)).rejects.toThrow("GENERATION");
      tick++;
      await emitter.negate(uri,"other");
      await expect(readIndexedLabelBackfill(redis,keys,authority,0)).rejects.toThrow("NOT_CURRENT");
      expect(await projectLabelNegationPage(peer,keys,authority,4)).toMatchObject({cursor:5,head:5});
      expect((await readIndexedLabelBackfill(redis,keys,authority,0)).events.map(x=>x.seq)).toEqual([3,4,5]);
      // A signed-only migration must refuse unsigned legacy data before
      // advancing the checkpoint, never treat it as a non-negating label.
      await store.addAtLabel({uri,src:did,val:"legacy",cts:new Date(Date.UTC(2026,11,12)+tick).toISOString()});
      await expect(projectLabelNegationPage(peer,keys,authority,5)).rejects.toThrow();
      expect(await readLabelNegationCheckpoint(redis,keys,authority)).toEqual({cursor:5,head:6});
      const field=(await redis.hkeys(keys.projection)).find(k=>k.startsWith("t:"))!;
      await redis.hdel(keys.projection,field);
      await expect(readLabelNegationCheckpoint(peer,keys,authority)).rejects.toThrow("STATE_CORRUPT");
      await expect(readIndexedLabelBackfill(peer,keys,authority,0,5)).rejects.toThrow("STATE_CORRUPT");
    }finally{
      await peer.quit();
      await redis.del(keys.counter,keys.index,keys.projection,keys.fence,...[1,2,3,4,5,6].map(keys.record),p+":label:by-subject:"+uri);
    }
  });
  it("captures history/live boundary and refuses skipped or ambiguous delivery",async()=>{
    const p=prefix+":handoff",store=new RedisModerationBridgeStore(redis,{prefix:p});
    const peer=redis.duplicate({lazyConnect:true,maxRetriesPerRequest:1,enableOfflineQueue:false});
    const keys={counter:p+":label:seq",index:p+":label:index",projection:p+":label:negation:v1",fence:p+":label:publication-fence:v1",record:(seq:number)=>p+":label:"+seq};
    const uri="did:plc:alice",did="did:plc:labeler";
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    let tick=0;
    const authority={did,key:publicKey};
    const signer=async(payload:Uint8Array)=>{
      const sig=cryptoSign("sha256",payload,{key:privateKey,dsaEncoding:"ieee-p1363"});
      const s=BigInt("0x"+sig.subarray(32).toString("hex"));
      if(s>K256_ORDER/2n)Buffer.from((K256_ORDER-s).toString(16).padStart(64,"0"),"hex").copy(sig,32);
      return sig;
    };
    const emitter=createFencedLabelEmitter(store,authority,signer,()=>new Date(Date.UTC(2026,11,12)+tick).toISOString());
    try{
      await peer.connect();
      await expect(LabelReplaySession.open(redis,keys,authority,{cursor:0})).rejects.toThrow("GENERATION_FENCE");
      await store.armVerifiedLabelPublication(authority);
      await emitter.emit({uri,val:"spam"});tick++;
      await emitter.negate(uri,"spam");tick++;
      await emitter.emit({uri,val:"other"});tick++;
      await expect(LabelReplaySession.open(redis,keys,authority,{cursor:0})).rejects.toThrow("not current");
      await projectLabelNegationPage(redis,keys,authority,0);
      await expect(LabelReplaySession.open(redis,keys,authority,{cursor:4})).rejects.toThrow("ahead");
      const session=await LabelReplaySession.open(redis,keys,authority,{cursor:0});
      expect(session.boundary).toBe(3);
      const first=await session.next(1);
      expect(first.phase).toBe("history");expect(first.cursor).toBe(1);expect(first.events).toEqual([]);
      expect(session.cursor).toBe(0);
      await expect(session.next()).rejects.toThrow("outstanding");
      session.acknowledge(first);expect(session.cursor).toBe(1);
      // Publication crosses the captured history boundary during replay.
      await emitter.emit({uri,val:"new"});tick++;
      await emitter.negate(uri,"new");tick++;
      await projectLabelNegationPage(peer,keys,authority,3);
      const remaining=await session.next(64);
      expect(remaining.phase).toBe("history");expect(remaining.events.map(e=>e.seq)).toEqual([2,3]);
      expect(remaining.cursor).toBe(3);
      session.acknowledge(remaining);
      const live=await session.next(64);
      expect(live.phase).toBe("live");
      // Even a positive subsequently negated within a live page is sent:
      // historical suppression cannot consume live events.
      expect(live.events.map(e=>e.seq)).toEqual([4,5]);
      expect(session.cursor).toBe(3);
      session.close();expect(session.cursor).toBe(3);
      expect(()=>session.acknowledge(live)).toThrow("closed");
      const resumed=await LabelReplaySession.open(peer,keys,authority,{cursor:4});
      expect((await resumed.next()).events.map(e=>e.seq)).toEqual([5]);
      const noCursor=await LabelReplaySession.open(peer,keys,authority);
      expect(noCursor.cursor).toBe(5);
      const empty=await noCursor.next();expect(empty.events).toEqual([]);
      expect(()=>noCursor.acknowledge({...empty})).toThrow("Unknown");
      const lagged=await LabelReplaySession.open(peer,keys,authority);
      await emitter.emit({uri,val:"later"});
      await expect(lagged.next()).rejects.toThrow("NOT_CURRENT");
      expect(lagged.cursor).toBe(5);
      await expect(lagged.next()).rejects.toThrow("NOT_CURRENT");
      expect(lagged.cursor).toBe(5);
      await projectLabelNegationPage(redis,keys,authority,5);
      const recovered=await lagged.next();expect(recovered.events.map(e=>e.seq)).toEqual([6]);
      await lagged.validatePending(recovered);lagged.acknowledge(recovered);
      const signal=new AbortController();
      const abortable=await LabelReplaySession.open(peer,keys,authority,{signal:signal.signal});
      signal.abort();
      await expect(abortable.next()).rejects.toThrow("closed");
      const active=await LabelReplaySession.open(peer,keys,authority,{cursor:5});
      await store.closeVerifiedLabelPublication(authority);
      await expect(active.next()).rejects.toThrow("GENERATION_FENCE");
      await expect(LabelReplaySession.open(redis,keys,authority)).rejects.toThrow("GENERATION_FENCE");
    }finally{
      await peer.quit();
      await redis.del(keys.counter,keys.index,keys.projection,keys.fence,...[1,2,3,4,5,6].map(keys.record),p+":label:by-subject:"+uri);
    }
  });
  it("fences signed publication against legacy writers and irreversible generation closure",async()=>{
    const p=prefix+":fence",one=new RedisModerationBridgeStore(redis,{prefix:p});
    const peer=redis.duplicate({lazyConnect:true,maxRetriesPerRequest:1,enableOfflineQueue:false});
    const two=new RedisModerationBridgeStore(peer,{prefix:p});
    const uri="did:plc:alice",did="did:plc:labeler";
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    const authority={did,key:publicKey};
    const signer=async(payload:Uint8Array)=>{
      const sig=cryptoSign("sha256",payload,{key:privateKey,dsaEncoding:"ieee-p1363"});
      const s=BigInt("0x"+sig.subarray(32).toString("hex"));
      if(s>K256_ORDER/2n)Buffer.from((K256_ORDER-s).toString(16).padStart(64,"0"),"hex").copy(sig,32);
      return sig;
    };
    const now=()=>"2026-12-12T00:00:00.000Z";
    const emitter=createFencedLabelEmitter(one,authority,signer,now);
    const legacy={uri,src:did,val:"legacy",cts:now()};
    const wrong={did,key:generateKeyPairSync("ec",{namedCurve:"secp256k1"}).publicKey};
    try{
      await peer.connect();
      await expect(emitter.emit({uri,val:"before-arm"})).rejects.toThrow("reconciliation");
      await Promise.all([one.armVerifiedLabelPublication(authority),two.armVerifiedLabelPublication(authority)]);
      await expect(two.armVerifiedLabelPublication(wrong)).rejects.toThrow("MIGRATION_REQUIRED");
      await expect(two.addAtLabel(legacy)).rejects.toThrow("reconciliation");
      expect(await redis.exists(p+":label:seq")).toBe(0);
      const bad=createFencedLabelEmitter(one,authority,async()=>new Uint8Array(64),now);
      await expect(bad.emit({uri,val:"bad-signature"})).rejects.toThrow();
      expect(await redis.exists(p+":label:seq")).toBe(0);
      const row=await emitter.emit({uri,val:"verified"});
      expect((await two.readAtLabelEvents(0)).events.map(e=>e.label.val)).toEqual(["verified"]);
      await expect(two.addVerifiedAtLabel(row,wrong)).rejects.toThrow();
      await expect(two.addAtLabel(row)).rejects.toThrow("reconciliation");
      await two.closeVerifiedLabelPublication(authority);
      await two.closeVerifiedLabelPublication(authority);
      await expect(emitter.negate(uri,"verified")).rejects.toThrow("reconciliation");
      await expect(one.armVerifiedLabelPublication(authority)).rejects.toThrow("MIGRATION_REQUIRED");
      await expect(one.armVerifiedLabelPublication(wrong)).rejects.toThrow("MIGRATION_REQUIRED");
      expect(await redis.get(p+":label:seq")).toBe("1");
      const historical=prefix+":fence-history",old=new RedisModerationBridgeStore(redis,{prefix:historical});
      try{
        await old.addAtLabel(legacy);
        await expect(old.armVerifiedLabelPublication(authority)).rejects.toThrow("MIGRATION_REQUIRED");
        expect(await redis.exists(historical+":label:publication-fence:v1")).toBe(0);
      }finally{await redis.del(...["seq","index","1","by-subject:"+uri].map(k=>historical+":label:"+k));}
    }finally{
      await peer.quit();
      await redis.del(...["seq","index","1","publication-fence:v1","by-subject:"+uri].map(k=>p+":label:"+k));
    }
  });
  it("transmits verified binary history through a real bounded WebSocket transport",async()=>{
    const p=prefix+":socket",store=new RedisModerationBridgeStore(redis,{prefix:p});
    const keys={counter:p+":label:seq",index:p+":label:index",projection:p+":label:negation:v1",fence:p+":label:publication-fence:v1",record:(seq:number)=>p+":label:"+seq};
    const uri="did:plc:alice",did="did:plc:labeler";
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    const authority={did,key:publicKey};
    const signer=async(payload:Uint8Array)=>{
      const sig=cryptoSign("sha256",payload,{key:privateKey,dsaEncoding:"ieee-p1363"});
      const s=BigInt("0x"+sig.subarray(32).toString("hex"));
      if(s>K256_ORDER/2n)Buffer.from((K256_ORDER-s).toString(16).padStart(64,"0"),"hex").copy(sig,32);
      return sig;
    };
    let tick=0,admissions=0,allow=true;
    const emitter=createFencedLabelEmitter(store,authority,signer,()=>new Date(Date.UTC(2026,11,12)+tick++).toISOString());
    const server=createServer((_req,res)=>{res.writeHead(426);res.end();});
    const transport=attachVerifiedLabelTransport(server,{maxConnections:2,maxPerPeer:1,leaseMs:5000,idlePollMs:100,
      async admit(_req,cursor,signal){
        admissions++;
        const session=await LabelReplaySession.open(redis,keys,authority,{cursor,signal});
        return {session,mayDeliver:async()=>allow};
      }});
    const clients:WebSocket[]=[];
    const header=dagCbor.encode({op:1,t:"#labels"});
    try{
      await store.armVerifiedLabelPublication(authority);
      await emitter.emit({uri,val:"old"});await emitter.negate(uri,"old");await emitter.emit({uri,val:"new"});
      await projectLabelNegationPage(redis,keys,authority,0);
      server.listen(0,"127.0.0.1");await once(server,"listening");
      const url="ws://127.0.0.1:"+ (server.address() as {port:number}).port+LABEL_SUBSCRIPTION_PATH;
      const open=(suffix:string,headers?:Record<string,string>)=>{const ws=new WebSocket(url+suffix,{headers});clients.push(ws);return ws;};
      const ws=open("?cursor=0");
      const received:number[]=[];
      let done!:()=>void;
      const two=new Promise<void>(resolve=>{done=resolve;});
      ws.on("message",(raw,binary)=>{
        expect(binary).toBe(true);
        const frame=Buffer.from(raw as Buffer);
        expect(frame.subarray(0,header.length)).toEqual(Buffer.from(header));
        const body=dagCbor.decode(frame.subarray(header.length)) as {seq:number};
        received.push(body.seq);if(received.length===2)done();
      });
      await two;expect(received).toEqual([2,3]);
      // A published but not projected live event must not disconnect or
      // advance the subscriber. A shared bounded tick catches up.
      await emitter.emit({uri,val:"live"});
      await new Promise(resolve=>setTimeout(resolve,150));
      expect(received).toEqual([2,3]);expect(ws.readyState).toBe(WebSocket.OPEN);
      const coordinator=new LabelProjectionCoordinator(redis,keys,authority,1);
      const one=coordinator.advance(),same=coordinator.advance();expect(same).toBe(one);
      expect(await one).toMatchObject({cursor:4,head:4,caughtUp:true,pages:1});
      for(let i=0;i<50&&received.length<3;i++)await new Promise(resolve=>setTimeout(resolve,10));
      expect(received).toEqual([2,3,4]);
      expect(await coordinator.advance()).toMatchObject({pages:0,caughtUp:true});
      const blocked=open("?cursor=0",{"x-forwarded-for":"203.0.113.10"});
      const [,response]=await once(blocked,"unexpected-response");
      expect(response.statusCode).toBe(429);response.resume();blocked.on('error',()=>{});blocked.terminate();
      // Client records 3 and reconnects; no duplicate historical labels.
      const closed=once(ws,"close");ws.close();await closed;
      for(let i=0;i<50&&transport.connections;i++)await new Promise(resolve=>setTimeout(resolve,10));
      expect(transport.connections).toBe(0);
      const future=open("?cursor=99");
      const errorFrame=once(future,"message");
      const futureClosed=once(future,"close");
      const [raw]=await errorFrame;
      const errorHeader=dagCbor.encode({op:-1});
      expect(dagCbor.decode(Buffer.from(raw as Buffer).subarray(errorHeader.length))).toEqual({error:"FutureCursor"});
      await futureClosed;
      for(let i=0;i<50&&transport.connections;i++)await new Promise(resolve=>setTimeout(resolve,10));
      allow=false;
      const denied=open("?cursor=2");
      let leaked=0;denied.on("message",()=>leaked++);
      await once(denied,"close");expect(leaked).toBe(0);
      expect(admissions).toBe(3);
      // Close the authority after a page has been verified, before any
      // subsequent socket send could consume it.
      const pending=await LabelReplaySession.open(redis,keys,authority,{cursor:3});
      const page=await pending.next();
      await store.closeVerifiedLabelPublication(authority);
      await expect(pending.validatePending(page)).rejects.toThrow("GENERATION_FENCE");
      expect(pending.cursor).toBe(3);
      await expect(coordinator.advance()).rejects.toThrow("GENERATION_FENCE");
    }finally{
      for(const ws of clients){ws.on("error",()=>{});ws.terminate();}
      transport.close();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      await redis.del(keys.counter,keys.index,keys.projection,keys.fence,...[1,2,3,4].map(keys.record),p+":label:by-subject:"+uri);
    }
  },10000);
  it("isolates public publication and fences both query and subscription reads",async()=>{
    const privatePrefix=prefix+":isolated",publicPrefix=privatePrefix+":public-labels:v1";
    const privateStore=new RedisModerationBridgeStore(redis,{prefix:privatePrefix});
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    const did="did:plc:labeler",uri="did:plc:alice",authority={did,key:publicKey};
    const emitter=createAtLabelEmitter(privateStore,{labelerDid:did,
      signingKeyHex:Buffer.from(privateKey.export({format:"jwk"}).d!,"base64url").toString("hex"),
      now:()=>"2026-12-12T00:00:00.000Z"});
    const privateRow=await emitter.emit({uri,val:"private"}),publicRow=await emitter.emit({uri,val:"public"});
    const allowed=publicLabelIdentity(publicRow);
    let current=true,closeDuringRead=false,advanceDuringRead=false;
    const another=await emitter.emit({uri,val:"other-public"});
    const otherAllowed=publicLabelIdentity(another);
    const publicRuntime=createIsolatedPublicLabelPublication({redis,privatePrefix,authority,
      readEvidence:async identity=>{
        if(closeDuringRead){closeDuringRead=false;await publicRuntime.close();}
        if(advanceDuringRead){
          advanceDuringRead=false;
          await publicRuntime.publish(another,new AbortController().signal);
          await publicRuntime.advanceProjection();
        }
        const matched=identity.digest===allowed.digest?allowed:identity.digest===otherAllowed.digest?otherAllowed:null;
        return matched?{...matched,audience:"public",current}:null;
      }});
    const request=()=>new Request("https://labeler.example/?uriPatterns=*");
    const signal=new AbortController().signal;
    try{
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(503);
      await expect(publicRuntime.publish(publicRow,signal)).rejects.toThrow("GENERATION_FENCE");
      await publicRuntime.arm();
      expect((await (await queryPublicLabels(request(),publicRuntime.publication)).json()).labels).toEqual([]);
      await expect(publicRuntime.publish(privateRow,signal)).rejects.toThrow("publication refused");
      const copies=await Promise.all([
        publicRuntime.publish({...publicRow,privateReason:"never public"} as typeof publicRow,signal),
        publicRuntime.publish({...publicRow,sig:Buffer.from(publicRow.sig as Uint8Array).toString("base64url")},signal),
        publicRuntime.publish(publicRow,signal)
      ]);
      expect(copies).toEqual([{seq:1},{seq:1},{seq:1}]);
      const restarted=createIsolatedPublicLabelPublication({redis,privatePrefix,authority,
        readEvidence:async identity=>identity.digest===allowed.digest?{...allowed,audience:"public",current:true}:null});
      expect(await restarted.publish(publicRow,signal)).toEqual({seq:1});
      expect(await redis.hget(publicPrefix+":label:public-identity:v1",allowed.digest)).toBe("1");
      const rawPublicStore=new RedisModerationBridgeStore(redis,{prefix:publicPrefix});
      await expect(rawPublicStore.addAtLabel(publicRow)).rejects.toThrow("requires signed identity");
      await expect(rawPublicStore.addVerifiedAtLabel(publicRow,authority)).rejects.toThrow("requires signed identity");
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(503);
      expect(await publicRuntime.advanceProjection()).toMatchObject({head:1,cursor:1,caughtUp:true});
      const published=await queryPublicLabels(request(),publicRuntime.publication);
      expect(published.status).toBe(200);
      const labels=(await published.json()).labels;
      expect(labels.map((x:{val:string})=>x.val)).toEqual(["public"]);
      expect(labels[0]).not.toHaveProperty("privateReason");
      expect((await privateStore.listAtLabels()).labels.map(x=>x.val).sort()).toEqual(["other-public","private","public"]);
      const stored=JSON.parse((await redis.get(publicPrefix+":label:1"))!);
      expect(stored).not.toHaveProperty("privateReason");
      const subscriber=await publicRuntime.openSubscription(0,signal);
      const page=await subscriber.session.next();
      expect(page.events).toHaveLength(1);
      expect(await subscriber.mayDeliver(page.events[0]!,signal)).toBe(true);
      current=false;
      expect(await subscriber.mayDeliver(page.events[0]!,signal)).toBe(false);
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(503);
      current=true;
      const identityKey=publicPrefix+":label:public-identity:v1";
      await redis.hdel(identityKey,allowed.digest);
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(503);
      await expect(publicRuntime.publish(publicRow,signal)).rejects.toThrow("IDENTITY_INDEX_MISMATCH");
      await redis.hset(identityKey,allowed.digest,"1");
      advanceDuringRead=true;
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(503);
      expect(await publicRuntime.advanceProjection()).toMatchObject({head:2,cursor:2,caughtUp:true});
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(200);
      closeDuringRead=true;
      // Close generation while independently checking the row. Even a true
      // visibility response cannot turn a closed generation into a 200.
      expect((await queryPublicLabels(request(),publicRuntime.publication)).status).toBe(503);
      await expect(subscriber.session.validatePending(page)).rejects.toThrow("GENERATION_FENCE");
      await expect(publicRuntime.openSubscription(0,signal)).rejects.toThrow("GENERATION_FENCE");
      await expect(publicRuntime.publish(publicRow,signal)).rejects.toThrow("GENERATION_FENCE");
    }finally{
      for(const p of [privatePrefix,publicPrefix])
        await redis.del(...["seq","index","1","2","3","negation:v1","publication-fence:v1","public-identity:v1","by-subject:"+uri].map(k=>p+":label:"+k));
    }
  });
  it("uses independent durable disclosure receipts and live subject visibility for public admission",async()=>{
    const namespace=prefix+":disclosure",privatePrefix=prefix+":disclosure-runtime";
    const key="label-disclosure-authority:v1:"+namespace,publicPrefix=privatePrefix+":public-labels:v1";
    const privateStore=new RedisModerationBridgeStore(redis,{prefix:privatePrefix});
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    const did="did:plc:labeler",uri="did:plc:alice",authority={did,key:publicKey};
    const emitter=createAtLabelEmitter(privateStore,{labelerDid:did,
      signingKeyHex:Buffer.from(privateKey.export({format:"jwk"}).d!,"base64url").toString("hex"),
      now:()=>"2026-12-12T00:00:00.000Z"});
    const row=await emitter.emit({uri,val:"warn"}),identity=publicLabelIdentity(row);
    let subject:SubjectDisclosureState={uri,authority:"origin-policy",epoch:"visibility-1",audience:"public",current:true};
    const signal=new AbortController().signal;
    let pendingRead:((state:SubjectDisclosureState)=>void)|undefined;
    let notifyRead:(()=>void)|undefined;
    let block=false;
    const readSubject=async()=>{
      if(block){notifyRead?.();return new Promise<SubjectDisclosureState>(resolve=>{pendingRead=resolve;});}
      return {...subject};
    };
    const options={namespace,sourceAuthority:"origin-policy",readSubject};
    const reader=createRedisLabelDisclosureReader({...options,redis:{hmget:redis.hmget.bind(redis)}});
    const policy=createRedisLabelDisclosureWriter({...options,redis});
    const runtime=createIsolatedPublicLabelPublication({redis,privatePrefix,authority,readEvidence:reader});
    const req=()=>new Request("https://labeler.example/?uriPatterns=*");
    const allow={identity,decision:"allow" as const,operationId:randomUUID(),expectedRevision:0 as const,subjectEpoch:"visibility-1"};
    try{
      await runtime.arm();
      await expect(runtime.publish(row,signal)).rejects.toThrow("publication refused");
      expect(await policy.applyDecision({...allow,subjectEpoch:"wrong"},signal)).toBe("conflict");
      expect(await policy.applyDecision(allow,signal)).toBe("committed-current");
      const restarted=createRedisLabelDisclosureWriter({...options,redis});
      const restartedReader=createRedisLabelDisclosureReader({...options,redis:{hmget:redis.hmget.bind(redis)}});
      const originalReceipt=await redis.hget(key,identity.digest+":1");
      expect(await restarted.applyDecision(allow,signal)).toBe("committed-current");
      expect(await runtime.publish(row,signal)).toEqual({seq:1});
      await runtime.advanceProjection();
      expect((await queryPublicLabels(req(),runtime.publication)).status).toBe(200);
      subject={...subject,audience:"restricted",epoch:"visibility-2"};
      expect((await queryPublicLabels(req(),runtime.publication)).status).toBe(503);
      subject={...subject,audience:"public",epoch:"visibility-3"};
      expect((await queryPublicLabels(req(),runtime.publication)).status).toBe(503);
      subject={...subject,epoch:"visibility-1"};
      // The test restores the fixture epoch only to isolate receipt
      // revocation during I/O; production origin epochs must never regress.
      const entered=new Promise<void>(resolve=>{notifyRead=resolve;});
      block=true;
      const checking=restartedReader(identity,signal);
      await entered;
      const revoke={identity,decision:"revoke" as const,operationId:randomUUID(),expectedRevision:1 as const};
      expect(await policy.applyDecision(revoke,signal)).toBe("committed-current");
      block=false;pendingRead?.({...subject});
      expect(await checking).toBeNull();
      expect(await restarted.applyDecision(revoke,signal)).toBe("committed-current");
      expect(await restarted.applyDecision(allow,signal)).toBe("conflict");
      expect(await restartedReader(identity,signal)).toBeNull();
      expect((await queryPublicLabels(req(),runtime.publication)).status).toBe(503);
      expect(await redis.hget(key,identity.digest+":1")).toBe(originalReceipt);
      const stored=JSON.parse((await redis.hget(key,identity.digest+":2"))!);
      expect(stored).toMatchObject({decision:"revoke",revision:2,subjectEpoch:null});
      expect(stored).not.toHaveProperty("label");
      const absent={...identity,digest:"a".repeat(64)};
      expect(await policy.applyDecision({identity:absent,decision:"revoke",operationId:randomUUID(),expectedRevision:0},signal)).toBe("committed-current");
      expect(await policy.applyDecision({...allow,identity:absent},signal)).toBe("conflict");
      const lostIdentity={...identity,digest:"b".repeat(64)};
      const lostWriter=createRedisLabelDisclosureWriter({...options,redis:{
        hmget:redis.hmget.bind(redis),
        eval:async(script,numKeys,...args)=>{await redis.eval(script,numKeys,...args);throw Error("lost reply");}
      }});
      const lost={...allow,identity:lostIdentity,operationId:randomUUID()};
      expect(await lostWriter.applyDecision(lost,signal)).toBe("committed-current");
      expect(await restarted.applyDecision(lost,signal)).toBe("committed-current");
      expect(await restartedReader(lostIdentity,signal)).toMatchObject({digest:lostIdentity.digest,current:true});
      await redis.hset(key,lostIdentity.digest+":1",JSON.stringify({...JSON.parse((await redis.hget(key,lostIdentity.digest+":1"))!),privateReason:"corrupt"}));
      expect(await restartedReader(lostIdentity,signal)).toBeNull();
      await redis.hdel(key,identity.digest+":1");
      expect(await restartedReader(identity,signal)).toBeNull();
    }finally{
      block=false;pendingRead?.({...subject});
      await redis.del(key,...[privatePrefix,publicPrefix].flatMap(p=>["seq","index","1","negation:v1","publication-fence:v1","public-identity:v1","by-subject:"+uri].map(k=>p+":label:"+k)));
    }
  });
  it("qualifies separate read-only and restricted decision credentials on disposable Valkey",async()=>{
    const namespace=prefix+":credential-proof",key="label-disclosure-authority:v1:"+namespace;
    const unrelated=prefix+":unrelated-moderation";
    const readerName="label-reader-"+randomUUID(),writerName="label-writer-"+randomUUID();
    const readerPassword=randomUUID()+randomUUID(),writerPassword=randomUUID()+randomUUID();
    const connection=(username:string,password:string)=>new Redis("redis://127.0.0.1:6379",{
      username,password,lazyConnect:true,enableReadyCheck:false,enableOfflineQueue:false,
      maxRetriesPerRequest:1,connectTimeout:3000,commandTimeout:3000
    });
    let readerConnection:Redis|undefined,writerConnection:Redis|undefined;
    try{
      // Ephemeral test-only users. No changes to the default user,
      // deployed credentials, server configuration, or persistence.
      await redis.call("ACL","SETUSER",readerName,"reset","on",">"+readerPassword,"~"+key,"+hmget","+ping","+quit");
      await redis.call("ACL","SETUSER",writerName,"reset","on",">"+writerPassword,"~"+key,
        "+hmget","+hexists","+hset","+eval","+ping","+quit");
      readerConnection=connection(readerName,readerPassword);
      writerConnection=connection(writerName,writerPassword);
      await Promise.all([readerConnection.connect(),writerConnection.connect()]);
      await Promise.all([readerConnection.ping(),writerConnection.ping()]);
      await redis.hset(unrelated,"sentinel","preserve");
      const identity={uri:"did:plc:alice",src:"did:plc:labeler",digest:"c".repeat(64)};
      const readSubject=async()=>({uri:identity.uri,authority:"origin-policy",epoch:"e1",audience:"public" as const,current:true});
      const options={namespace,sourceAuthority:"origin-policy",readSubject};
      const reader=createRedisLabelDisclosureReader({...options,redis:readerConnection});
      const writer=createRedisLabelDisclosureWriter({...options,redis:writerConnection});
      const signal=new AbortController().signal;
      expect(await reader(identity,signal)).toBeNull();
      expect(await writer.applyDecision({identity,operationId:randomUUID(),expectedRevision:0,decision:"allow",subjectEpoch:"e1"},signal)).toBe("committed-current");
      expect(await reader(identity,signal)).toMatchObject({...identity,audience:"public",current:true});
      const original=await redis.hget(key,identity.digest+":1");
      // Server-enforced denial, not merely a missing TS method.
      await expect(readerConnection.hset(key,identity.digest+":1","altered")).rejects.toThrow(/NOPERM/i);
      await expect(readerConnection.hmget(unrelated,"sentinel")).rejects.toThrow(/NOPERM/i);
      await expect(writerConnection.hmget(unrelated,"sentinel")).rejects.toThrow(/NOPERM/i);
      await expect(writerConnection.hset(unrelated,"sentinel","altered")).rejects.toThrow(/NOPERM/i);
      await expect(writerConnection.del(key)).rejects.toThrow(/NOPERM/i);
      expect(await writer.applyDecision({identity,operationId:randomUUID(),expectedRevision:1,decision:"revoke"},signal)).toBe("committed-current");
      expect(await reader(identity,signal)).toBeNull();
      expect(await redis.hget(key,identity.digest+":1")).toBe(original);
      expect(await redis.hget(unrelated,"sentinel")).toBe("preserve");
    }finally{
      readerConnection?.disconnect();writerConnection?.disconnect();
      await redis.call("ACL","DELUSER",readerName,writerName);
      await redis.del(key,unrelated);
    }
  });
  it("filters multiple patterns and source across pages and refuses a missing indexed row",async()=>{
    const store=new RedisModerationBridgeStore(redis,{prefix});
    const a="did:plc:alice",b="did:plc:bob",src="did:plc:labeler";
    for(const [uri,val,source] of [[a,"a",src],[b,"b",src],[a,"c","did:plc:other"]]){
      await store.addAtLabel({uri:uri!,val:val!,src:source!,cts:"2026-12-12T00:00:00.000Z"});
    }
    const url=new URL("https://labeler.example/?uriPatterns="+a+"&uriPatterns="+b+"&sources="+src+"&limit=1");
    const first=await (await queryNativeLabels(new Request(url),store)).json();
    expect(first.labels.map((l:{val:string})=>l.val)).toEqual(["a"]);
    url.searchParams.set("cursor",first.cursor);
    const next=await (await queryNativeLabels(new Request(url),store)).json();
    expect(next.labels.map((l:{val:string})=>l.val)).toEqual(["b"]);
    await redis.del(prefix+":label:2");
    url.searchParams.delete("cursor");
    const broken=await queryNativeLabels(new Request(url),store);
    expect(broken.status).toBe(503);
  });
});
