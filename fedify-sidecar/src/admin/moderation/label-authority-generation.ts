import {createHash,type KeyObject} from "node:crypto";

export type LabelAuthorityKey={did:string;key:KeyObject};
/** Public-key identity only, never secret material or caller-chosen generation. */
export function labelAuthorityGeneration(authority:LabelAuthorityKey){
  if(typeof authority.did!=="string"||authority.did.length>2048||
    !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/u.test(authority.did)||
    authority.key.type!=="public"||authority.key.asymmetricKeyDetails?.namedCurve!=="secp256k1")
    throw new Error("Unsupported label authority");
  const {x,y}=authority.key.export({format:"jwk"});
  if(!x||!y)throw new Error("Missing label authority coordinates");
  return createHash("sha256").update(JSON.stringify([authority.did,x,y])).digest("hex");
}
