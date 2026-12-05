/**
 * com.atproto.repo.uploadBlob
 *
 * Stores the exact bytes for the authenticated account as a temporary blob and
 * returns its ref. The blob becomes public only when a record references it
 * (see AtBlobLifecycle), and is dropped after a grace period otherwise.
 *
 * As in the reference PDS: the sniffed MIME type wins over Content-Type, the
 * body is capped (AT_BLOB_UPLOAD_MAX_BYTES), and a blob taken down for this
 * account cannot be uploaded again. Unlike it, media carrying a location
 * (EXIF GPS, video location atoms) is refused by default, which the blob spec
 * allows (https://atproto.com/specs/blob): the stored bytes must stay exactly
 * as uploaded, so refusing is the only way to keep a location out of them.
 *
 * Accounts hosted on an external PDS upload there, not here.
 */

import type { AtSessionContext } from '../../auth/AtSessionTypes.js';
import type { AtBlobLifecycle } from '../../blob/AtBlobLifecycle.js';
import { XrpcErrors } from '../middleware/XrpcErrorMapper.js';

export interface RepoUploadBlobRouteDeps {
  blobLifecycle: AtBlobLifecycle;
  maxBytes: number;
  rejectLocationMetadata: boolean;
  /**
   * True when the account's binding still points at an outside PDS (a retired
   * linked account not yet detached); such uploads are refused.
   */
  isExternalAccount?: (auth: AtSessionContext) => Promise<boolean>;
}

export class RepoUploadBlobRoute {
  constructor(private readonly deps: RepoUploadBlobRouteDeps) {}

  async handle(
    body: Buffer | undefined,
    contentType: string | undefined,
    auth: AtSessionContext
  ): Promise<{ headers: Record<string, string>; body: unknown }> {
    if (this.deps.isExternalAccount && (await this.deps.isExternalAccount(auth))) {
      throw XrpcErrors.linkedAccountUnsupported();
    }
    if (!body || body.byteLength === 0) {
      throw XrpcErrors.invalidRequest('Request body is required');
    }
    if (body.byteLength > this.deps.maxBytes) {
      throw XrpcErrors.payloadTooLarge(`Blob is larger than ${this.deps.maxBytes} bytes`);
    }
    const declared = (contentType || 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
    const blob = await this.deps.blobLifecycle.putTemporary(auth.did, new Uint8Array(body), declared, {
      rejectLocationMetadata: this.deps.rejectLocationMetadata,
    });
    return { headers: { 'Content-Type': 'application/json' }, body: { blob } };
  }
}
