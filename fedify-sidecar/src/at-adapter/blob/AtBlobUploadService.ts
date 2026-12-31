/**
 * V6.5 Phase 5: AT Blob Upload Service
 *
 * Handles uploading canonical media bytes to the AT blob store.
 */

import type { AtBlobRef, AtBlobRenditionProfile, AtBlobStore } from './AtBlobStore.js';
import type { BlobReferenceMapper } from './BlobReferenceMapper.js';
import type { AtBlobLifecycle } from './AtBlobLifecycle.js';
import { AT_BLOB_LIMITS, mimeAccepted, type BlobConstraint } from './AtBlobConstraints.js';
import { rawBlobCidFromSha256Hex } from './BlobCid.js';

export interface AtBlobUploadService {
  ensureBlob(input: {
    did: string;
    mediaId: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<AtBlobRef>;
  ensureImageBlob(input: {
    did: string;
    mediaId: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<AtBlobRef>;
  /**
   * A blob for canonical media this server published (ActivityPods or
   * ActivityPub side): the media pipeline's privacy-processed rendition that
   * fits the lexicon limits for `profile`, from bytes or from the canonical
   * asset's SHA-256. Without a pipeline, stores the given bytes unchanged
   * when they fit, and throws AtMediaDoesNotFitError when they do not.
   */
  ensureRendition(input: {
    did: string;
    profile: AtBlobRenditionProfile;
    mimeType: string;
    bytes?: Uint8Array;
    sha256?: string;
  }): Promise<AtBlobRef>;
  /** The same, with the size of the picture that was made, where the pipeline says it. */
  ensureSizedRendition?(input: Parameters<AtBlobUploadService['ensureRendition']>[0]): Promise<SizedBlob>;
  /**
   * A file on one of our own Pods, ready for a post's embed, or for a record's avatar (a PNG or JPEG of at most 1 MB);
   * null when there is no such file or no pipeline to read it.
   */
  ensurePodFile?(did: string, sourceUrl: string, avatar?: boolean): Promise<(SizedBlob & { presentation?: 'gif' }) | null>;
  /** A WebVTT file for a video's captions; null when it isn't one, or is over the lexicon's limit. */
  ensureCaptions?(did: string, bytes: Uint8Array): Promise<AtBlobRef | null>;
  /**
   * The public URL of the canonical media asset stored under this SHA-256,
   * or null when the store has no such asset or cannot say (no pipeline).
   */
  canonicalAssetUrl?(sha256: string, mimeType: string): Promise<string | null>;
}

/** A blob, and the size of the picture in it where that is known. */
export interface SizedBlob {
  blob: AtBlobRef;
  width?: number;
  height?: number;
}

/**
 * The media does not fit the lexicon limits for its place in the record and
 * no media pipeline is configured to make a rendition that does. Callers skip
 * that one media item for ATProto (ActivityPub still carries it) instead of
 * failing the whole record.
 */
export class AtMediaDoesNotFitError extends Error {
  readonly code = 'AT_MEDIA_DOES_NOT_FIT';
  constructor(
    readonly profile: AtBlobRenditionProfile,
    readonly mimeType: string,
    readonly size: number,
    readonly limit: BlobConstraint
  ) {
    super(`Media does not fit ${profile} (${mimeType}, ${size} bytes) and no media pipeline is configured to make a rendition`);
    this.name = 'AtMediaDoesNotFitError';
  }
}

export function isAtMediaDoesNotFitError(error: unknown): error is AtMediaDoesNotFitError {
  return error instanceof AtMediaDoesNotFitError
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'AT_MEDIA_DOES_NOT_FIT');
}

/** UTF-8 text that begins the way every WebVTT file does. */
function isWebVtt(bytes: Uint8Array): boolean {
  try {
    return /^WEBVTT(?:[ \t\r\n]|$)/.test(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return false;
  }
}

const PROFILE_LIMITS: Record<AtBlobRenditionProfile, BlobConstraint> = {
  'post-image': AT_BLOB_LIMITS.postImage,
  'external-thumb': AT_BLOB_LIMITS.externalThumb,
  'profile-image': AT_BLOB_LIMITS.profileImage,
  'post-video': AT_BLOB_LIMITS.postVideo,
};

export class DefaultAtBlobUploadService implements AtBlobUploadService {
  constructor(
    private readonly blobStore: AtBlobStore,
    private readonly blobMapper: BlobReferenceMapper,
    private readonly lifecycle?: AtBlobLifecycle
  ) {}

  async ensureBlob(input: {
    did: string;
    mediaId: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<AtBlobRef> {
    if (
      !input.mimeType.startsWith('image/') &&
      !input.mimeType.startsWith('video/') &&
      !input.mimeType.startsWith('audio/')
    ) {
      throw new Error(`Unsupported blob mime type: ${input.mimeType}. Only image, video, and audio blobs are supported.`);
    }

    // Stored as a temporary blob; the record write that uses it makes it permanent.
    if (this.lifecycle) {
      return this.lifecycle.putTemporary(input.did, input.bytes, input.mimeType);
    }
    const meta = await this.blobStore.putBlob(input.did, input.bytes, input.mimeType);
    return this.blobMapper.toAtBlobRef(meta);
  }

  async ensureRendition(input: Parameters<AtBlobUploadService['ensureRendition']>[0]): Promise<AtBlobRef> {
    return (await this.ensureSizedRendition(input)).blob;
  }

  async ensureSizedRendition(input: Parameters<AtBlobUploadService['ensureRendition']>[0]): Promise<SizedBlob> {
    if (this.blobStore.prepare && (input.bytes || input.sha256)) {
      const source = input.sha256
        ? { sha256: input.sha256, mimeType: input.mimeType }
        : { bytes: input.bytes!, mimeType: input.mimeType };
      const meta = await this.blobStore.prepare(input.did, source, input.profile);
      if (this.lifecycle) await this.lifecycle.trackTemporary(meta);
      const blob = this.blobMapper.toAtBlobRef(meta);
      return meta.width && meta.height ? { blob, width: meta.width, height: meta.height } : { blob };
    }
    if (!input.bytes) {
      throw new Error('No media pipeline is configured to prepare this media from its SHA-256');
    }
    const limit = PROFILE_LIMITS[input.profile];
    if (!mimeAccepted(input.mimeType, limit.accept) || input.bytes.byteLength > limit.maxSize) {
      throw new AtMediaDoesNotFitError(input.profile, input.mimeType, input.bytes.byteLength, limit);
    }
    return { blob: await this.ensureBlob({ did: input.did, mediaId: input.sha256 ?? 'inline', mimeType: input.mimeType, bytes: input.bytes }) };
  }

  async ensurePodFile(did: string, sourceUrl: string, avatar = false): Promise<(SizedBlob & { presentation?: 'gif' }) | null> {
    const meta = await this.blobStore.preparePodFile?.(did, sourceUrl, avatar);
    if (!meta) return null;
    if (this.lifecycle) await this.lifecycle.trackTemporary(meta);
    return {
      blob: this.blobMapper.toAtBlobRef(meta),
      ...(meta.width && meta.height ? { width: meta.width, height: meta.height } : {}),
      ...(meta.presentation ? { presentation: meta.presentation } : {})
    };
  }

  async ensureCaptions(did: string, bytes: Uint8Array): Promise<AtBlobRef | null> {
    if (bytes.byteLength > AT_BLOB_LIMITS.videoCaption.maxSize || !isWebVtt(bytes)) return null;
    if (this.lifecycle) return this.lifecycle.putTemporary(did, bytes, 'text/vtt');
    return this.blobMapper.toAtBlobRef(await this.blobStore.putBlob(did, bytes, 'text/vtt'));
  }

  async canonicalAssetUrl(sha256: string, mimeType: string): Promise<string | null> {
    if (!this.blobStore.publicUrl || !/^[0-9a-f]{64}$/.test(sha256)) return null;
    return this.blobStore.publicUrl(rawBlobCidFromSha256Hex(sha256), mimeType);
  }

  async ensureImageBlob(input: {
    did: string;
    mediaId: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<AtBlobRef> {
    if (!input.mimeType.startsWith('image/')) {
      throw new Error(`Unsupported blob mime type: ${input.mimeType}. Only images are supported for ensureImageBlob.`);
    }

    return this.ensureBlob(input);
  }
}
