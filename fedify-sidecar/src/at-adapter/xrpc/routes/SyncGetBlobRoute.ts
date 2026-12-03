/**
 * V6.5 Phase 7: com.atproto.sync.getBlob
 *
 * Returns an immutable blob previously uploaded to a hosted AT repository.
 *
 * Security:
 *   - DID and CID are validated before storage access; only CIDv1/raw/sha2-256
 *     blob CIDs (the one type the blob spec allows) are accepted.
 *   - Only blobs referenced by this account are served; external linked repos
 *     fail closed.
 *   - Same protective headers as the reference PDS: the blob is a download
 *     (Content-Disposition: attachment) under a sandboxing CSP and nosniff, so
 *     an uploaded HTML or SVG file cannot run in a browser.
 *   - Responses are cacheable because blob CIDs are content-addressed.
 *
 * Ref: https://docs.bsky.app/docs/api/com-atproto-sync-get-blob
 */

import type { AtBlobStore } from "../../blob/AtBlobStore.js";
import { HandleResolutionReader, isValidDid } from "../../identity/HandleResolutionReader.js";
import { XrpcErrors } from "../middleware/XrpcErrorMapper.js";
import { sha256HexFromRawBlobCid } from "../../blob/BlobCid.js";

export interface SyncGetBlobRouteDeps {
  blobStore: AtBlobStore;
  handleResolutionReader: HandleResolutionReader;
}

export interface SyncGetBlobResult {
  headers: Record<string, string>;
  body: Uint8Array;
}

export class SyncGetBlobRoute {
  public constructor(private readonly deps: SyncGetBlobRouteDeps) {}

  public async handle(did: string | undefined, cid: string | undefined): Promise<SyncGetBlobResult> {
    if (!did || !did.trim()) {
      throw XrpcErrors.invalidRequest("did parameter is required");
    }
    if (!cid || !cid.trim()) {
      throw XrpcErrors.invalidRequest("cid parameter is required");
    }

    const trimmedDid = did.trim();
    const trimmedCid = cid.trim();
    if (!isValidDid(trimmedDid)) {
      throw XrpcErrors.invalidDid(trimmedDid);
    }
    if (!isValidCid(trimmedCid)) {
      throw XrpcErrors.invalidRequest("cid parameter must be a CIDv1 raw sha2-256 blob CID");
    }

    const resolved = await this.deps.handleResolutionReader.resolveRepoInput(trimmedDid);
    if (!resolved) {
      throw XrpcErrors.repoNotFound(trimmedDid);
    }

    const metadata = await this.deps.blobStore.getBlobMetadata(resolved.did, trimmedCid);
    const bytes = metadata ? await this.deps.blobStore.getBlob(resolved.did, trimmedCid) : null;
    if (!bytes || !metadata) {
      throw XrpcErrors.blobNotFound(trimmedCid);
    }

    return {
      headers: {
        "Content-Type": metadata.mimeType || "application/octet-stream",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        ETag: `"${metadata.cid}"`,
        "Content-Disposition": `attachment; filename="${metadata.cid}"`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
      },
      body: bytes,
    };
  }
}

function isValidCid(cid: string): boolean {
  return sha256HexFromRawBlobCid(cid) !== null;
}
