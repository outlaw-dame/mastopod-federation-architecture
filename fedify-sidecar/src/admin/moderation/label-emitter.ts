import type { AtLabel, AtLabelEmitter, ModerationBridgeStore } from "./types.js";
import { createECDH, createPrivateKey, createSign, KeyObject } from "node:crypto";
import * as dagCbor from "@ipld/dag-cbor";
import { K256_ORDER, toCanonicalLabelObject } from "./label-signature.js";

type NodeJsonWebKey = import("node:crypto").JsonWebKey;

// ---------------------------------------------------------------------------
// AT Label Emitter
//
// Responsible for creating and storing AT Protocol label records.
//
// Security and accuracy note:
//   Labels are encoded as DAG-CBOR and signed with secp256k1 using ECDSA
//   SHA-256, serialized as IEEE P1363 64-byte signatures (r || s), matching
//   AT Protocol expectations for byte signatures.
// ---------------------------------------------------------------------------

function normalizePrivateKeyHex(raw: string): Buffer {
  const cleaned = raw.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    throw new Error("MODERATION_LABELER_SIGNING_KEY_HEX must be exactly 32 bytes (64 hex chars)");
  }
  return Buffer.from(cleaned, "hex");
}

function toBase64Url(input: Buffer): string {
  return input.toString("base64url");
}

function createSecp256k1Jwk(privateKey: Buffer): NodeJsonWebKey {
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(privateKey);
  const publicKey = ecdh.getPublicKey(undefined, "uncompressed");
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error("Unable to derive valid uncompressed secp256k1 public key");
  }

  const x = publicKey.subarray(1, 33);
  const y = publicKey.subarray(33, 65);

  return {
    kty: "EC",
    crv: "secp256k1",
    d: toBase64Url(privateKey),
    x: toBase64Url(x),
    y: toBase64Url(y),
  };
}

function createSecp256k1KeyObject(privateKeyHex: string): KeyObject {
  const privateKey = normalizePrivateKeyHex(privateKeyHex);
  try {
    const jwk = createSecp256k1Jwk(privateKey);
    return createPrivateKey({ key: jwk, format: "jwk" });
  } finally {
    privateKey.fill(0);
  }
}

// The native OpenSSL ECDSA signer may emit a high-S signature. ATProto's
// compact k256 signatures require the canonical low-S form. Normalize only
// the S scalar of the native signature, never rehash or mutate signed fields.
function canonicalCompactSignature(signature: Buffer): Uint8Array {
  if (signature.length !== 64) throw new Error("Invalid native label signature length");
  const r = BigInt("0x" + signature.subarray(0,32).toString("hex"));
  const s = BigInt("0x" + signature.subarray(32).toString("hex"));
  if (r <= 0n || r >= K256_ORDER || s <= 0n || s >= K256_ORDER) throw new Error("Invalid native label signature scalar");
  if (s > K256_ORDER / 2n) {
    Buffer.from((K256_ORDER-s).toString(16).padStart(64,"0"),"hex").copy(signature,32);
  }
  return new Uint8Array(signature);
}

function signLabel(label: Omit<AtLabel, "sig">, keyObject: KeyObject): Uint8Array {
  const payload = dagCbor.encode(toCanonicalLabelObject(label));
  const signer = createSign("sha256");
  signer.update(Buffer.from(payload));
  signer.end();
  const signature = signer.sign({ key: keyObject, dsaEncoding: "ieee-p1363" });
  return canonicalCompactSignature(signature);
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createAtLabelEmitter(
  store: Pick<ModerationBridgeStore,"addAtLabel">,
  opts: {
    labelerDid: string;
    signingKeyHex?: string;
    /** Internal signer adapter; must return canonical compact signature. */
    signPayload?: (payload:Uint8Array)=>Promise<Uint8Array>;
    now?: () => string;
  },
): AtLabelEmitter {
  if(opts.signingKeyHex&&opts.signPayload)throw new Error("Ambiguous label signing authority");
  const now = opts.now ?? (() => new Date().toISOString());
  const signingKeyObject = opts.signingKeyHex ? createSecp256k1KeyObject(opts.signingKeyHex) : null;

  async function buildLabel(
    params: { uri: string; cid?: string; val: string; neg?: boolean; exp?: string },
  ): Promise<AtLabel> {
    const base: Omit<AtLabel, "sig"> = {
      ver: 1,
      src: opts.labelerDid,
      uri: params.uri,
      ...(params.cid ? { cid: params.cid } : {}),
      val: params.val,
      ...(params.neg ? { neg: true } : {}),
      cts: now(),
      ...(params.exp ? { exp: params.exp } : {}),
    };

    // Never sign malformed/unbounded protocol objects. A local unsigned
    // label remains internal candidate evidence, not a transferable signature.
    if (!/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/u.test(base.src) ||
        typeof base.uri !== "string" || !/^[a-z][a-z0-9+.-]*:[^\s\x00-\x1f\x7f]+$/iu.test(base.uri) ||
        Buffer.byteLength(base.uri)>2048 || typeof base.val!=="string" || !base.val || Buffer.byteLength(base.val)>128 ||
        typeof base.cts!=="string" || !Number.isFinite(Date.parse(base.cts)) ||
        (base.exp!==undefined && (typeof base.exp!=="string" || !Number.isFinite(Date.parse(base.exp)))) ||
        (base.cid!==undefined && (typeof base.cid!=="string" || !base.cid || Buffer.byteLength(base.cid)>256))) {
      throw new Error("Invalid label protocol fields");
    }
    let sig: Uint8Array | undefined;
    if (signingKeyObject) {
      sig = signLabel(base, signingKeyObject);
    } else if(opts.signPayload){
      const signed=await opts.signPayload(dagCbor.encode(toCanonicalLabelObject(base)));
      if(!(signed instanceof Uint8Array)||signed.byteLength!==64)throw new Error("Invalid external label signature");
      sig=new Uint8Array(signed);
    }

    return sig ? { ...base, sig } : base;
  }

  return {
    async emit(params) {
      const label = await buildLabel(params);
      await store.addAtLabel(label);
      return label;
    },

    async negate(uri, val) {
      const label = await buildLabel({ uri, val, neg: true });
      await store.addAtLabel(label);
      return label;
    },
  };
}
