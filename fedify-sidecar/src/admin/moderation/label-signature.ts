import type { AtLabel } from "./types.js";
export const K256_ORDER = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");

export function toCanonicalLabelObject(label: Omit<AtLabel, "sig">): Record<string, unknown> {
  if (label.ver !== 1) throw new Error("Label signature requires protocol version 1");
  const sortedKeys: (keyof typeof label)[] = ["ver", "src", "uri", "cid", "val", "neg", "cts", "exp"];
  const out: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const value = label[key];
    if (value !== undefined) out[key as string] = value;
  }
  return out;
}


export function decodeCompactLabelSignature(signature: AtLabel["sig"]): Buffer {
  let bytes: Buffer;
  if(signature instanceof Uint8Array)bytes=Buffer.from(signature);
  else if(typeof signature==="string" && signature.length<=88 && /^[A-Za-z0-9+/_-]+={0,2}$/u.test(signature)){
    bytes=Buffer.from(signature,"base64");
    const plain=signature.replace(/=+$/u,"").replace(/-/gu,"+").replace(/_/gu,"/");
    if(bytes.toString("base64").replace(/=+$/u,"")!==plain)throw new Error("Invalid label signature encoding");
  } else throw new Error("Invalid label signature");
  if(bytes.length!==64)throw new Error("Invalid label signature length");
  return bytes;
}
