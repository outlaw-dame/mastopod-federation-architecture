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
 *   - As the reference PDS since atproto #5593: once the checks pass, an image
 *     or video that has a public copy is answered with a 307 to that copy
 *     (Cache-Control: no-store, so the access checks run on every request),
 *     instead of reading the whole blob into this process. Only raster images
 *     and video are redirected: the copy is served without the download
 *     headers above, which every other type keeps. A HEAD is answered from the
 *     blob's metadata without reading or redirecting. AT_BLOB_GETBLOB_REDIRECT
 *     =false turns redirects off.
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
  /** The public copy of a referenced blob, if there is one (the media bucket's URL). */
  publicUrl?: (cid: string, mimeType: string) => Promise<string | null>;
  /** Answer images and video with a redirect to their public copy. Default true when publicUrl is given. */
  redirectToPublicCopy?: boolean;
}

export interface SyncGetBlobResult {
  /** 200 unless redirected (307). */
  status?: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** Types a browser renders as media, never as a document: safe to serve without the download headers. */
const REDIRECTABLE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/mp4',
  'video/webm',
]);

export function isRedirectableBlobType(mimeType: string | undefined | null): boolean {
  return typeof mimeType === 'string' && REDIRECTABLE_TYPES.has(mimeType.trim().toLowerCase());
}

const EMPTY = new Uint8Array(0);

export class SyncGetBlobRoute {
  public constructor(private readonly deps: SyncGetBlobRouteDeps) {}

  public async handle(
    did: string | undefined,
    cid: string | undefined,
    options: { head?: boolean; owner?: boolean } = {},
  ): Promise<SyncGetBlobResult> {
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
    if (status === 'deactivated' && !options.owner) throw XrpcErrors.repoDeactivated(resolved.did);

    if (this.deps.blobLifecycle && (await this.deps.blobLifecycle.access(resolved.did, trimmedCid)) !== 'ok') {
      // Temporary (not yet referenced by a record) and taken-down blobs are not served.
      throw XrpcErrors.blobNotFound(trimmedCid);
    }

    const metadata = await this.deps.blobStore.getBlobMetadata(resolved.did, trimmedCid);
    if (!metadata) {
      throw XrpcErrors.blobNotFound(trimmedCid);
    }

    if (options.head) {
      // From the metadata alone: a HEAD neither reads the bytes nor follows a redirect.
      return { headers: this.blobHeaders(metadata.cid, metadata.mimeType, metadata.size, status === 'deactivated'), body: EMPTY };
    }

    if (this.deps.publicUrl && this.deps.redirectToPublicCopy !== false && isRedirectableBlobType(metadata.mimeType)) {
      const url = await this.deps.publicUrl(trimmedCid, metadata.mimeType).catch(() => null);
      if (url && /^https:\/\//.test(url)) {
        return { status: 307, headers: { Location: url, "Cache-Control": "no-store" }, body: EMPTY };
      }
    }

    const bytes = await this.deps.blobStore.getBlob(resolved.did, trimmedCid);
    if (!bytes) {
      throw XrpcErrors.blobNotFound(trimmedCid);
    }

    return { headers: this.blobHeaders(metadata.cid, metadata.mimeType, bytes.byteLength, status === 'deactivated'), body: bytes };
  }

  private blobHeaders(cid: string, mimeType: string | undefined, size: number, ownerOnly: boolean): Record<string, string> {
    return {
        "Content-Type": mimeType || "application/octet-stream",
        "Content-Length": String(size),
        // What only its owner may read is kept by no cache on the way.
        "Cache-Control": ownerOnly ? "private, no-store" : "public, max-age=31536000, immutable",
        ETag: `"${cid}"`,
        "Content-Disposition": `attachment; filename="${cid}"`,
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "X-Content-Type-Options": "nosniff",
    };
  }
}

function isValidCid(cid: string): boolean {
  return sha256HexFromRawBlobCid(cid) !== null;
}
