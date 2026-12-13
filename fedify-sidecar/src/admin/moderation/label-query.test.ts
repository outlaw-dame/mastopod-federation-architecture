import {describe,expect,it,vi} from "vitest";
import {queryNativeLabels,queryPublicLabels} from "./label-query.js";
import {createPublicLabelAdmission,publicLabelIdentity} from "./public-label-admission.js";
import {createAtLabelEmitter} from "./label-emitter.js";
import {encodeVerifiedLabelFrame} from "./label-stream-frame.js";
import {generateKeyPairSync} from "node:crypto";
import {InMemoryModerationBridgeStore} from "./store.memory.js";
import type {AtLabel} from "./types.js";
const src="did:plc:labeler",other="did:plc:other";
const label=(uri:string,val:string,source=src):AtLabel=>({src:source,uri,val,cts:"2026-12-12T00:00:00.000Z"});
const request=(patterns:string[],sources:string[]=[],limit=50,cursor?:string)=>{
  const p=new URLSearchParams();patterns.forEach(x=>p.append("uriPatterns",x));sources.forEach(x=>p.append("sources",x));
  p.set("limit",String(limit));if(cursor)p.set("cursor",cursor);
  return new Request("https://labeler.example/xrpc/com.atproto.label.queryLabels?"+p);
};
describe("native AT label queries",()=>{
  it("ORs repeated exact and prefix patterns, filters sources and never duplicates overlapping matches",async()=>{
    const store=new InMemoryModerationBridgeStore();
    for(const row of [label("did:plc:alice","one"),label("at://did:plc:bob/app.bsky.feed.post/a","two"),
      label("did:plc:alice","ignored",other),label("did:plc:carol","ignored")])await store.addAtLabel(row);
    const q=await queryNativeLabels(request(["did:plc:alice","at://did:plc:bob/*","at://did:plc:bob/app.bsky.feed.post/a"],[src]),store);
    expect(q.status).toBe(200);expect((await q.json()).labels.map((x:AtLabel)=>x.val)).toEqual(["one","two"]);
  });
  it("does not overconsume matching rows or discard a sparse continuation",async()=>{
    const store=new InMemoryModerationBridgeStore();
    for(let i=0;i<250;i++)await store.addAtLabel(label("did:plc:noise",String(i)));
    await store.addAtLabel(label("did:plc:alice","a"));await store.addAtLabel(label("did:plc:bob","b"));
    const patterns=["did:plc:alice","did:plc:bob"];
    const first=await (await queryNativeLabels(request(patterns,[],1),store)).json();
    expect(first.labels).toEqual([]);expect(first.cursor).toBeTruthy();
    const next=await (await queryNativeLabels(request([...patterns].reverse(),[],1,first.cursor),store)).json();
    expect(next.labels.map((x:AtLabel)=>x.val)).toEqual(["a"]);expect(next.cursor).toBeTruthy();
    const last=await (await queryNativeLabels(request(patterns,[],1,next.cursor),store)).json();
    expect(last.labels.map((x:AtLabel)=>x.val)).toEqual(["b"]);expect(last.cursor).toBeUndefined();
    expect((await queryNativeLabels(request(["*"],[],1,next.cursor),store)).status).toBe(400);
  });
  it("refuses malformed parameters before storage and stale anchors without returning partial data",async()=>{
    const listAtLabels=vi.fn();const store={listAtLabels};
    for(const raw of ["","uriPatterns=*%2Fx","uriPatterns=*&limit=0","uriPatterns=*&limit=1&limit=2",
      "uriPatterns=*&sources=bad","uriPatterns=*&cursor=3"]){
      expect((await queryNativeLabels(new Request("https://x.example/?"+raw),store)).status).toBe(400);
    }
    expect(listAtLabels).not.toHaveBeenCalled();
    const memory=new InMemoryModerationBridgeStore();
    await memory.addAtLabel(label("did:plc:a","a"));await memory.addAtLabel(label("did:plc:b","b"));
    const first=await (await queryNativeLabels(request(["*"],[],1),memory)).json();
    const changed={listAtLabels:async()=>({labels:[label("did:plc:changed","x")],cursor:0})};
    expect((await queryNativeLabels(request(["*"],[],1,first.cursor),changed)).status).toBe(400);
  });
  it("publishes canonical bytes and excludes unknown private properties",async()=>{
    const store=new InMemoryModerationBridgeStore();const sig=Buffer.alloc(64,255);
    await store.addAtLabel({...label("did:plc:a","warn"),sig,privateReason:"not public"} as AtLabel);
    const r=await queryNativeLabels(request(["*"]),store);expect(r.headers.get("cache-control")).toBe("no-store");
    const result=(await r.json()).labels[0];
    expect(result.sig).toEqual({"$bytes":sig.toString("base64")});expect(result.privateReason).toBeUndefined();
    const broken={listAtLabels:async()=>{throw Error("private backend detail");}};
    const error=await queryNativeLabels(request(["*"]),broken);
    expect(error.status).toBe(503);expect(await error.text()).not.toContain("private backend detail");
  });
});

describe("public label publication boundary",()=>{
  it("fails closed without a distinct public namespace and refuses any unadmitted continuation row",async()=>{
    const req=request(["*"]);
    const missing=await queryPublicLabels(req);
    expect(missing.status).toBe(503);expect(await missing.json()).not.toHaveProperty("labels");
    const store=new InMemoryModerationBridgeStore();
    await store.addAtLabel(label("did:plc:a","public"));
    await store.addAtLabel(label("did:plc:b","restricted"));
    const admission={label:vi.fn(async(row:AtLabel)=>row.val==="public"),frame:vi.fn(async()=>false)};
    const result=await queryPublicLabels(request(["*"],[],1),{store,admission});
    expect(result.status).toBe(503);
    const body=await result.json();expect(body).not.toHaveProperty("labels");expect(body).not.toHaveProperty("cursor");
    expect(admission.label).toHaveBeenCalledTimes(2);
  });
  it("binds exact signed content and subject to independent public evidence in query and stream",async()=>{
    const store=new InMemoryModerationBridgeStore();
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    const authority={did:src,key:publicKey};
    const emitter=createAtLabelEmitter(store,{labelerDid:src,
      signingKeyHex:Buffer.from(privateKey.export({format:"jwk"}).d!,"base64url").toString("hex"),
      now:()=>"2026-12-12T00:00:00.000Z"});
    const row=await emitter.emit({uri:"did:plc:a",val:"warn"});
    let evidence={...publicLabelIdentity(row),audience:"public" as const,current:true};
    const read=vi.fn(async()=>evidence);
    const admission=createPublicLabelAdmission(authority,read);
    const signal=new AbortController().signal;
    const frame=encodeVerifiedLabelFrame(1,row,authority);
    expect(await admission.label(row,signal)).toBe(true);
    expect(await admission.frame({seq:1,frame},signal)).toBe(true);
    expect((await queryPublicLabels(request(["*"]),{store,admission})).status).toBe(200);
    evidence={...evidence,current:false};
    expect(await admission.label(row,signal)).toBe(false);
    expect(await admission.frame({seq:1,frame},signal)).toBe(false);
    evidence={...evidence,current:true,digest:"0".repeat(64)};
    expect(await admission.label(row,signal)).toBe(false);
    expect(await admission.frame({seq:2,frame},signal)).toBe(false);
    expect(await admission.label({...row,val:"different"},signal)).toBe(false);
    const record=await emitter.emit({uri:"at://did:plc:a/app.bsky.feed.post/a",val:"warn"});
    expect(await admission.label(record,signal)).toBe(false); // no version CID
    const stalled=createPublicLabelAdmission(authority,async()=>new Promise(()=>{}),{maxPending:1,timeoutMs:5});
    expect(await stalled.label(row,signal)).toBe(false);
    expect(await stalled.label(row,signal)).toBe(false);
  });
});
