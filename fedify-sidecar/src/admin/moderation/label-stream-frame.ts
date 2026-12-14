import { createVerify, type KeyObject } from "node:crypto";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { K256_ORDER, decodeCompactLabelSignature, toCanonicalLabelObject } from "./label-signature.js";
import type { AtLabel } from "./types.js";

const DID = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/u;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
function date(value:unknown):boolean {
  return typeof value==="string" && value.length<=64 && DATETIME.test(value) && Number.isFinite(Date.parse(value));
}

/** Isolated wire primitive, not a public subscription. The caller must
 * independently resolve and authenticate the labeler's #atproto_label key.
 * A local key or a matching claimed DID alone does not establish authority.
 * Only k256 keys are supported by the existing local emitter.
 */
export function verifySignedLabel(label:AtLabel,authority:{did:string;key:KeyObject}):{
  payload:Record<string,unknown>; signature:Uint8Array
} {
  if(!label||label.ver!==1||typeof label.src!=="string"||label.src!==authority.did||
    label.src.length>2048||!DID.test(label.src)||typeof label.uri!=="string"||Buffer.byteLength(label.uri)>2048||
    !(DID.test(label.uri)||/^at:\/\/[^/\s\x00-\x1f\x7f]+\/[^/\s\x00-\x1f\x7f]+\/[^/?#\s\x00-\x1f\x7f]+$/u.test(label.uri))||
    typeof label.val!=="string"||!label.val||Buffer.byteLength(label.val)>128||!date(label.cts)||
    (label.exp!==undefined&&!date(label.exp))||(label.neg!==undefined&&typeof label.neg!=="boolean"))
    throw new Error("Invalid label stream fields");
  if(label.cid!==undefined){
    if(typeof label.cid!=="string"||label.cid.length>256)throw new Error("Invalid label CID");
    CID.parse(label.cid);
  }
  const key=authority.key;
  if(key.type!=="public"||key.asymmetricKeyType!=="ec"||key.asymmetricKeyDetails?.namedCurve!=="secp256k1")
    throw new Error("Unsupported label verification key");
  const bytes=decodeCompactLabelSignature(label.sig);
  const r=BigInt("0x"+bytes.subarray(0,32).toString("hex"));
  const s=BigInt("0x"+bytes.subarray(32).toString("hex"));
  if(r<=0n||r>=K256_ORDER||s<=0n||s>K256_ORDER/2n)throw new Error("Noncanonical label signature");
  const payload=toCanonicalLabelObject(label);
  const verifier=createVerify("sha256");
  verifier.update(dagCbor.encode(payload));
  verifier.end();
  if(!verifier.verify({key,dsaEncoding:"ieee-p1363"},bytes))throw new Error("Unverified label signature");
  return {payload,signature:new Uint8Array(bytes)};
}

export function encodeVerifiedLabelFrame(seq:number,label:AtLabel,authority:{did:string;key:KeyObject}):Uint8Array {
  if(!Number.isSafeInteger(seq)||seq<=0)throw new Error("Invalid label sequence");
  const {payload,signature}=verifySignedLabel(label,authority);
  const header=dagCbor.encode({op:1,t:"#labels"});
  const body=dagCbor.encode({seq,labels:[{...payload,sig:signature}]});
  return Buffer.concat([header,body]);
}
