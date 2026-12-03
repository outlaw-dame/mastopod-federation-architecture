/**
 * V6.5 Phase 7: com.atproto.sync.getBlob
 *
 * Returns an immutable blob previously uploaded to a hosted AT repository.
 *
 * Security:
 *   - DID and CID are validated before storage access; only CIDv1/raw/sha2-256
 *     blob CIDs (the one type the blob spec allows) are accepted.
 *   - Only blobs this account holds and a record references are served
 *     (temporary uploads and taken-down blobs are not); suspended, taken-down
 *     and deactivated accounts get the matching error, as the blob spec asks.
 *   - Same protective headers as the reference PDS: the blob is a download
 *     (Content-Disposition: attachment) under a sandboxing CSP and nosniff, so
 *     an uploaded HTML or SVG file cannot run in a browser.
 *   - Responses are cacheable because blob CIDs are content-addressed.
 *
 * Ref: https://docs.bsky.app/docs/api/com-atproto-sync-get-blob
 */

import type { AtBlobStore } from "../../blob/AtBlobStore.js";
import type { AtBlobLifecycle } from "../../blob/AtBlobLifecycle.js";
import { HandleResolutionReader, isValidDid } from "../../identity/HandleResolutionReader.js";
import { XrpcErrors } from "../middleware/XrpcErrorMapper.js";
import { sha256HexFromRawBlobCid } from "../../blob/BlobCid.js";

export type AtAccountStatus = 'active' | 'suspended' | 'deactivated' | 'takendown';

export interface SyncGetBlobRouteDeps {
  blobStore: AtBlobStore;
  handleResolutionReader: HandleResolutionReader;
  /** Serves only permanent (record-referenced), not taken-down blobs. */
  blobLifecycle?: AtBlobLifecycle;
  /** Blobs of suspended, taken-down or deactivated accounts are not public (blob spec). */
  accountStatus?: (did: string) => Promise<AtAccountStatus | null>;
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

    const status = this.deps.accountStatus ? await this.deps.accountStatus(resolved.did) : null;
    if (status === 'takendown') throw XrpcErrors.repoTakendown(resolved.did);
    if (status === 'suspended') throw XrpcErrors.repoSuspended(resolved.did);
    if (status === 'deactivated') throw XrpcErrors.repoDeactivated(resolved.did);

    if (this.deps.blobLifecycle && (await this.deps.blobLifecycle.access(resolved.did, trimmedCid)) !== 'ok') {
      // Temporary (not yet referenced by a record) and taken-down blobs are not served.
      throw XrpcErrors.blobNotFound(trimmedCid);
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
