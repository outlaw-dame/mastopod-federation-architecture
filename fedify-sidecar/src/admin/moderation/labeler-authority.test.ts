import {describe,expect,it} from "vitest";
import {ECDH,generateKeyPairSync,sign,verify} from "node:crypto";
import {base58btc} from "multiformats/bases/base58";
import {selectLabelerAuthority} from "./labeler-authority.js";

const did="did:plc:abcdefghijklmnopqrstuvwx";
function fixture(){
  const {privateKey,publicKey}=generateKeyPairSync("ec",{namedCurve:"secp256k1"});
  const jwk=publicKey.export({format:"jwk"});
  const point=Buffer.concat([Buffer.from([4]),Buffer.from(jwk.x!,"base64url"),Buffer.from(jwk.y!,"base64url")]);
  const compressed=Buffer.from(ECDH.convertKey(point,"secp256k1",undefined,undefined,"compressed"));
  const multibase=base58btc.encode(Buffer.concat([Buffer.from([0xe7,1]),compressed]));
  const method={id:did+"#atproto_label",type:"Multikey",controller:did,publicKeyMultibase:multibase};
  const service={id:did+"#atproto_labeler",type:"AtprotoLabeler",serviceEndpoint:"https://labeler.example:8443"};
  return {privateKey,publicKey,method,service,doc:{id:did,verificationMethod:[method],service:[service]}};
}
describe("exact labeler authority selection",()=>{
  it("selects only the designated multikey and service, with real public-key verification",()=>{
    const {privateKey,publicKey,method,service,doc}=fixture();
    const authority=selectLabelerAuthority(did,doc);
    expect(authority.key.equals(publicKey)).toBe(true);
    expect(authority.keyId).toBe(did+"#atproto_label");
    expect(authority.endpoint).toBe("https://labeler.example:8443");
    expect(Object.isFrozen(authority)).toBe(true);
    const bytes=Buffer.from("label proof");
    const signature=sign("sha256",bytes,privateKey);
    expect(verify("sha256",bytes,authority.key,signature)).toBe(true);
    expect(selectLabelerAuthority(did,{...doc,verificationMethod:[{...method,id:"#atproto_label"}],
      service:[{...service,id:"#atproto_labeler"}]}).key.equals(publicKey)).toBe(true);
  });
  it("refuses a missing label key, foreign controller, ambiguous references, malformed keys and unsafe endpoint syntax",()=>{
    const {method,service,doc}=fixture();
    const mutations=[
      {...doc,id:"did:plc:zyxwvutsrqponmlkjihgfedc"},
      {...doc,verificationMethod:[{...method,id:did+"#atproto"}]},
      {...doc,verificationMethod:[{...method,id:"did:plc:zyxwvutsrqponmlkjihgfedc#atproto_label"}]},
      {...doc,verificationMethod:[method,{...method,id:"#atproto_label"}]},
      {...doc,verificationMethod:[{...method,controller:"did:plc:zyxwvutsrqponmlkjihgfedc"}]},
      {...doc,verificationMethod:[{...method,publicKeyJwk:{kty:"EC"}}]},
      {...doc,verificationMethod:[{...method,publicKeyMultibase:base58btc.encode(Buffer.alloc(35))}]},
      {...doc,verificationMethod:[{...method,publicKeyMultibase:base58btc.encode(Buffer.concat([Buffer.from([0xe7,1,2]),Buffer.alloc(32,255)]))}]},
      {...doc,service:[service,{...service,id:"#atproto_labeler"}]},
      {...doc,service:[{...service,id:did+"#atproto_pds"}]},
      ...["http://labeler.example","https://user@labeler.example","https://labeler.example/path",
        "https://labeler.example/?q=1","https://labeler.example/#x","https://labeler.example\\path",
        "https://labeler.example/../","https://labeler.example "].map(serviceEndpoint=>({...doc,service:[{...service,serviceEndpoint}]}))
    ];
    for(const bad of mutations)expect(()=>selectLabelerAuthority(did,bad)).toThrow();
  });
});
