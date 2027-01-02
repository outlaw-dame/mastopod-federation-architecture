/**
 * /media/proxy/ end to end against a local Redis: cached media redirects to
 * the processed copy, takedowns win over the cache, bad links are refused,
 * and links are only made through the internal API. Skipped without Redis.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { createConnection } from 'node:net';

const TOKEN = 'internal-token-for-tests';
const SHA = 'b'.repeat(64);
const SOURCE = 'https://mastodon.example/media/remote-proxy-test.jpg';
let tmpDir = '';
let server: Server | undefined;
let baseUrl = '';
let redisUp = false;

async function redisAvailable(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: 6379 }, () => { socket.end(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
}

before(async () => {
  redisUp = await redisAvailable();
  if (!redisUp) return;
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-remote-'));
  Object.assign(process.env, {
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_DATA_DIR: tmpDir,
    MEDIA_OBJECT_ROOT: path.join(tmpDir, 'objects'),
    ASSET_STORE_BACKEND: 'file',
    INTERNAL_BEARER_TOKEN: TOKEN,
    MEDIA_PROXY_SECRET: 'proxy-secret-for-tests',
    MEDIA_PROXY_PUBLIC_BASE_URL: 'https://media.example',
    MEDIA_PRIVATE_STORE: 'local',
    MEDIA_URL_SIGNING_SECRET: 'media-url-signing-secret-for-tests-0123456789',
    REMOTE_MEDIA_WAIT_MS: '300',
    REDIS_URL: 'redis://127.0.0.1:6379'
  });
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  reloadConfigFromEnv();
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  // The server's own route order: the proxy must not be shadowed by /media/*.
  const { handleMediaRoutes } = await import('../src/server/mediaRoutes.ts');
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const remote = await remoteMediaCache();
  await remote.unblock({ sourceUrl: SOURCE, sha256: SHA });
  await saveAsset({
    assetId: SHA, ownerId: 'remote:mastodon.example', ownerIds: ['remote:mastodon.example'], sha256: SHA,
    mimeType: 'image/webp', size: 10, canonicalUrl: `https://media.example/${SHA}.webp`, visibility: 'public',
    variants: { original: `https://media.example/${SHA}.webp`, thumbnail: `https://media.example/${SHA}-thumb.webp` },
    createdAt: new Date().toISOString()
  });
  await remote.record(SOURCE, SHA, 'image/webp');
  server = createServer(async (req, res) => {
    if (await handleMediaRoutes(req, res)) return;
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

after(async () => {
  if (!redisUp) return;
  const { redis } = await import('../src/queue/redisClient.ts');
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await redis.quit().catch(() => undefined);
  await rm(tmpDir, { recursive: true, force: true });
});

async function proxyLink(url: string): Promise<string> {
  const response = await fetch(`${baseUrl}/internal/remote-media/links`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ urls: [url, 'file:///etc/passwd'] })
  });
  const { links } = await response.json() as { links: Record<string, string> };
  assert.equal(links['file:///etc/passwd'], undefined);
  return links[url];
}

test('cached remote media redirects to the processed copy; thumbnails too', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const link = await proxyLink(SOURCE);
  assert.match(link, /^https:\/\/media\.example\/media\/proxy\//);
  const path = new URL(link).pathname;
  const original = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
  assert.equal(original.status, 302);
  assert.equal(original.headers.get('location'), `https://media.example/${SHA}.webp`);
  const thumb = await fetch(`${baseUrl}${path}?variant=thumbnail`, { redirect: 'manual' });
  assert.equal(thumb.headers.get('location'), `https://media.example/${SHA}-thumb.webp`);
});

test('a proxy link or our own media is answered with the URL unchanged, never wrapped again', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const link = await proxyLink(SOURCE);
  const ownMedia = `https://media.example/${SHA}.webp`;
  const response = await fetch(`${baseUrl}/internal/remote-media/links`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ url: link }, { url: ownMedia, account: 'https://mastodon.example/users/carol' }, { url: SOURCE }] })
  });
  const { items } = await response.json() as { items: Array<{ url: string; link: string }> };
  assert.equal(items.find((item) => item.url === link)?.link, link);
  assert.equal(items.find((item) => item.url === ownMedia)?.link, ownMedia);
  assert.match(items.find((item) => item.url === SOURCE)?.link || '', /^https:\/\/media\.example\/media\/proxy\//);
});

test('a source that is over is forgotten at once, and a pinned one is kept', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const { loadAsset, saveAsset } = await import('../src/storage/assetStore.ts');
  const remote = await remoteMediaCache();
  const sha = 'c'.repeat(64);
  const story = 'https://pixel.example/story-over-test.jpg';
  await saveAsset({
    assetId: sha, ownerId: 'remote:pixel.example', ownerIds: ['remote:pixel.example'], sha256: sha,
    mimeType: 'image/webp', size: 10, canonicalUrl: `https://media.example/${sha}.webp`, visibility: 'public',
    variants: { original: `https://media.example/${sha}.webp` }, createdAt: new Date().toISOString()
  });
  await remote.record(story, sha, 'image/webp');
  const forget = (urls: unknown[]) => fetch(`${baseUrl}/internal/remote-media/forget`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ urls })
  }).then((response) => response.json());
  await remote.pin(story, 'https://pixel.example/posts/that-has-it');
  assert.deepEqual(await forget([story]), { forgotten: 0 });
  assert.ok(await remote.lookup(story));
  await remote.unpinHolder('https://pixel.example/posts/that-has-it');
  assert.deepEqual(await forget([story, 'not an address', 'file:///etc/passwd', 7]), { forgotten: 1 });
  assert.equal(await remote.lookup(story), null);
  assert.equal(await loadAsset(sha), null);
});

test('a takedown wins over the cache, and links need the internal token', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const path = new URL(await proxyLink(SOURCE)).pathname;
  const blocked = await fetch(`${baseUrl}/internal/remote-media/block`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sourceUrl: SOURCE, reason: 'MOD-1' })
  });
  assert.equal(blocked.status, 200);
  assert.equal((await fetch(`${baseUrl}${path}`, { redirect: 'manual' })).status, 410);

  const forged = path.replace(/\/media\/proxy\/[^/]+\//, `/media/proxy/${'A'.repeat(43)}/`);
  assert.equal((await fetch(`${baseUrl}${forged}`, { redirect: 'manual' })).status, 404);
  const noToken = await fetch(`${baseUrl}/internal/remote-media/links`, { method: 'POST', body: '{"urls":[]}' });
  assert.equal(noToken.status, 401);
});

test('suspending the posting account stops its media through its links, and unsuspending restores it', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const ACCOUNT = 'https://mastodon.example/users/carol';
  const OTHER_SOURCE = 'https://mastodon.example/media/remote-proxy-account-test.jpg';
  const post = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const linked = await (await post('/internal/remote-media/links', { items: [{ url: OTHER_SOURCE, account: ACCOUNT }] })).json() as { items: Array<{ link: string }> };
  const path = new URL(linked.items[0].link).pathname;
  assert.equal((await post('/internal/remote-media/block-account', { accounts: [ACCOUNT], reason: 'suspended' })).status, 200);
  assert.equal((await fetch(`${baseUrl}${path}`, { redirect: 'manual' })).status, 410);
  assert.equal((await post('/internal/remote-media/unblock-account', { accounts: [ACCOUNT] })).status, 200);
  // Not cached and not fetchable here (no workers): 503, but no longer refused.
  assert.equal((await fetch(`${baseUrl}${path}`, { redirect: 'manual' })).status, 503);
});

test('evicting remote media never deletes a local account blob of the same bytes', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { removeRemoteAssetIfUnowned } = await import('../src/remote/remoteMediaProxy.ts');
  const { saveAsset, loadAsset } = await import('../src/storage/assetStore.ts');
  const { uploadToFilebase, headFilebaseObject } = await import('../src/storage/filebaseClient.ts');
  const { redis } = await import('../src/queue/redisClient.ts');
  const { LOCAL_BLOB_KEYS } = await import('../src/storage/assetGc.ts');
  const shared = 'e'.repeat(64);
  const key = `${shared}.webp`;
  await uploadToFilebase({ key, body: Buffer.from('RIFF....WEBPVP8 shared bytes'), contentType: 'image/webp', objectClass: 'canonical-original' });
  await redis.sAdd(LOCAL_BLOB_KEYS, key); // a local account stored these bytes as an ATProto blob
  await saveAsset({
    assetId: shared, ownerId: 'remote:mastodon.example', ownerIds: ['remote:mastodon.example'], sha256: shared,
    mimeType: 'image/webp', size: 10, canonicalUrl: `https://media.example/${key}`, visibility: 'public',
    variants: { original: `https://media.example/${key}` }, createdAt: new Date().toISOString()
  });
  try {
    await removeRemoteAssetIfUnowned(shared);
    assert.equal(await loadAsset(shared), null, 'the remote asset record is gone');
    assert.equal((await headFilebaseObject(key)).exists, true, 'the local blob is kept');
  } finally {
    await redis.sRem(LOCAL_BLOB_KEYS, key);
  }
});

test("taking down our own account's media pulls its public copies and is undone on revoke", async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const { uploadToFilebase, headFilebaseObject } = await import('../src/storage/filebaseClient.ts');
  const own = 'f'.repeat(64);
  const keys = [`${own}.webp`, `${own}-thumb.webp`];
  for (const key of keys) {
    await uploadToFilebase({ key, body: Buffer.from(`RIFF....WEBPVP8 ${key}`), contentType: 'image/webp', objectClass: 'canonical-original' });
  }
  await saveAsset({
    assetId: own, ownerId: 'https://pod.example/alice', ownerIds: ['https://pod.example/alice'], sha256: own,
    mimeType: 'image/webp', size: 10, canonicalUrl: `https://media.example/${keys[0]}`, visibility: 'public',
    variants: { original: `https://media.example/${keys[0]}`, thumbnail: `https://media.example/${keys[1]}` },
    createdAt: new Date().toISOString()
  });
  const call = (action: string, body: unknown) =>
    fetch(`${baseUrl}/internal/remote-media/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((response) => response.json() as Promise<Record<string, unknown>>);

  await call('unblock', { sha256: own }); // a clean start if an earlier run stopped half way
  assert.deepEqual(await call('status', { sha256: own }), { blocked: false });
  const blocked = await call('block', { sha256: own, reason: 'MOD-42' });
  assert.equal((blocked.local as { status: string } | undefined)?.status, 'quarantined', JSON.stringify(blocked));
  for (const key of keys) {
    assert.equal((await headFilebaseObject(key)).exists, false, `${key} left the public bucket`);
    assert.equal((await headFilebaseObject(`private/quarantine/${key}`)).exists, true, `${key} kept for a revoke`);
  }
  assert.deepEqual(await call('status', { sha256: own }), { blocked: true });
  assert.deepEqual(await call('status', { sourceUrl: 'https://pod.example/alice/data/files/a.png', sha256: own }), { blocked: true });

  const revoked = await call('unblock', { sha256: own });
  assert.equal(revoked.restored, 2);
  for (const key of keys) assert.equal((await headFilebaseObject(key)).exists, true, `${key} restored`);
  assert.deepEqual(await call('status', { sha256: own }), { blocked: false });
});

test('a takedown of our own video pulls every streaming segment and restores each with its own cache class', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const { uploadToFilebase, headFilebaseObject } = await import('../src/storage/filebaseClient.ts');
  const own = 'e'.repeat(64);
  const manifest = `${own}/hls/master.m3u8`;
  const variant = `${own}/hls/720p/index.m3u8`;
  const segments = [0, 1, 2].map((n) => `${own}/hls/720p/segment-00${n}.ts`);
  const poster = `${own}-preview.webp`;
  await uploadToFilebase({ key: manifest, body: Buffer.from('#EXTM3U\n720p/index.m3u8\n'), contentType: 'application/vnd.apple.mpegurl', objectClass: 'streaming-manifest' });
  await uploadToFilebase({ key: variant, body: Buffer.from('#EXTM3U\nsegment-000.ts\n'), contentType: 'application/vnd.apple.mpegurl', objectClass: 'streaming-manifest' });
  for (const key of segments) await uploadToFilebase({ key, body: Buffer.from(key), contentType: 'video/mp2t', objectClass: 'streaming-segment' });
  await uploadToFilebase({ key: poster, body: Buffer.from('RIFF....WEBPVP8 '), contentType: 'image/webp', objectClass: 'image-preview' });
  await saveAsset({
    assetId: own, ownerId: 'https://pod.example/alice', ownerIds: ['https://pod.example/alice'], sha256: own,
    mimeType: 'video/mp4', size: 10, canonicalUrl: `https://media.example/${manifest}`, visibility: 'public',
    variants: {
      preview: `https://media.example/${poster}`,
      streaming: [{
        protocol: 'hls', url: `https://media.example/${manifest}`, mimeType: 'application/vnd.apple.mpegurl',
        variants: [{ label: '720p', url: `https://media.example/${variant}`, mimeType: 'application/vnd.apple.mpegurl' }]
      }]
    },
    createdAt: new Date().toISOString()
  });
  const call = (action: string, body: unknown) =>
    fetch(`${baseUrl}/internal/remote-media/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((response) => response.json() as Promise<Record<string, unknown>>);

  await call('unblock', { sha256: own });
  const blocked = await call('block', { sha256: own, reason: 'MOD-43' });
  const local = blocked.local as { status: string; keys: string[] };
  assert.equal(local.status, 'quarantined');
  for (const key of [manifest, variant, ...segments, poster]) {
    assert.ok(local.keys.includes(key), `${key} recorded`);
    assert.equal((await headFilebaseObject(key)).exists, false, `${key} left the public bucket`);
  }

  // A second takedown of the same bytes keeps them down when the first is revoked.
  await call('block', { sha256: own, reason: 'MOD-44' });
  const first = await call('unblock', { sha256: own, reason: 'MOD-43' });
  assert.equal(first.lifted, false);
  assert.equal((await headFilebaseObject(segments[0])).exists, false, 'still taken down by MOD-44');

  const second = await call('unblock', { sha256: own, reason: 'MOD-44' });
  assert.equal(second.lifted, true);
  for (const key of [manifest, variant, ...segments, poster]) assert.equal((await headFilebaseObject(key)).exists, true, `${key} restored`);
  const manifestHead = await headFilebaseObject(manifest);
  assert.doesNotMatch(manifestHead.cacheControl ?? '', /immutable/, 'a restored manifest keeps its short cache');
});

test('without a private store a takedown deletes our public copies instead of leaving them up', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { reloadConfigFromEnv } = await import('../src/config/config.ts');
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const { uploadToFilebase, headFilebaseObject } = await import('../src/storage/filebaseClient.ts');
  const own = 'd'.repeat(64);
  const key = `${own}.webp`;
  await uploadToFilebase({ key, body: Buffer.from('RIFF....WEBPVP8 x'), contentType: 'image/webp', objectClass: 'canonical-original' });
  await saveAsset({
    assetId: own, ownerId: 'https://pod.example/alice', ownerIds: ['https://pod.example/alice'], sha256: own,
    mimeType: 'image/webp', size: 10, canonicalUrl: `https://media.example/${key}`, visibility: 'public',
    variants: { original: `https://media.example/${key}` }, createdAt: new Date().toISOString()
  });
  const call = (action: string, body: unknown) =>
    fetch(`${baseUrl}/internal/remote-media/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    }).then((response) => response.json() as Promise<Record<string, unknown>>);
  await call('unblock', { sha256: own });
  process.env.MEDIA_PRIVATE_STORE = 'none';
  reloadConfigFromEnv();
  try {
    const blocked = await call('block', { sha256: own, reason: 'MOD-45' });
    assert.equal((blocked.local as { status: string }).status, 'deleted');
    assert.equal((await headFilebaseObject(key)).exists, false);
  } finally {
    process.env.MEDIA_PRIVATE_STORE = 'local';
    reloadConfigFromEnv();
    await call('unblock', { sha256: own });
  }
});

test('processing refuses bytes whose processed hash was taken down, whatever source they came from', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { refuseTakenDownContent } = await import('../src/remote/contentTakedown.ts');
  const { redis, initRedis } = await import('../src/queue/redisClient.ts');
  await initRedis();
  assert.ok(redis.isReady);
  const processed = 'c'.repeat(64);
  const call = (action: string, body: unknown) =>
    fetch(`${baseUrl}/internal/remote-media/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  await call('unblock', { sha256: processed });
  await refuseTakenDownContent(processed);
  await call('block', { sha256: processed, reason: 'MOD-46' });
  await assert.rejects(refuseTakenDownContent(processed), (error: { code?: string }) => error.code === 'MEDIA_TAKEN_DOWN');
  await call('unblock', { sha256: processed, reason: 'MOD-46' });
  await refuseTakenDownContent(processed);
});

test('pinning a link-card image gives a proxy link, starts the fetch now and is undone by unpin', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const post = (route: string, body: unknown, token = TOKEN) =>
    fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  const holder = `https://pod.example/alice/data/notes/${Date.now()}`;
  const fresh = `https://news.example/og-${Date.now()}.jpg`;

  const pinned = await post('/internal/remote-media/pin', { url: fresh, holder });
  assert.equal(pinned.status, 200);
  const { link, fetching } = (await pinned.json()) as { link: string; fetching: boolean };
  assert.match(link, /^https:\/\/media\.example\/media\/proxy\//);
  assert.equal(fetching, true, 'an uncached image is fetched now');
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const remote = await remoteMediaCache();
  assert.equal(await remote.isPinned(fresh), true);

  // Already cached: nothing to fetch, still pinned.
  const cached = (await (await post('/internal/remote-media/pin', { url: SOURCE, holder })).json()) as { fetching: boolean };
  assert.equal(cached.fetching, false);

  // A release dated before the latest pin (a retried one) leaves it alone.
  assert.deepEqual(await (await post('/internal/remote-media/unpin', { holder, before: 0 })).json(), { released: 0, kept: 'newer-pin' });
  assert.equal(await remote.isPinned(fresh), true);

  const released = (await (await post('/internal/remote-media/unpin', { holder })).json()) as { released: number };
  assert.equal(released.released, 2);
  assert.equal(await remote.isPinned(fresh), false);

  assert.equal((await post('/internal/remote-media/pin', { url: 'file:///etc/passwd', holder })).status, 400);
  assert.equal((await post('/internal/remote-media/pin', { url: fresh, holder }, 'wrong')).status, 401);
});

/** A cached asset of its own: earlier tests take SOURCE's copy down, which removes the shared one. */
async function savedAsset(fill: string): Promise<string> {
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const sha = fill.repeat(64);
  await saveAsset({
    assetId: sha, ownerId: 'remote:social.example', ownerIds: ['remote:social.example'], sha256: sha,
    mimeType: 'image/webp', size: 10, canonicalUrl: `https://media.example/${sha}.webp`, visibility: 'public',
    variants: { original: `https://media.example/${sha}.webp`, thumbnail: `https://media.example/${sha}-thumb.webp` },
    createdAt: new Date().toISOString()
  });
  return sha;
}

test('refreshing a profile picture fetches it now, again when the copy is old, and skips a fresh copy', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const post = (body: unknown, token = TOKEN) =>
    fetch(`${baseUrl}/internal/remote-media/refresh`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  const ASSET = await savedAsset('d');
  const avatar = `https://social.example/avatars/${Date.now()}.png`;
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const remote = await remoteMediaCache();
  const recent = `https://social.example/avatars/recent-${Date.now()}.png`;
  await remote.record(recent, ASSET, 'image/webp');
  const answer = (await (await post({ items: [
    { url: avatar, account: 'https://social.example/users/bob' },
    { url: recent },
    { url: 'file:///etc/passwd' }
  ] })).json()) as { items: Array<{ url: string; status: string }> };
  assert.deepEqual(answer.items.map((item) => item.status), ['fetching', 'fresh', 'invalid']);

  // Copy older than the refresh window: fetched again while the old copy stays served.
  const old = `https://social.example/headers/${Date.now()}.png`;
  await remote.record(old, ASSET, 'image/webp');
  const entry = (await remote.lookup(old))!;
  const { redis } = await import('../src/queue/redisClient.ts');
  const { remoteSourceId } = await import('../src/remote/remoteMediaCache.ts');
  await redis.set(`media:remote:src:${remoteSourceId(old)}`, JSON.stringify({ ...entry, cachedAt: new Date(Date.now() - 3_600_000).toISOString() }));
  const again = (await (await post({ items: [{ url: old }] })).json()) as { items: Array<{ status: string }> };
  assert.equal(again.items[0].status, 'fetching');
  assert.equal((await remote.lookup(old))?.sha256, ASSET, 'the old copy is still the one served');

  // A pinned copy (a post's card image) stays as it was, however old.
  const pinnedOld = `https://social.example/cards/${Date.now()}.png`;
  await remote.record(pinnedOld, ASSET, 'image/webp');
  await remote.pin(pinnedOld, `https://pod.example/alice/data/notes/pin-${Date.now()}`);
  const pinnedEntry = (await remote.lookup(pinnedOld))!;
  await redis.set(`media:remote:src:${remoteSourceId(pinnedOld)}`, JSON.stringify({ ...pinnedEntry, cachedAt: new Date(Date.now() - 3_600_000).toISOString() }));
  const kept = (await (await post({ items: [{ url: pinnedOld }] })).json()) as { items: Array<{ status: string }> };
  assert.equal(kept.items[0].status, 'fresh');
  assert.equal(await remote.claimFetch(pinnedOld), true, 'no fetch was started');

  assert.equal((await post({ items: [{ url: avatar }] }, 'wrong')).status, 401);
});

test('a view of a week-old copy serves it and re-checks the source once in the background', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const { redis } = await import('../src/queue/redisClient.ts');
  const { remoteSourceId } = await import('../src/remote/remoteMediaCache.ts');
  const remote = await remoteMediaCache();
  const ASSET = await savedAsset('e');
  const avatar = `https://social.example/avatars/old-${Date.now()}.png`;
  await remote.record(avatar, ASSET, 'image/webp');
  const entry = (await remote.lookup(avatar))!;
  await redis.set(`media:remote:src:${remoteSourceId(avatar)}`, JSON.stringify({ ...entry, cachedAt: new Date(Date.now() - 8 * 24 * 3_600_000).toISOString() }));

  const path = new URL(await proxyLink(avatar)).pathname;
  const first = await fetch(`${baseUrl}${path}`, { redirect: 'manual' });
  assert.equal(first.status, 302, 'the cached copy is served at once');
  assert.equal(first.headers.get('location'), `https://media.example/${ASSET}.webp`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await remote.claimRevalidation(avatar), false, 'the view claimed the re-check');
  assert.equal(await remote.claimFetch(avatar), false, 'and started the fetch');
});

test("a pinned card image is linked to the posting account, so suspending it by actor or DID reaches the copy", async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const post = (route: string, body: unknown) =>
    fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  const stamp = Date.now();
  const holder = `at://did:plc:pin${stamp}/app.bsky.feed.post/3kq`;
  const image = `https://news.example/og-account-${stamp}.jpg`;
  const actor = `https://pod.example/pin${stamp}`;
  const did = `did:plc:pin${stamp}`;

  const pinned = await post('/internal/remote-media/pin', { url: image, holder, accounts: [actor, did, 'not an account'] });
  assert.equal(pinned.status, 200, 'an entry that is not an account is left out, not a failure');
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const remote = await remoteMediaCache();
  assert.equal(await remote.isBlocked(image), false);

  try {
    assert.equal((await post('/internal/remote-media/block-account', { accounts: [did], reason: 'suspended' })).status, 200);
    assert.equal(await remote.isBlocked(image), true, 'suspending the DID blocks the pinned copy');
    assert.equal((await post('/internal/remote-media/unblock-account', { accounts: [did] })).status, 200);
    assert.equal((await post('/internal/remote-media/block-account', { accounts: [actor], reason: 'suspended' })).status, 200);
    assert.equal(await remote.isBlocked(image), true, 'suspending the actor blocks it too');
  } finally {
    await post('/internal/remote-media/unblock-account', { accounts: [actor, did] });
    await post('/internal/remote-media/unpin', { holder });
  }
});

test('a video link says how to show it once the file is here, and nothing before', async (t) => {
  if (!redisUp) return t.skip('no Redis');
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const remote = await remoteMediaCache();
  const sources = { gif: ['c', 'gif'], video: ['d', undefined] } as const;
  for (const [name, [digit, presentation]] of Object.entries(sources)) {
    const sha = digit.repeat(64);
    await saveAsset({
      assetId: sha, ownerId: 'remote:mastodon.example', ownerIds: ['remote:mastodon.example'], sha256: sha,
      mimeType: 'video/mp4', size: 10, canonicalUrl: `https://media.example/${sha}.mp4`, visibility: 'public',
      ...(presentation ? { presentation } : {}), variants: { original: `https://media.example/${sha}.mp4` }, createdAt: new Date().toISOString()
    });
    await remote.record(`https://mastodon.example/media/${name}.mp4`, sha, 'video/mp4');
  }
  const response = await fetch(`${baseUrl}/internal/remote-media/links`, {
    method: 'POST', headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ items: ['gif', 'video', 'never-seen'].map((name) => ({ url: `https://mastodon.example/media/${name}.mp4`, kind: 'video' }))
      .concat([{ url: 'https://mastodon.example/media/gif.mp4' } as never]) })
  });
  const { items } = await response.json() as { items: Array<{ link: string; presentation?: string }> };
  assert.deepEqual(items.map((item) => item.presentation), ['gif', 'video', undefined, undefined]);
  assert.ok(items.every((item) => item.link.startsWith('https://media.example/media/proxy/')));
});

test('says what the visual review found in a file that is here, and fetches the others only when asked', async (t) => {
  if (!redisUp) return t.skip('no Redis');
  const { remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const { saveAsset } = await import('../src/storage/assetStore.ts');
  const { redis } = await import('../src/queue/redisClient.ts');
  const { MediaStreams } = await import('../src/contracts/MediaStreams.ts');
  const remote = await remoteMediaCache();
  const sha = '7'.repeat(64);
  const at = (name: string) => `https://review.example/${name}.jpg`;
  const asset = {
    assetId: sha, ownerId: 'remote:review.example', ownerIds: ['remote:review.example'], sha256: sha, mimeType: 'image/webp', size: 10,
    canonicalUrl: `https://media.example/${sha}.webp`, visibility: 'public' as const, variants: { original: `https://media.example/${sha}.webp` },
    createdAt: new Date().toISOString()
  };
  await saveAsset({ ...asset, visualReview: { nsfw: 0.91, nsfl: 0.02 } });
  // The same bytes again, this time without a review: what was found stays.
  await saveAsset(asset);
  await remote.record(at('here'), sha, 'image/webp');
  await remote.markFailed(at('gone'), 60);
  const ask = async (fetchNow?: boolean) => {
    const response = await fetch(`${baseUrl}/internal/remote-media/links`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ items: ['here', 'gone', 'missing'].map((name) => ({ url: at(name) })), ...(fetchNow ? { fetch: true } : {}) })
    });
    const { items } = await response.json() as { items: Array<{ url: string; link: string }> };
    return items.map(({ url: _url, link: _link, ...rest }) => rest);
  };
  const expected = [{ state: 'ready', visualReview: { nsfw: 0.91, nsfl: 0.02 } }, { state: 'failed' }, {}];
  const queued = () => redis.xLen(MediaStreams.FETCH);
  const before = await queued();
  assert.deepEqual(await ask(), expected);
  assert.equal(await queued(), before);
  // Far more often than the remote host's limit allows fetches: waiting for one takes nothing from it.
  for (let asked = 0; asked < 70; asked += 1) assert.deepEqual(await ask(true), expected);
  assert.equal(await queued(), before + 1, 'one fetch, however often it is asked for');
  assert.equal(await remote.admitFetch('https://review.example/other.jpg', { perHostPerMinute: 2, perMinute: 1_000_000 }), 'ok');
});

test('a video whose reader went on is left out when its turn comes, and one still waited for is not', async (t) => {
  if (!redisUp) return t.skip('no local Redis');
  const { leaveOutUnwanted, remoteMediaCache } = await import('../src/remote/remoteMediaProxy.ts');
  const { remoteSourceId } = await import('../src/remote/remoteMediaCache.ts');
  const { redis } = await import('../src/queue/redisClient.ts');
  const remote = await remoteMediaCache();
  const source = `https://loops.example/videos/${Date.now()}.mp4`;
  const wanted = `media:remote:wanted:${remoteSourceId(source)}`;
  const job = { sourceUrl: source, ownerId: 'remote:loops.example', onlyIfWanted: 'true' };
  const link = new URL(await proxyLink(source)).pathname;
  const readers = async () => (await redis.ttl(wanted));

  // Told to ask again: wanted until they have had the time to.
  assert.equal((await fetch(`${baseUrl}${link}`, { redirect: 'manual' })).status, 503);
  assert.ok((await readers()) > 20);
  assert.equal(await leaveOutUnwanted(job), false);
  const queued = await redis.xRevRange('media:fetch', '+', '-', { COUNT: 1 });
  assert.equal(queued[0]?.message.sourceUrl, source);
  assert.equal(queued[0]?.message.onlyIfWanted, 'true');

  // So it is when there is no room to start anything: one that is under way isn't lost for that.
  await redis.del(wanted);
  const { config } = await import('../src/config/config.ts');
  const perMinute = config.remoteMediaFetchesPerMinute;
  config.remoteMediaFetchesPerMinute = 0;
  assert.equal((await fetch(`${baseUrl}${link}`, { redirect: 'manual' })).status, 503);
  config.remoteMediaFetchesPerMinute = perMinute;
  assert.ok((await readers()) > 45);

  // Two who mark it at once: the longer time holds, whoever comes first.
  for (let round = 0; round < 20; round += 1) {
    await redis.del(wanted);
    await Promise.all(round % 2 ? [remote.keepWanted(source, 10), remote.keepWanted(source, 600)] : [remote.keepWanted(source, 600), remote.keepWanted(source, 10)]);
    assert.ok((await readers()) > 500);
  }

  // An app asks what is in one that a reader started and left: wanted for as long as it keeps asking, and no longer.
  const check = (url: string) => fetch(`${baseUrl}/internal/remote-media/links`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ url, kind: 'video' }], fetch: true })
  });
  await redis.del(wanted);
  assert.equal((await check(source)).status, 200);
  assert.ok((await readers()) > 0 && (await readers()) <= 5);
  assert.equal(await leaveOutUnwanted(job), false);

  // So is one that such a check started itself.
  const checked = `https://loops.example/videos/${Date.now()}-checked.mp4`;
  await check(checked);
  const started = await redis.xRevRange('media:fetch', '+', '-', { COUNT: 1 });
  assert.equal(started[0]?.message.sourceUrl, checked);
  assert.equal(await leaveOutUnwanted(started[0]!.message), false);
  assert.ok((await redis.ttl(`media:remote:wanted:${remoteSourceId(checked)}`)) <= 5);
  await redis.del(`media:remote:wanted:${remoteSourceId(checked)}`);
  assert.equal(await leaveOutUnwanted(started[0]!.message), true);
  assert.equal(await remote.isFetching(checked), false);
  await redis.xDel('media:fetch', started[0]!.id);

  // One that a post of ours holds on to is got whoever looks.
  const pinned = `https://loops.example/videos/${Date.now()}-pinned.jpg`;
  await fetch(`${baseUrl}/internal/remote-media/pin`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: pinned, holder: 'https://pod.example/posts/1' })
  });
  await check(pinned);
  const held = await redis.xRevRange('media:fetch', '+', '-', { COUNT: 1 });
  assert.equal(held[0]?.message.sourceUrl, pinned);
  assert.equal(held[0]?.message.onlyIfWanted, undefined);
  await redis.xDel('media:fetch', held[0]!.id);

  // Gone while waiting: wanted no longer than that.
  await redis.del(wanted);
  const leaving = new AbortController();
  const left = fetch(`${baseUrl}${link}`, { signal: leaving.signal }).catch(() => undefined);
  setTimeout(() => leaving.abort(), 100);
  await left;
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.ok((await readers()) <= 10);
  await redis.del(wanted);
  // Only what a view asked for is left out.
  assert.equal(await leaveOutUnwanted({ ...job, onlyIfWanted: '' }), false);
  assert.equal(await leaveOutUnwanted({ ...job, ownerId: 'https://pod.example/alice' }), false);
  assert.equal(await leaveOutUnwanted(job), true);
  assert.equal(await remote.isFetching(source), false);
  await redis.xDel('media:fetch', queued[0]!.id);
});
