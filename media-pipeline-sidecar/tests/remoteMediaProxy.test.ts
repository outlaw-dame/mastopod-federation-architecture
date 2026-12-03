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
