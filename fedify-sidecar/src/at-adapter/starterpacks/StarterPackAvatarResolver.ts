/**
 * Turns a starter pack's avatar (an image in the curator's Pod, public while the pack is) into a blob in the
 * curator's ATProto repository, for the list record's `avatar`.
 *
 * The image is fetched by the Pod (the same internal route profile avatars use), then made into a PNG or JPEG of at
 * most 1,000,000 bytes by the media pipeline with its metadata removed. An image that cannot be fetched (the Pod
 * refuses it) or does not fit with no pipeline to make it fit is left off: the pack is still published, without an
 * avatar on Bluesky. A failure that may pass (network, pipeline down) is thrown, so the sync answers 503 and the Pod
 * tries again.
 */

import { isAtMediaDoesNotFitError, type AtBlobUploadService } from '../blob/AtBlobUploadService.js';

export interface StarterPackAvatarMediaClient {
  resolve(mediaUrl: string): Promise<{ mimeType: string; bytes: Uint8Array } | null>;
}

export interface StarterPackAvatarResolverLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export class StarterPackAvatarResolver {
  public constructor(
    private readonly mediaClient: StarterPackAvatarMediaClient,
    private readonly blobUploadService: Pick<AtBlobUploadService, 'ensureRendition'>,
    private readonly logger?: StarterPackAvatarResolverLogger,
  ) {}

  /** The blob ref for the list record, or null when this image cannot go on Bluesky. */
  public async resolve(did: string, avatarUrl: string): Promise<unknown | null> {
    const media = await this.mediaClient.resolve(avatarUrl);
    if (!media) {
      this.logger?.warn('Starter pack avatar could not be fetched; publishing the pack without it', { did, avatarUrl });
      return null;
    }
    try {
      return await this.blobUploadService.ensureRendition({
        did,
        profile: 'profile-image',
        mimeType: media.mimeType,
        bytes: media.bytes,
      });
    } catch (error) {
      if (!isAtMediaDoesNotFitError(error)) throw error;
      this.logger?.warn('Starter pack avatar does not fit the list avatar limits; publishing the pack without it', {
        did,
        avatarUrl,
        mimeType: error.mimeType,
        size: error.size,
      });
      return null;
    }
  }
}
