import { createPublicKey, ECDH, type KeyObject } from "node:crypto";
import { base58btc } from "multiformats/bases/base58";
import { ensureValidDid } from "@atproto/syntax";

function record(value:unknown): value is Record<string,unknown>{
  return Boolean(value)&&typeof value==="object"&&!Array.isArray(value);
}
function exactEntry(doc:Record<string,unknown>,property:string,did:string,fragment:string){
  const entries=doc[property];
  if(!Array.isArray(entries)||entries.length>64||entries.some(e=>!record(e)))
    throw new Error("Invalid labeler DID document entries");
  const matches=entries.filter(e=>e["id"]===fragment||e["id"]===did+fragment);
  if(matches.length!==1)throw new Error("Missing or ambiguous labeler DID entry");
  return matches[0] as Record<string,unknown>;
}
// RFC 5480 EC SubjectPublicKeyInfo for a compressed secp256k1 point.
// Native OpenSSL validates the point before constructing the public key.
const K256_SPKI=Buffer.from("3036301006072a8648ce3d020106052b8104000a032200","hex");

export interface LabelerAuthority {
  did:string;
  keyId:string;
  key:KeyObject;
  publicKeyMultibase:string;
  endpoint:string;
}

/**
 * Select exactly the protocol-designated key and service from an already
 * authenticated DID document. Never fall back to a repo or general assertion
 * key, even if it could verify a label. No network I/O or cache here: the
 * caller must establish document provenance/freshness, key-rotation fences
 * and pinned public egress before using the endpoint. Local k256 support only.
 */
export function selectLabelerAuthority(did:string,document:unknown):Readonly<LabelerAuthority>{
  ensureValidDid(did);
  if(did.length>320||!record(document)||document["id"]!==did)throw new Error("Mismatched labeler DID document");
  const method=exactEntry(document,"verificationMethod",did,"#atproto_label");
  if(method["type"]!=="Multikey"||method["controller"]!==did||
    method["publicKeyJwk"]!==undefined||method["publicKeyPem"]!==undefined||
    method["publicKeyBase58"]!==undefined)
    throw new Error("Invalid labeler verification method");
  const multibase=method["publicKeyMultibase"];
  if(typeof multibase!=="string"||multibase.length>100||!/^z[1-9A-HJ-NP-Za-km-z]+$/u.test(multibase))
    throw new Error("Invalid labeler multibase key");
  const bytes=base58btc.decode(multibase);
  if(base58btc.encode(bytes)!==multibase||bytes.length!==35||bytes[0]!==0xe7||bytes[1]!==0x01||
    (bytes[2]!==2&&bytes[2]!==3))throw new Error("Unsupported labeler public key");
  const point=Buffer.from(ECDH.convertKey(bytes.subarray(2),"secp256k1",undefined,undefined,"compressed"));
  const key=createPublicKey({key:Buffer.concat([K256_SPKI,point]),format:"der",type:"spki"});
  if(key.type!=="public"||key.asymmetricKeyDetails?.namedCurve!=="secp256k1")
    throw new Error("Invalid labeler public key");
  const service=exactEntry(document,"service",did,"#atproto_labeler");
  const raw=service["serviceEndpoint"];
  if(service["type"]!=="AtprotoLabeler"||typeof raw!=="string"||raw.length>2048||
    !/^https:\/\/[^/?#\\\s\x00-\x1f\x7f]+\/?$/u.test(raw))
    throw new Error("Invalid labeler service endpoint");
  const url=new URL(raw);
  if(url.protocol!=="https:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash)
    throw new Error("Invalid labeler service endpoint");
  return Object.freeze({did,keyId:did+"#atproto_label",key,publicKeyMultibase:multibase,endpoint:url.origin});
}
