import {describe,expect,it,vi} from "vitest";
import {randomBytes} from "node:crypto";
import {CID} from "multiformats/cid";
import {sha256} from "multiformats/hashes/sha2";
import {FeedRegistry} from "../FeedRegistry.js";
import {DefaultPodFeedService} from "../PodFeedService.js";
import {createNativeAtFeedProjection,type NativeFeedRegistration,type NativePostEvidence} from "../NativeAtFeedProjection.js";
import type {FeedDefinition,FeedResponse} from "../contracts.js";
const did="did:plc:abcdefghijklmnopqrstuvwx",other="did:plc:zyxwvutsrqponmlkjihgfedc";
const serviceDid="did:web:feeds.example",feed="at://"+did+"/app.bsky.feed.generator/main";
const post=(key:string)=>"at://"+did+"/app.bsky.feed.post/"+key;
const capabilities={hydrationRequired:true as const,realtimeAvailable:false,supportsSse:false,supportsWebSocket:false};
const signal=new AbortController().signal;
async function fixture(){
  const cid=CID.createV1(0x71,await sha256.digest(Buffer.from("native-feed-fixture"))).toString();
  const definition:FeedDefinition={id:"paper-public",kind:"custom",visibility:"public",sourcePolicy:{
    includeStream1:false,includeStream2:true,includeCanonical:true,includeFirehose:true,includeUnified:true},
    rankingPolicy:{mode:"chronological"},hydrationShape:"card",providerId:"existing",realtimeCapable:false,
    supportsSse:false,supportsWebSocket:false,experimental:false};
  const registry=new FeedRegistry([definition]);
  let reg:NativeFeedRegistration|null={uri:feed,cid,serviceDid,feedId:definition.id,generation:"g1"};
  let clock=1000000;
  const items:FeedResponse["items"]=[
    {stableId:"ap-only",canonicalUri:"https://remote.example/post/1",source:"stream2"},
    {stableId:"at-one",canonicalUri:post("one"),source:"firehose"},
    {stableId:"paired",canonicalUri:post("two"),activityPubObjectId:"https://local.example/post/2",source:"canonical"},
    {stableId:"duplicate-at",canonicalUri:post("one"),source:"unified"},
    {stableId:"restricted",canonicalUri:post("restricted"),source:"firehose"},
    {stableId:"not-post",canonicalUri:"at://"+other+"/app.bsky.actor.profile/self",source:"firehose"},
  ];
  const getFeed=vi.fn(async()=>({items,cursor:"internal-provider-cursor",capabilities}));
  const service=new DefaultPodFeedService(registry,new Map([["existing",{getFeed}]]),{maxAttempts:1});
  const readRegistration=vi.fn(async()=>reg);
  const readPosts=vi.fn(async(uris:readonly string[])=>uris.map(uri=>({uri,cid,state:uri===post("restricted")?"restricted":"public",current:true}) as NativePostEvidence));
  const key=randomBytes(32);
  const create=(overrides: {maxPending?:number;timeoutMs?:number}={})=>createNativeAtFeedProjection({serviceDid,registry,service,readRegistration,readPosts,cursorKey:key,now:()=>clock,...overrides});
  return {create,registry,definition,items,getFeed,readRegistration,readPosts,setReg:(value:NativeFeedRegistration|null)=>{reg=value;},
    reg:()=>reg!,setClock:(value:number)=>{clock=value;},cid};
}
describe("native public AT feed projection over Paper ranking",()=>{
  it("preserves native AT order, omits AP-only and restricted records, and keeps existing Paper feed unchanged",async()=>{
    const f=await fixture(),adapter=f.create();
    const result=await adapter.project({feed,limit:10},signal);
    expect(result.feed).toEqual([{post:post("one")},{post:post("two")}]);
    expect(result.cursor).toBeTruthy();expect(result.cursor).not.toContain("internal-provider-cursor");
    expect(f.getFeed).toHaveBeenCalledTimes(1);
    expect(f.readPosts).toHaveBeenCalledWith([post("one"),post("two"),post("restricted")],expect.anything());
    f.getFeed.mockResolvedValueOnce({items:[],cursor:"next",capabilities});
    expect((await f.create().project({feed,limit:10,cursor:result.cursor!},signal)).feed).toEqual([]);
    expect(f.getFeed.mock.calls.at(-1)).toEqual([expect.objectContaining({request:expect.objectContaining({cursor:"internal-provider-cursor"})})]);
    expect(f.items).toHaveLength(6);
  });
  it("binds opaque cursors to generator record, generation and expiry; refuses tampering",async()=>{
    const f=await fixture(),adapter=f.create();
    const first=await adapter.project({feed,limit:10},signal);
    const original=f.reg(),cursor=first.cursor!;
    const altered=(cursor[0]==="A"?"B":"A")+cursor.slice(1);
    await expect(adapter.project({feed,cursor:altered},signal)).rejects.toMatchObject({statusCode:400});
    f.setReg({...original,generation:"g2"});
    await expect(adapter.project({feed,cursor},signal)).rejects.toMatchObject({statusCode:400});
    f.setReg(original);f.setClock(1000000+600001);
    await expect(adapter.project({feed,cursor},signal)).rejects.toMatchObject({statusCode:400});
    expect(f.getFeed).toHaveBeenCalledTimes(1);
  });
  it("rejects unknown registrations, private definitions, malformed limits and unproved records",async()=>{
    const f=await fixture(),adapter=f.create();
    for(const input of [{feed:"https://example.com/feed"},{feed,limit:0},{feed,limit:101},{feed,viewerId:other}]){
      await expect(adapter.project(input,signal)).rejects.toMatchObject({statusCode:400});
    }
    f.registry.replace({...f.definition,visibility:"authenticated"});
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:404});
    f.registry.replace(f.definition);
    f.readPosts.mockResolvedValueOnce([]);
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:503});
    f.setReg(null);
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:404});
  });
  it("refuses output if registration or feed definition changes during asynchronous post checks",async()=>{
    const f=await fixture(),adapter=f.create();
    f.readPosts.mockImplementationOnce(async uris=>{
      f.setReg({...f.reg(),generation:"g2"});
      return uris.map(uri=>({uri,cid:f.cid,state:"public",current:true}));
    });
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:503});
    f.readPosts.mockImplementationOnce(async uris=>{
      f.registry.replace({...f.definition,visibility:"internal"});
      return uris.map(uri=>({uri,cid:f.cid,state:"public",current:true}));
    });
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:503});
  });
  it("validates runtime inputs and never emits an unusable cursor",async()=>{
    const f=await fixture(),adapter=f.create();
    for(const input of [null,[],{feed,limit:null}]){
      await expect(adapter.project(input as unknown as {feed:string},signal)).rejects.toMatchObject({statusCode:400});
    }
    expect(f.readRegistration).not.toHaveBeenCalled();
    f.getFeed.mockResolvedValueOnce({items:[],cursor:"界".repeat(512),capabilities});
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:503});
    f.setClock(Number.MAX_SAFE_INTEGER);
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:503});
  });
  it("retains admission until cancelled provider work actually settles",async()=>{
    const f=await fixture(),adapter=f.create({maxPending:1});
    let release!: (value:NativeFeedRegistration)=>void;
    let entered!: ()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    f.readRegistration.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;entered();}));
    const controller=new AbortController();
    const first=adapter.project({feed},controller.signal);
    await started;
    controller.abort();
    await expect(first).rejects.toMatchObject({statusCode:503});
    await expect(adapter.project({feed},signal)).rejects.toMatchObject({statusCode:503});
    release(f.reg());
    // Allow the provider continuation and its admission cleanup to settle.
    await new Promise<void>(resolve=>setImmediate(resolve));
    await expect(adapter.project({feed},signal)).resolves.toMatchObject({feed:[{post:post("one")},{post:post("two")}]});
  });
});
