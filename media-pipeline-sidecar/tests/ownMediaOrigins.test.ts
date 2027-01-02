/**
 * The origins the remote-media proxy treats as ours: link requests for URLs
 * on them come back unchanged. No Redis needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOwnMediaUrl, ownMediaOrigins } from '../src/remote/ownMediaOrigins.ts';

const settings = {
  remoteMediaProxyBaseUrl: 'https://media-pipeline.example/',
  mediaObjectPublicBaseUrl: 'https://cdn.example/media',
  mediaPrivateBaseUrl: '',
  cloudflareMediaDomain: 'media.example',
  s3: { publicBaseUrl: 'https://bucket.example' }
} as Parameters<typeof ownMediaOrigins>[0];

test('collects the proxy, public, private, CDN and bucket origins', () => {
  assert.deepEqual(
    [...ownMediaOrigins(settings)].sort(),
    ['https://bucket.example', 'https://cdn.example', 'https://media-pipeline.example', 'https://media.example']
  );
});

test('matches by origin only, never by a look-alike host or path', () => {
  const origins = ownMediaOrigins(settings);
  assert.equal(isOwnMediaUrl('https://media-pipeline.example/media/proxy/abc/def', origins), true);
  assert.equal(isOwnMediaUrl('https://cdn.example/other/path.webp', origins), true);
  assert.equal(isOwnMediaUrl('https://cdn.example.evil.test/x.webp', origins), false);
  assert.equal(isOwnMediaUrl('http://cdn.example/x.webp', origins), false);
  assert.equal(isOwnMediaUrl('https://mastodon.example/https://cdn.example/x.webp', origins), false);
  assert.equal(isOwnMediaUrl('not a url', origins), false);
});

test('blank or broken settings add nothing', () => {
  const origins = ownMediaOrigins({
    remoteMediaProxyBaseUrl: '',
    mediaObjectPublicBaseUrl: '   ',
    mediaPrivateBaseUrl: 'ftp://files.example',
    cloudflareMediaDomain: '',
    s3: { publicBaseUrl: '' }
  } as Parameters<typeof ownMediaOrigins>[0]);
  assert.equal(origins.size, 0);
});
