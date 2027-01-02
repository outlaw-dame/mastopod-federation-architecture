import { describe, expect, it, vi } from 'vitest';
import { AtMediaDoesNotFitError } from '../blob/AtBlobUploadService.js';
import { AT_BLOB_LIMITS } from '../blob/AtBlobConstraints.js';
import { StarterPackAvatarResolver } from './StarterPackAvatarResolver.js';

const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const URL_ = 'https://pods.test/users/alice/data/files/a.webp';

describe('starter pack avatar resolver', () => {
  it('makes the Pod image into a profile-image rendition in the curator\'s repo', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const ensureRendition = vi.fn(async () => ({ $type: 'blob', ref: { $link: 'bafkrei' }, mimeType: 'image/jpeg', size: 3 }));
    const resolver = new StarterPackAvatarResolver({ resolve: async () => ({ mimeType: 'image/webp', bytes }) }, { ensureRendition } as never);
    await expect(resolver.resolve(DID, URL_)).resolves.toMatchObject({ mimeType: 'image/jpeg' });
    expect(ensureRendition).toHaveBeenCalledWith({ did: DID, profile: 'profile-image', mimeType: 'image/webp', bytes });
  });

  it('leaves the avatar off when the Pod refuses the image or it does not fit', async () => {
    const refused = new StarterPackAvatarResolver({ resolve: async () => null }, { ensureRendition: vi.fn() } as never);
    await expect(refused.resolve(DID, URL_)).resolves.toBeNull();
    const tooBig = new StarterPackAvatarResolver(
      { resolve: async () => ({ mimeType: 'image/webp', bytes: new Uint8Array(5) }) },
      { ensureRendition: async () => { throw new AtMediaDoesNotFitError('profile-image', 'image/webp', 5, AT_BLOB_LIMITS.profileImage); } } as never,
    );
    await expect(tooBig.resolve(DID, URL_)).resolves.toBeNull();
  });

  it('throws a failure that may pass, so the sync is tried again', async () => {
    const down = new StarterPackAvatarResolver(
      { resolve: async () => ({ mimeType: 'image/png', bytes: new Uint8Array(5) }) },
      { ensureRendition: async () => { throw new Error('pipeline down'); } } as never,
    );
    await expect(down.resolve(DID, URL_)).rejects.toThrow('pipeline down');
  });
});
