import { describe, expect, it } from "vitest";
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
