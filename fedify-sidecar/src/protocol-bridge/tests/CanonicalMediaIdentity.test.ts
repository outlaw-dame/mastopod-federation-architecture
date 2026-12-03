import { describe, expect, it } from "vitest";
import {
  attachmentBlobCid,
  attachmentDigestMultibase,
  attachmentIpfsCid,
  attachmentSha256,
  blobCidForSha256,
  legacyCidKind,
  sha256HexFromDigestMultibase,
  sha256HexToDigestMultibase,
} from "../canonical/CanonicalMedia.js";
import { extractHttpUrlAndCid } from "../activitypub/translators/shared.js";
import { buildImageEmbedFromAttachments } from "../projectors/atproto/post-shared.js";
import { canonicalAttachmentsToApAttachments } from "../projectors/activitypub/PostCreateToApProjector.js";
import { rawBlobCidFromBytes, sha256Hex } from "../../at-adapter/blob/BlobCid.js";

const bytes = new TextEncoder().encode("canonical media identity fixture");
const SHA = sha256Hex(bytes);
const BLOB_CID = rawBlobCidFromBytes(bytes);
// A dag-pb (UnixFS) CIDv1 as Filebase returns for a pinned file.
const IPFS_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

describe("canonical media identity", () => {
  it("one SHA-256 gives the same identity to ActivityPub and ATProto", () => {
    const digest = sha256HexToDigestMultibase(SHA)!;
    // Multibase base58btc of a sha2-256 multihash, as Data Integrity defines it.
    expect(digest.startsWith("zQm")).toBe(true);
    expect(sha256HexFromDigestMultibase(digest)).toBe(SHA);
    expect(blobCidForSha256(SHA)).toBe(BLOB_CID);
    expect(attachmentSha256({ blobCid: BLOB_CID })).toBe(SHA);
    expect(attachmentDigestMultibase({ blobCid: BLOB_CID })).toBe(digest);
  });

  it("still reads digests written by older pipeline code (bare digest, base64url)", () => {
    const legacy = `u${Buffer.from(SHA, "hex").toString("base64url")}`;
    expect(sha256HexFromDigestMultibase(legacy)).toBe(SHA);
  });

  it("classifies the legacy single cid field", () => {
    expect(legacyCidKind(BLOB_CID)).toBe("blob");
    expect(legacyCidKind(IPFS_CID)).toBe("ipfs");
    expect(attachmentBlobCid({ cid: BLOB_CID })).toBe(BLOB_CID);
    expect(attachmentIpfsCid({ cid: BLOB_CID })).toBeNull();
    expect(attachmentIpfsCid({ cid: IPFS_CID })).toBe(IPFS_CID);
    expect(attachmentBlobCid({ cid: IPFS_CID })).toBeNull();
  });

  it("regression: an ActivityPub ipfs:// CID never becomes an ATProto blob ref", () => {
    const { primaryUrl, cid } = extractHttpUrlAndCid([
      "https://media.example.org/abc.webp",
      `ipfs://${IPFS_CID}`,
    ]);
    const embed = buildImageEmbedFromAttachments([
      { attachmentId: "a", mediaType: "image/webp", url: primaryUrl, ipfsCid: cid, byteSize: 1234 },
    ]);
    // Before the fix this produced { ref: { $link: IPFS_CID } }, a blob nobody holds.
    expect(embed).toBeNull();
  });

  it("regression: an ATProto blob CID never becomes an ipfs:// URL", () => {
    const [attachment] = canonicalAttachmentsToApAttachments([
      {
        attachmentId: "b",
        mediaType: "image/jpeg",
        url: `https://pds.example/xrpc/com.atproto.sync.getBlob?did=did:plc:x&cid=${BLOB_CID}`,
        blobCid: BLOB_CID,
        byteSize: 10,
      },
    ]);
    expect(attachment!["url"]).toBe(`https://pds.example/xrpc/com.atproto.sync.getBlob?did=did:plc:x&cid=${BLOB_CID}`);
    expect(attachment!["digestMultibase"]).toBe(sha256HexToDigestMultibase(SHA));
  });

  it("a pinned IPFS copy still gets its FEP-1311 ipfs:// URL", () => {
    const [attachment] = canonicalAttachmentsToApAttachments([
      { attachmentId: "c", mediaType: "image/webp", url: "https://media.example.org/x.webp", ipfsCid: IPFS_CID },
    ]);
    expect(attachment!["url"]).toEqual(["https://media.example.org/x.webp", `ipfs://${IPFS_CID}`]);
  });
});
