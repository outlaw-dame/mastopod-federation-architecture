/**
 * Blobs in permissioned spaces (com.atproto.space.*), on top of the account's blob lifecycle.
 *
 * As in the reference PDS, a space record's blobs are uploaded with com.atproto.repo.uploadBlob. Here they stay in
 * the private temporary store, are never published to the media CDN, and com.atproto.sync.getBlob never serves them.
 * Only com.atproto.space.getBlob does, to readers of a space whose records reference the blob (the Pod keeps which).
 */
import type { AtBlobLifecycle } from '../blob/AtBlobLifecycle.js';
import type { AtBlobStore } from '../blob/AtBlobStore.js';
import type { SpaceBlobs } from './AtSpaceXrpc.js';

export function createSpaceBlobs(
  lifecycle: Pick<AtBlobLifecycle, 'prepareWrites' | 'holdForSpace' | 'releaseFromSpace' | 'spaceAccess'>,
  store: Pick<AtBlobStore, 'getBlob' | 'getBlobMetadata'>,
): SpaceBlobs {
  return {
    async check(did, writes) {
      // Validates only: the same checks as a public record's blobs (held by this account, its type and size).
      await lifecycle.prepareWrites(
        did,
        writes.map((write) => ({ action: 'create' as const, uri: write.uri, collection: write.collection, record: write.record })),
      );
    },
    hold: (did, cids) => lifecycle.holdForSpace(did, cids),
    release: (did, cids) => lifecycle.releaseFromSpace(did, cids),
    access: (did, cid) => lifecycle.spaceAccess(did, cid),
    async read(did, cid) {
      const meta = await store.getBlobMetadata(did, cid);
      if (!meta) return null;
      const bytes = await store.getBlob(did, cid);
      return bytes ? { bytes, mimeType: meta.mimeType } : null;
    },
  };
}
