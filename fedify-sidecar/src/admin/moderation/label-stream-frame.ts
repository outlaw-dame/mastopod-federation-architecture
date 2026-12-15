import { createVerify, type KeyObject } from "node:crypto";
import { decodeFirst } from "cborg";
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

export const MAX_EXTERNAL_LABEL_FRAME_BYTES = 256 * 1024;
export const MAX_EXTERNAL_LABELS_PER_FRAME = 128;
const LABEL_FIELDS = new Set(["ver","src","uri","cid","val","neg","cts","exp","sig"]);
const DECODE_OPTIONS = { strict: true, allowUndefined: false, allowIndefinite: false,
  allowNaN: false, allowInfinity: false, allowBigInt: false, rejectDuplicateMapKeys: true };
function exactMap(value: unknown, keys: ReadonlySet<string>): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Uint8Array ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw Error("Invalid label frame map");
  }
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !keys.has(key))) throw Error("Unexpected label frame field");
  return row;
}

/** Admit an entire external subscription batch or none of it. The source
 * authority must have been authenticated independently. Sequence is a remote
 * cursor, NOT signed by individual labels and NOT proof of gap-free history.
 * Control/error frames require an explicit recovery path, never a cursor write.
 */
export function decodeVerifiedExternalLabelFrame(
  bytes: Uint8Array, authority: { did: string; key: KeyObject },
): { seq: number; labels: AtLabel[] } {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 ||
      bytes.byteLength > MAX_EXTERNAL_LABEL_FRAME_BYTES) throw Error("External label frame byte bound");
  const [rawHeader, rest] = decodeFirst(bytes, DECODE_OPTIONS);
  const header = exactMap(rawHeader, new Set(["op", "t"]));
  if (header["op"] !== 1 || header["t"] !== "#labels" || !rest.byteLength)
    throw Error("External label frame is not a labels message");
  const [rawBody, trailing] = decodeFirst(rest, DECODE_OPTIONS);
  const body = exactMap(rawBody, new Set(["seq","labels"]));
  const seq = body["seq"], rows = body["labels"];
  if (trailing.byteLength || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0 ||
      !Array.isArray(rows) || rows.length === 0 || rows.length > MAX_EXTERNAL_LABELS_PER_FRAME)
    throw Error("Invalid external label frame batch");
  const labels = rows.map(value => {
    const row = exactMap(value, LABEL_FIELDS);
    if (!(row["sig"] instanceof Uint8Array)) throw Error("External label signature must be bytes");
    // The shared verifier checks every signed field and exact source DID.
    // Reconstruct from the verified canonical payload; retain no untrusted extras.
    const { payload, signature } = verifySignedLabel(row as unknown as AtLabel, authority);
    return { ...payload, sig: signature } as unknown as AtLabel;
  });
  return { seq, labels };
}
