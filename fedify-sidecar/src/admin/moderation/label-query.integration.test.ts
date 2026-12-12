import {afterAll,beforeAll,describe,expect,it} from "vitest";
import { Redis } from "ioredis";
import {randomUUID} from "node:crypto";
import {RedisModerationBridgeStore} from "./store.redis.js";
import {queryNativeLabels} from "./label-query.js";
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
