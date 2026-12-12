import {describe,expect,it,vi} from "vitest";
import {Readable} from "node:stream";
import type {Dispatcher} from "undici";
import {labelerDidDocumentUrl,resolveFreshLabelerAuthority} from "./labeler-did-resolution.js";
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

describe("fresh labeler DID authority resolution",()=>{
  function response(doc:unknown,status=200,headers:Record<string,string>={"content-type":"application/did+json"}){
    const body=Readable.from([Buffer.from(JSON.stringify(doc))]);
    const destroy=vi.spyOn(body,"destroy");
    return {body,destroy,value:{statusCode:status,headers,body} as unknown as Dispatcher.ResponseData};
  }
  it("uses only canonical method-specific HTTPS URLs and refuses local/path/port/unsupported identifiers",()=>{
    expect(labelerDidDocumentUrl(did)).toBe("https://plc.directory/"+did);
    expect(labelerDidDocumentUrl("did:web:labeler.example.com")).toBe("https://labeler.example.com/.well-known/did.json");
    for(const invalid of ["did:plc:short","did:plc:ABCDEFGHIJKLMNOPQRSTUVWX","did:web:localhost","did:web:127.0.0.1",
      "did:web:labeler.example.com%3A8443","did:web:labeler.example.com:actor","did:web:Labeler.example.com",
      "did:web:labeler.local","did:web:user@labeler.example.com","did:key:zabc"])
      expect(()=>labelerDidDocumentUrl(invalid)).toThrow();
  });
  it("performs a fresh request every time and refuses identity mismatch, redirects and malformed response bounds",async()=>{
    const {doc,publicKey}=fixture();
    const request=vi.fn(async()=>response(doc).value);
    expect((await resolveFreshLabelerAuthority(did,{request})).key.equals(publicKey)).toBe(true);
    expect((await resolveFreshLabelerAuthority(did,{request})).key.equals(publicKey)).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.length).toBe(2);
    const redirect=response(doc,302,{"location":"https://other.example.com/did.json"});
    await expect(resolveFreshLabelerAuthority(did,{request:async()=>redirect.value})).rejects.toThrow("HTTP status 302");
    expect(redirect.destroy).toHaveBeenCalled();
    const bad=response(doc,200,{"content-type":"application/json","content-length":"65537"});
    await expect(resolveFreshLabelerAuthority(did,{request:async()=>bad.value})).rejects.toThrow("byte limit");
    expect(bad.destroy).toHaveBeenCalled();
    await expect(resolveFreshLabelerAuthority(did,{request:async()=>response({...doc,id:"did:web:other.example.com"}).value})).rejects.toThrow();
    await expect(resolveFreshLabelerAuthority(did,{request:async()=>response({oversized:"x".repeat(65537)}).value})).rejects.toThrow("byte limit");
    await expect(resolveFreshLabelerAuthority(did,{request:async()=>response(doc,200,{"content-type":"text/html"}).value})).rejects.toThrow("response type");
  });
  it("bounds a stalled DNS/headers transport and destroys a response that arrives after timeout",async()=>{
    const {doc}=fixture(),late=response(doc);
    let complete:((value:Dispatcher.ResponseData)=>void)|undefined;
    const request=vi.fn(()=>new Promise<Dispatcher.ResponseData>(resolve=>{complete=resolve;}));
    await expect(resolveFreshLabelerAuthority(did,{request,timeoutMs:10})).rejects.toThrow("deadline exceeded");
    complete!(late.value);
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(late.destroy).toHaveBeenCalled();
  });
  it("bounds a response body which never completes",async()=>{
    const body=new Readable({read(){}});
    const destroy=vi.spyOn(body,"destroy");
    const value={statusCode:200,headers:{"content-type":"application/did+json"},body} as unknown as Dispatcher.ResponseData;
    await expect(resolveFreshLabelerAuthority(did,{request:async()=>value,timeoutMs:10})).rejects.toThrow("deadline exceeded");
    expect(destroy).toHaveBeenCalled();
  });
});
