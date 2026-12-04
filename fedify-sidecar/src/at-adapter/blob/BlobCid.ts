/**
 * ATProto blob CIDs.
 *
 * The blob spec (https://atproto.com/specs/blob) blesses one CID type for
 * blobs: CIDv1 (0x01), multicodec `raw` (0x55), multihash `sha2-256` (0x12,
 * 32 bytes), written as base32 with the `b` prefix. So a blob CID is the
 * SHA-256 of the exact blob bytes, re-encoded:
 *
 *   "b" + base32lower(0x01 0x55 0x12 0x20 || sha256(bytes))   -> "bafkrei..."
 *
 * That is the same SHA-256 the media pipeline already keys its objects by, so
 * the CID can be derived from the existing key without rehashing.
 */

import { createHash } from "node:crypto";
import { CID } from "multiformats/cid";
import * as Digest from "multiformats/hashes/digest";

export const RAW_CODEC = 0x55;
export const SHA2_256_CODE = 0x12;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function rawBlobCidFromSha256Hex(hex: string): string {
  const normalized = hex.toLowerCase();
  if (!SHA256_HEX.test(normalized)) {
    throw new Error("rawBlobCidFromSha256Hex requires a 64-character hex SHA-256 digest");
  }
  const digest = Digest.create(SHA2_256_CODE, Uint8Array.from(Buffer.from(normalized, "hex")));
  return CID.createV1(RAW_CODEC, digest).toString();
}

export function rawBlobCidFromBytes(bytes: Uint8Array): string {
  return rawBlobCidFromSha256Hex(sha256Hex(bytes));
}

/**
 * Returns the SHA-256 hex digest a blob CID names, or null when the string is
 * not a CIDv1/raw/sha2-256 CID (the only blob CID type accepted here).
 */
export function sha256HexFromRawBlobCid(cid: string): string | null {
  let parsed: CID;
  try {
    parsed = CID.parse(cid);
  } catch {
    return null;
  }
  if (
    parsed.version !== 1 ||
    parsed.code !== RAW_CODEC ||
    parsed.multihash.code !== SHA2_256_CODE ||
    parsed.multihash.digest.length !== 32
  ) {
    return null;
  }
  // Only the canonical base32 string form is accepted, so one blob has one name.
  if (parsed.toString() !== cid) {
    return null;
  }
  return Buffer.from(parsed.multihash.digest).toString("hex");
}
