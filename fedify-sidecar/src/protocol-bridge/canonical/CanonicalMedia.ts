/**
 * Canonical media identity.
 *
 * ActivityPub and ATProto are equal projections of one canonical post, so a
 * post's media must be one canonical asset that both protocols point at:
 *
 *   sha256 (hex) of the exact bytes published
 *     -> ActivityPub: attachment.digestMultibase = multibase(multihash(sha2-256))
 *     -> ATProto:     blob ref CID = CIDv1(raw, multihash(sha2-256))
 *
 * Both are re-encodings of the same digest, so a reader of either protocol can
 * check it holds the same bytes as the other.
 *
 * Three different identifiers used to share one `cid` field. They are now
 * separate, because they are not interchangeable:
 *
 *   blobCid  ATProto blob CID (CIDv1, raw 0x55, sha2-256). Only this may go in
 *            a record's blob ref, and only for bytes our blob store holds.
 *   ipfsCid  An IPFS CID of a pinned copy (any version/codec, usually dag-pb
 *            UnixFS from Filebase). Only for FEP-1311 `ipfs://` URLs.
 *   sha256   Canonical media asset key; the media pipeline stores the bytes
 *            under it.
 *
 * Intents serialized before this split carry only `cid`. `legacyCidKind`
 * classifies it: a CIDv1/raw/sha2-256 string is a blob CID (that is what the
 * ATProto translators wrote), anything else is an IPFS CID.
 */

import { base58btc } from "multiformats/bases/base58";
import {
  rawBlobCidFromSha256Hex,
  sha256HexFromRawBlobCid,
} from "../../at-adapter/blob/BlobCid.js";
import type { CanonicalAttachment } from "./CanonicalContent.js";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function normalizeSha256Hex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return SHA256_HEX.test(normalized) ? normalized : null;
}

/** multibase(base58btc) of a sha2-256 multihash, the FEP-1311 / Data Integrity form. */
export function sha256HexToDigestMultibase(sha256Hex: string | null | undefined): string | null {
  const normalized = normalizeSha256Hex(sha256Hex);
  if (!normalized) return null;
  const multihash = new Uint8Array(34);
  multihash[0] = 0x12;
  multihash[1] = 0x20;
  multihash.set(Buffer.from(normalized, "hex"), 2);
  return base58btc.encode(multihash);
}

/**
 * Reads a sha2-256 digest from digestMultibase. Accepts the standard form
 * (multibase of a multihash: `z` base58btc, `u` base64url, `b` base32,
 * `f` base16) and, for records written by older code, a `u`-prefixed bare
 * 32-byte digest without the multihash header.
 */
export function sha256HexFromDigestMultibase(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 2) return null;
  let bytes: Uint8Array | null = null;
  try {
    switch (trimmed[0]) {
      case "z":
        bytes = base58btc.decode(trimmed);
        break;
      case "u":
        bytes = new Uint8Array(Buffer.from(trimmed.slice(1), "base64url"));
        break;
      case "f":
        bytes = /^[0-9a-fA-F]+$/.test(trimmed.slice(1))
          ? new Uint8Array(Buffer.from(trimmed.slice(1), "hex"))
          : null;
        break;
      case "b":
        bytes = decodeBase32Lower(trimmed.slice(1));
        break;
      default:
        return null;
    }
  } catch {
    return null;
  }
  if (!bytes) return null;
  if (bytes.length === 34 && bytes[0] === 0x12 && bytes[1] === 0x20) {
    return Buffer.from(bytes.subarray(2)).toString("hex");
  }
  if (bytes.length === 32) {
    return Buffer.from(bytes).toString("hex");
  }
  return null;
}

function decodeBase32Lower(input: string): Uint8Array | null {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of input.toLowerCase()) {
    const index = alphabet.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function isRawBlobCid(value: unknown): value is string {
  return typeof value === "string" && sha256HexFromRawBlobCid(value.trim()) !== null;
}

export function legacyCidKind(cid: string | null | undefined): "blob" | "ipfs" | null {
  if (typeof cid !== "string" || !cid.trim()) return null;
  return isRawBlobCid(cid.trim()) ? "blob" : "ipfs";
}

type MediaIdentityFields = Pick<
  CanonicalAttachment,
  "cid" | "blobCid" | "ipfsCid" | "sha256" | "digestMultibase"
>;

/** The ATProto blob CID named by this attachment, or null. Never an IPFS CID. */
export function attachmentBlobCid(attachment: MediaIdentityFields): string | null {
  if (isRawBlobCid(attachment.blobCid)) return attachment.blobCid.trim();
  if (attachment.blobCid == null && legacyCidKind(attachment.cid) === "blob") {
    return attachment.cid!.trim();
  }
  return null;
}

/** The IPFS CID of a pinned copy, or null. Never derived from an ATProto blob CID. */
export function attachmentIpfsCid(attachment: MediaIdentityFields): string | null {
  if (typeof attachment.ipfsCid === "string" && attachment.ipfsCid.trim()) {
    return attachment.ipfsCid.trim();
  }
  if (attachment.ipfsCid == null && attachment.blobCid == null && legacyCidKind(attachment.cid) === "ipfs") {
    return attachment.cid!.trim();
  }
  return null;
}

/** SHA-256 (hex) of the canonical bytes: the shared media asset key. */
export function attachmentSha256(attachment: MediaIdentityFields): string | null {
  return normalizeSha256Hex(attachment.sha256)
    ?? (attachmentBlobCid(attachment) ? sha256HexFromRawBlobCid(attachmentBlobCid(attachment)!) : null)
    ?? sha256HexFromDigestMultibase(attachment.digestMultibase);
}

/** digestMultibase for the ActivityPub side, from whatever identity the attachment carries. */
export function attachmentDigestMultibase(attachment: MediaIdentityFields): string | null {
  // A digest the author published is kept as published (it may use another
  // hash function); one is derived only when none was given.
  if (typeof attachment.digestMultibase === "string" && attachment.digestMultibase.trim()) {
    return attachment.digestMultibase.trim();
  }
  return sha256HexToDigestMultibase(attachmentSha256(attachment));
}

/** ATProto blob CID for canonical bytes with this SHA-256. */
export function blobCidForSha256(sha256Hex: string): string {
  return rawBlobCidFromSha256Hex(sha256Hex);
}
