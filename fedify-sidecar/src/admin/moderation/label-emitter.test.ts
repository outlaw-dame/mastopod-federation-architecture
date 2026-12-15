import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { decodeFirst } from "cborg";
import { decodeVerifiedExternalLabelFrame, encodeVerifiedLabelFrame, MAX_EXTERNAL_LABEL_FRAME_BYTES, MAX_EXTERNAL_LABELS_PER_FRAME } from "./label-stream-frame.js";
import { proveVerifiedLabelBackfill } from "./label-negation-backfill.js";
import { Secp256k1Keypair, verifySignature } from "@atproto/crypto";
import * as dagCbor from "@ipld/dag-cbor";
import { createAtLabelEmitter } from "./label-emitter.js";
import { InMemoryModerationBridgeStore } from "./store.memory.js";
import { queryNativeLabels } from "./label-query.js";

const labelerDid="did:plc:labeler", uri="at://did:plc:alice/app.bsky.feed.post/test";
const now=()=>"2026-12-12T00:00:00.000Z";
const order=BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");
describe("native versioned label signatures",()=>{
  it("signs protocol v1 objects and negations with low-S compact signatures accepted by the pinned ATProto SDK",async()=>{
    const key=await Secp256k1Keypair.create({exportable:true});
    const store=new InMemoryModerationBridgeStore();
    const emitter=createAtLabelEmitter(store,{labelerDid,signingKeyHex:Buffer.from(await key.export()).toString("hex"),now});
    for(let n=0;n<12;n++){
      const row=n===11?await emitter.negate(uri,"spam"):await emitter.emit({uri,val:"spam",cid:"bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a"});
      const {sig,...payload}=row;
      expect(payload.ver).toBe(1);
      expect(sig).toBeInstanceOf(Uint8Array);
      const bytes=Buffer.from(sig as Uint8Array);
      expect(bytes.length).toBe(64);
      expect(BigInt("0x"+bytes.subarray(32).toString("hex"))<=order/2n).toBe(true);
      expect(await verifySignature(key.did(),dagCbor.encode(payload),bytes)).toBe(true);
      expect(await verifySignature(key.did(),dagCbor.encode({...payload,uri:"did:plc:other"}),bytes)).toBe(false);
    }
    const res=await queryNativeLabels(new Request("https://labeler.example/?uriPatterns=*"),store);
    expect(res.status).toBe(200);
    const body=await res.json();
    expect(body.labels).toHaveLength(12);
    const {sig,...payload}=body.labels[0];
    expect(payload.ver).toBe(1);
    expect(await verifySignature(key.did(),dagCbor.encode(payload),Buffer.from(sig.$bytes,"base64"))).toBe(true);
    expect(body.labels[11].neg).toBe(true);
  });
  it("keeps unsigned local candidates distinct and refuses invalid protocol fields before storage",async()=>{
    const store=new InMemoryModerationBridgeStore();
    const emitter=createAtLabelEmitter(store,{labelerDid,now});
    expect(await emitter.emit({uri,val:"spam"})).toMatchObject({ver:1,src:labelerDid});
    expect((await store.listAtLabels()).labels[0]?.sig).toBeUndefined();
    for(const value of [{uri:"not-a-uri",val:"spam"},{uri:"at://did:plc:alice/has space",val:"spam"},{uri,val:""},
      {uri,val:"é".repeat(65)},{uri,val:"spam",exp:"not-a-date"}]){
      await expect(emitter.emit(value)).rejects.toThrow("Invalid label protocol fields");
    }
    expect((await store.listAtLabels()).labels).toHaveLength(1);
    expect(()=>createAtLabelEmitter(store,{labelerDid,signingKeyHex:"00".repeat(32),now})).toThrow();
  });
});

describe("verified binary label stream frame",()=>{
  it("encodes two concatenated DAG-CBOR maps and refuses unauthorized or corrupted evidence",async()=>{
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    const d=privateKey.export({format:"jwk"}).d!;
    const emitter=createAtLabelEmitter(new InMemoryModerationBridgeStore(),{
      labelerDid,signingKeyHex:Buffer.from(d,"base64url").toString("hex"),now});
    const row=await emitter.negate(uri,"spam");
    const authority={did:labelerDid,key:publicKey};
    const frame=encodeVerifiedLabelFrame(42,row,authority);
    const [header,rest]=decodeFirst(frame);
    const [body,trailing]=decodeFirst(rest);
    expect(header).toEqual({op:1,t:"#labels"});
    expect(trailing.length).toBe(0);
    expect(body).toEqual({seq:42,labels:[row]});
    const stored=Buffer.from(row.sig as Uint8Array);
    for(const sig of [stored.toString("base64"),stored.toString("base64url")]){
      expect(encodeVerifiedLabelFrame(42,{...row,sig},authority)).toEqual(frame);
    }
    expect(()=>encodeVerifiedLabelFrame(42,{...row,val:"changed"},authority)).toThrow("Unverified");
    expect(()=>encodeVerifiedLabelFrame(42,{...row,src:"did:plc:other"},authority)).toThrow();
    expect(()=>encodeVerifiedLabelFrame(42,{...row,sig:undefined},authority)).toThrow();
    expect(()=>encodeVerifiedLabelFrame(42,row,{...authority,key:generateKeyPairSync("ec",{namedCurve:"secp256k1"}).publicKey})).toThrow("Unverified");
    const high=Buffer.from(stored);
    const s=BigInt("0x"+high.subarray(32).toString("hex"));
    Buffer.from((order-s).toString(16).padStart(64,"0"),"hex").copy(high,32);
    expect(()=>encodeVerifiedLabelFrame(42,{...row,sig:high},authority)).toThrow("Noncanonical");
    for(const seq of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1])expect(()=>encodeVerifiedLabelFrame(seq,row,authority)).toThrow();
  });
});

describe("bounded verified label history proof",()=>{
  it("suppresses earlier positives even outside cursor page, preserves negations and later positives",async()=>{
    const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
    let timestamp=0;
    const emitter=createAtLabelEmitter(new InMemoryModerationBridgeStore(),{
      labelerDid,signingKeyHex:Buffer.from(privateKey.export({format:"jwk"}).d!,"base64url").toString("hex"),
      now:()=>new Date(Date.UTC(2026,11,12)+timestamp).toISOString()});
    const authority={did:labelerDid,key:publicKey};
    const label1=await emitter.emit({uri,val:"spam",cid:"bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a"});
    timestamp=1;
    const other=await emitter.emit({uri,val:"other"});
    timestamp=2;
    const neg=await emitter.negate(uri,"spam");
    timestamp=3;
    const newer=await emitter.emit({uri,val:"spam"});
    timestamp=2;
    const equal=await emitter.emit({uri,val:"spam"});
    timestamp=1;
    const older=await emitter.emit({uri,val:"spam"});
    const labels=[label1,other,neg,newer,equal,older];
    const reader=async(cursor:number,limit:number)=>({
      head:labels.length,cursor:Math.min(cursor+limit,labels.length),
      events:labels.slice(cursor,cursor+limit).map((label,i)=>({seq:cursor+i+1,label}))
    });
    const full=await proveVerifiedLabelBackfill(reader,authority);
    expect(full.head).toBe(6);
    expect(full.events.map(e=>e.seq)).toEqual([2,3,4]);
    expect((await proveVerifiedLabelBackfill(reader,authority,3)).events.map(e=>e.seq)).toEqual([4]);
    await expect(proveVerifiedLabelBackfill(reader,authority,7)).rejects.toThrow("ahead");
    await expect(proveVerifiedLabelBackfill(async()=>({head:2049,cursor:0,events:[]}),authority)).rejects.toThrow("bound");
    await expect(proveVerifiedLabelBackfill(async(c,l)=>({...await reader(c,l),head:c===0?6:7}),authority)).rejects.toThrow("changed");
    await expect(proveVerifiedLabelBackfill(async(c,l)=>{
      const p=await reader(c,l);
      return {...p,events:p.events.map(e=>e.seq===3?{...e,label:{...e.label,neg:false}}:e)};
    },authority)).rejects.toThrow("Unverified");
    await expect(proveVerifiedLabelBackfill(async(c,l)=>{
      const p=await reader(c,l);
      return {...p,events:p.events.map(e=>e.seq===3?{...e,seq:4}:e)};
    },authority)).rejects.toThrow("Noncontiguous");
    expect(await proveVerifiedLabelBackfill(async()=>({head:0,cursor:0,events:[]}),authority)).toEqual({head:0,events:[]});
  });
});

describe("external subscription frame admission", () => {
  it("verifies every label before admitting the remote sequence", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
    const emitter = createAtLabelEmitter(new InMemoryModerationBridgeStore(), {
      labelerDid, signingKeyHex: Buffer.from(privateKey.export({ format: "jwk" }).d!, "base64url").toString("hex"), now });
    const positive = await emitter.emit({ uri, val: "spam" });
    const negative = await emitter.negate(uri, "spam");
    const authority = { did: labelerDid, key: publicKey };
    const header = { op: 1, t: "#labels" };
    const frame = (body: unknown, h: unknown = header) =>
      Buffer.concat([dagCbor.encode(h), dagCbor.encode(body)]);
    expect(decodeVerifiedExternalLabelFrame(encodeVerifiedLabelFrame(7, positive, authority), authority))
      .toEqual({ seq: 7, labels: [positive] });
    expect(decodeVerifiedExternalLabelFrame(frame({ seq: 19, labels: [positive, negative] }), authority))
      .toEqual({ seq: 19, labels: [positive, negative] });
    for (const body of [
      { seq: 19, labels: [positive, { ...negative, val: "changed" }] },
      { seq: 19, labels: [{ ...positive, src: "did:plc:other" }] },
      { seq: 19, labels: [{ ...positive, sig: Buffer.from(positive.sig as Uint8Array).toString("base64") }] },
      { seq: 19, labels: [{ ...positive, extra: true }] },
      { seq: 19, labels: [positive], extra: true },
      { seq: 0, labels: [positive] },
      { seq: Number.MAX_SAFE_INTEGER + 1, labels: [positive] },
      { seq: 19, labels: [] },
      { seq: 19, labels: Array.from({length: MAX_EXTERNAL_LABELS_PER_FRAME + 1}, () => positive) },
    ]) expect(() => decodeVerifiedExternalLabelFrame(frame(body), authority)).toThrow();
    expect(() => decodeVerifiedExternalLabelFrame(frame({ name: "OutdatedCursor" }, { op: 1, t: "#info" }), authority)).toThrow();
    expect(() => decodeVerifiedExternalLabelFrame(frame({ error: "FutureCursor" }, { op: -1 }), authority)).toThrow();
    expect(() => decodeVerifiedExternalLabelFrame(Buffer.concat([frame({ seq: 19, labels: [positive] }), Buffer.from([0])]), authority)).toThrow();
    expect(() => decodeVerifiedExternalLabelFrame(new Uint8Array(MAX_EXTERNAL_LABEL_FRAME_BYTES + 1), authority)).toThrow();
    expect(() => decodeVerifiedExternalLabelFrame(frame({ seq: 19, labels: [positive] }), {
      ...authority, key: generateKeyPairSync("ec", { namedCurve: "secp256k1" }).publicKey,
    })).toThrow();
  });
});
