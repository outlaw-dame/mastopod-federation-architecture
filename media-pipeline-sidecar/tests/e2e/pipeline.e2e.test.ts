/**
 * End-to-end test of the media pipeline: the real ingress server and workers
 * as separate processes, a real Redis or Valkey, the file object store and
 * real media made by sharp and ffmpeg. Run with `npm run test:e2e`.
 *
 * Each part below exercises one promise the pipeline makes: uploads are
 * re-encoded without camera metadata, private media is only served through
 * signed links, remote media is proxied, cached and dropped 45 days after its
 * last view, takedowns are checked before anything is served, ATProto blobs
 * stay out of public delivery until published, and work survives the workers
 * or the search index being down.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { countVideoFrames, makeFixtures, probeTags, type MediaFixtures } from './fixtures.ts';
import { SECRETS, startPipeline, waitFor, type PipelineHarness } from './harness.ts';
import { alignedExpiry, signPrivateMediaUrl } from '../../src/storage/mediaSigning.ts';
import { remoteSourceId } from '../../src/remote/remoteMediaCache.ts';
import { INDEX_RETRY_KEY, redisIndexRetryStore } from '../../src/indexing/deferredIndexing.ts';
import { decodeAssetRecord } from '../../src/storage/assetRecordCodec.ts';
import { commandOptions } from 'redis';

interface Asset {
  assetId: string;
  sha256: string;
  ownerId: string;
  ownerIds?: string[];
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  duration?: string;
  visibility?: string;
  canonicalUrl: string;
  digestMultibase?: string;
  blurhash?: string;
  sourceUrls?: string[];
  variants: {
    original: string;
    preview?: string;
    thumbnail?: string;
    playback?: Array<{ url: string; mimeType?: string; width?: number }>;
    streaming?: Array<{ url: string; protocol: string }>;
    alternates?: Array<{ url: string; mimeType: string; width?: number; height?: number }>;
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
let pipeline: PipelineHarness;
let media: MediaFixtures;
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');

async function ingest(body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${pipeline.baseUrl}/internal/media/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRETS.token}` },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, 202, await response.clone().text());
  return ((await response.json()) as { traceId: string }).traceId;
}

/** Puts a file on the fake pod and asks the pipeline to ingest it. */
async function uploadFromPod(name: string, file: Buffer, contentType: string, visibility: 'public' | 'private'): Promise<{ sourceUrl: string; traceId: string }> {
  const sourceUrl = `https://pod.e2e.test/alice/files/${name}`;
  pipeline.state.podFiles.set(sourceUrl, { body: file, contentType });
  const traceId = await ingest({ sourceUrl, ownerId: 'https://pod.e2e.test/alice', sourceResolver: 'activitypods-file', visibility, alt: `alt for ${name}` });
  return { sourceUrl, traceId };
}

async function findAsset(sourceUrl: string): Promise<Asset | null> {
  const ids = await pipeline.redis.sMembers('media:assets:ids');
  for (const id of ids) {
    const raw = await pipeline.redis.get(commandOptions({ returnBuffers: true }), `media:assets:${id}`);
    if (!raw) continue;
    const asset = decodeAssetRecord(raw) as Asset;
    if (asset.sourceUrls?.includes(sourceUrl)) return asset;
  }
  return null;
}

async function dlqEntryFor(traceId: string): Promise<Record<string, string> | null> {
  const entries = await pipeline.redis.xRange('media:dlq', '-', '+');
  for (const entry of entries) {
    if (String(entry.message.payload || '').includes(traceId)) return entry.message as Record<string, string>;
  }
  return null;
}

/** Waits for the asset, failing fast (with the reason) when the job lands in the DLQ instead. */
async function assetOrFailure(sourceUrl: string, traceId: string, timeoutMs = 90_000): Promise<Asset> {
  const result = await waitFor(`asset for ${sourceUrl}`, async () => {
    const asset = await findAsset(sourceUrl);
    if (asset) return { asset } as const;
    const dlq = await dlqEntryFor(traceId);
    if (dlq) return { dlq } as const;
    return null;
  }, timeoutMs);
  if ('dlq' in result) assert.fail(`pipeline refused ${sourceUrl}: ${result.dlq.errorCode} ${result.dlq.error}`);
  return result.asset;
}

async function get(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { redirect: 'manual', ...init });
}

async function bytes(url: string): Promise<Buffer> {
  const response = await get(url);
  assert.equal(response.status, 200, `GET ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function internal(pathname: string, body: unknown): Promise<Response> {
  return fetch(`${pipeline.baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRETS.token}` },
    body: JSON.stringify(body)
  });
}

async function writeTemp(name: string, body: Buffer): Promise<string> {
  const file = path.join(pipeline.dataDir, 'probe', name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body);
  return file;
}

before(async () => {
  pipeline = await startPipeline();
  media = await makeFixtures(path.join(pipeline.dataDir, 'fixtures'));
}, { timeout: 180_000 });

after(async () => {
  await pipeline?.stop();
});

describe('local uploads', { timeout: 300_000 }, () => {
  let photo: Asset;

  it('re-encodes a public photo to WebP without camera or GPS metadata', async () => {
    assert.ok((await sharp(media.jpegWithGps).metadata()).exif, 'fixture must carry EXIF');
    const { sourceUrl, traceId } = await uploadFromPod('photo.jpg', media.jpegWithGps, 'image/jpeg', 'public');
    photo = await assetOrFailure(sourceUrl, traceId);
    assert.equal(photo.mimeType, 'image/webp');
    assert.equal(photo.visibility, 'public');
    assert.equal(photo.width, 640);
    assert.equal(photo.height, 480);
    assert.match(photo.digestMultibase || '', /^z/);
    assert.equal(photo.canonicalUrl, `${pipeline.baseUrl}/media/${photo.sha256}.webp`);

    const response = await get(photo.canonicalUrl);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.match(response.headers.get('cache-control') || '', /immutable/);
    const served = Buffer.from(await response.arrayBuffer());
    assert.equal(sha(served), photo.sha256, 'asset is keyed by the bytes it serves');
    const meta = await sharp(served).metadata();
    assert.equal(meta.exif, undefined, 'EXIF (camera, GPS) must be stripped');
    assert.equal(meta.width, 640);

    assert.equal((await get(photo.variants.preview!)).status, 200);
    const thumb = await sharp(await bytes(photo.variants.thumbnail!)).metadata();
    assert.ok((thumb.width ?? 0) <= 320);

    // Our own apps also get AVIF, under the same hash; federation keeps WebP.
    const avif = photo.variants.alternates?.find((alternate) => alternate.mimeType === 'image/avif');
    assert.ok(avif, 'AVIF alternate for a local photo');
    assert.equal(avif.url, `${pipeline.baseUrl}/media/${photo.sha256}-avif.avif`);
    const avifResponse = await get(avif.url);
    assert.equal(avifResponse.headers.get('content-type'), 'image/avif');
    const avifMeta = await sharp(Buffer.from(await avifResponse.arrayBuffer())).metadata();
    assert.deepEqual([avifMeta.compression, avifMeta.width, avifMeta.exif], ['av1', 640, undefined]);
  });

  it('gives public images a blurhash for clients that show placeholders', async () => {
    assert.ok(photo.blurhash && photo.blurhash.length >= 6, `blurhash missing: ${JSON.stringify(photo.blurhash)}`);
  });

  it('indexes public media in search, but never private media', async () => {
    assert.ok(pipeline.state.bulkRequests.some((body) => body.includes(photo.sha256)));
  });

  it('publishes an animated GIF as a silent looping video, every frame kept', async () => {
    const { sourceUrl, traceId } = await uploadFromPod('anim.gif', media.animatedGif, 'image/gif', 'public');
    const asset = await assetOrFailure(sourceUrl, traceId, 180_000);
    const input = await sharp(media.animatedGif, { animated: true }).metadata();
    assert.ok((input.pages ?? 1) > 1, 'fixture must be animated');
    assert.equal(asset.mimeType, 'video/mp4');
    assert.equal(asset.presentation, 'gif');
    assert.equal(asset.canonicalUrl, `${pipeline.baseUrl}/media/${asset.sha256}.mp4`);
    assert.ok(asset.variants.thumbnail, 'poster thumbnail');
    assert.equal(asset.variants.streaming?.length ?? 0, 0, 'no HLS or DASH for a GIF');
    const original = await writeTemp('anim-original.mp4', await bytes(asset.canonicalUrl));
    const probed = await probeTags(original);
    assert.deepEqual(probed.streams.map((stream) => stream.codec_type), ['video'], 'no audio track');
    assert.equal(await countVideoFrames(original), input.pages, 'every frame survives');
  });

  it('keeps a GIF with transparency as animated WebP', async () => {
    const { sourceUrl, traceId } = await uploadFromPod('sticker.gif', media.transparentGif, 'image/gif', 'public');
    const asset = await assetOrFailure(sourceUrl, traceId);
    assert.equal(asset.mimeType, 'image/webp');
    assert.equal(asset.presentation, undefined);
    const output = await sharp(await bytes(asset.canonicalUrl), { animated: true }).metadata();
    assert.equal(output.pages, 6, 'every frame must survive re-encoding');
    assert.equal(output.hasAlpha, true, 'transparency kept');
  });

  it('transcodes video, keeps the audio and strips location and title tags', async () => {
    const { sourceUrl, traceId } = await uploadFromPod('clip.mp4', media.mp4WithAudio, 'video/mp4', 'public');
    const asset = await assetOrFailure(sourceUrl, traceId, 180_000);
    assert.equal(asset.mimeType, 'video/mp4');
    assert.ok(asset.variants.thumbnail, 'video poster thumbnail');
    assert.ok((asset.variants.playback?.length ?? 0) >= 1, 'at least one playback rendition');
    const original = await writeTemp('clip-original.mp4', await bytes(asset.canonicalUrl));
    const tags = await probeTags(original);
    assert.equal(tags.format.location, undefined, 'location tag must be stripped');
    assert.equal(tags.format.title, undefined, 'title tag must be stripped');
    const playback = await writeTemp('clip-playback.mp4', await bytes(asset.variants.playback![0].url));
    const playbackStreams = (await probeTags(playback)).streams;
    assert.ok(playbackStreams.some((stream) => stream.codec_type === 'video'));
    assert.ok(playbackStreams.some((stream) => stream.codec_type === 'audio'), 'playback keeps the audio track');
  });

  for (const [label, key, contentType] of [
    ['MP3', 'mp3', 'audio/mpeg'],
    ['M4A', 'm4a', 'audio/mp4'],
    ['WAV', 'wav', 'audio/wav']
  ] as const) {
    it(`accepts ${label} audio and strips its tags`, async () => {
      const { sourceUrl, traceId } = await uploadFromPod(`tone.${key}`, media[key], contentType, 'public');
      const asset = await assetOrFailure(sourceUrl, traceId, 120_000);
      assert.match(asset.mimeType, /^audio\//);
      const stored = await writeTemp(`tone-out.${key}`, await bytes(asset.canonicalUrl));
      const probe = await probeTags(stored);
      assert.ok(probe.streams.some((stream) => stream.codec_type === 'audio'));
      assert.equal(probe.format.title, undefined, 'title tag must be stripped');
      assert.equal(probe.format.artist, undefined, 'artist tag must be stripped');
      assert.ok(asset.duration && Number(asset.duration) > 0, 'duration recorded');
      // Opus only for audio we re-encode anyway; MP3 and AAC are kept as sent.
      const opus = asset.variants.alternates?.find((alternate) => alternate.mimeType.startsWith('audio/ogg'));
      if (key === 'wav') {
        assert.ok(opus, 'Opus alternate for WAV');
        const opusProbe = await probeTags(await writeTemp('tone-out.opus.ogg', await bytes(opus.url)));
        assert.deepEqual(opusProbe.streams.map((stream) => stream.codec_name), ['opus']);
        assert.equal(opusProbe.format.artist, undefined);
      } else {
        assert.equal(opus, undefined, `${label} is not re-encoded`);
      }
    });
  }

  it('refuses SVG and other formats without magic bytes', async () => {
    const { sourceUrl, traceId } = await uploadFromPod('evil.svg', media.svg, 'image/svg+xml', 'public');
    const dlq = await waitFor('SVG refusal', () => dlqEntryFor(traceId), 60_000);
    assert.match(dlq.error, /not a recognised format|Unable to determine|Unsupported/);
    assert.equal(await findAsset(sourceUrl), null);
  });

  it('serves private media only through a valid signed link', async () => {
    const before = pipeline.state.bulkRequests.length;
    const { sourceUrl, traceId } = await uploadFromPod('private.png', media.png, 'image/png', 'private');
    const asset = await assetOrFailure(sourceUrl, traceId);
    assert.equal(asset.visibility, 'private');
    const match = /\/media\/private\/([A-Za-z0-9_-]+)\/original\.webp$/.exec(asset.canonicalUrl);
    assert.ok(match, `private canonical URL: ${asset.canonicalUrl}`);
    assert.notEqual(match[1], asset.sha256, 'private object names must not reveal the hash');
    assert.equal((await get(`${pipeline.baseUrl}/media/${asset.sha256}.webp`)).status, 404, 'no public copy');

    assert.equal((await get(asset.canonicalUrl)).status, 403, 'unsigned');
    const now = Math.floor(Date.now() / 1000);
    const signed = signPrivateMediaUrl(asset.canonicalUrl, { secret: SECRETS.signing, exp: alignedExpiry(now, 600) });
    const ok = await get(signed);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('cache-control') || '', /^private/);
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    // One link covers every rendition of the asset.
    assert.equal((await get(signed.replace('/original.webp', '/thumb.webp'))).status, 200);

    const expired = signPrivateMediaUrl(asset.canonicalUrl, { secret: SECRETS.signing, exp: now - 10 });
    assert.equal((await get(expired)).status, 403);
    const forged = signPrivateMediaUrl(asset.canonicalUrl, { secret: 'wrong-secret-0123456789abcdef0123', exp: alignedExpiry(now, 600) });
    assert.equal((await get(forged)).status, 403);
    const tooLong = signPrivateMediaUrl(asset.canonicalUrl, { secret: SECRETS.signing, exp: now + 400 * DAY_MS / 1000 });
    assert.equal((await get(tooLong)).status, 403);

    assert.ok(!pipeline.state.bulkRequests.slice(before).some((body) => body.includes(asset.sha256)), 'private media is not indexed');
  });

  it('keeps no transient copies of sources once processing is done', async () => {
    const root = path.join(pipeline.dataDir, 'objects');
    const leftovers = await fs.readdir(path.join(root, 'transient-media')).catch(() => []);
    const privateTransient = await fs.readdir(path.join(root, 'private', 'transient-media')).catch(() => []);
    assert.deepEqual([...leftovers, ...privateTransient], []);
  });
});

describe('remote media proxy and cache', { timeout: 300_000 }, () => {
  const account = 'https://remote.e2e.test/users/bob';
  let sourceUrl: string;
  let proxyLink: string;
  let asset: Asset;

  const hits = () => pipeline.state.remoteHits.get('remote.e2e.test/remote/cat.png') ?? 0;

  it('mints a signed proxy link and serves the processed copy, fetching once', async () => {
    sourceUrl = `http://remote.e2e.test:${pipeline.fixturePort}/remote/cat.png`;
    // Bytes no local account holds: shared bytes would (rightly) never be evicted.
    const remoteBody = await sharp(media.png).negate({ alpha: false }).png().toBuffer();
    pipeline.state.remoteFiles.set('remote.e2e.test/remote/cat.png', { body: remoteBody, contentType: 'image/png' });
    const links = await internal('/internal/remote-media/links', { items: [{ url: sourceUrl, account }] });
    assert.equal(links.status, 200);
    proxyLink = ((await links.json()) as { items: Array<{ link: string }> }).items[0].link;
    assert.ok(proxyLink.startsWith(`${pipeline.baseUrl}/media/proxy/`));

    const first = await get(proxyLink);
    assert.equal(first.status, 302, await first.clone().text());
    asset = (await findAsset(sourceUrl))!;
    assert.ok(asset, 'remote asset recorded');
    assert.equal(first.headers.get('location'), asset.variants.original);
    assert.equal(first.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(asset.ownerId, 'remote:remote.e2e.test:' + pipeline.fixturePort);
    assert.equal((await get(first.headers.get('location')!)).status, 200);

    const second = await get(proxyLink);
    assert.equal(second.status, 302);
    assert.equal(hits(), 1, 'a cached copy is not fetched again');
    const thumb = await get(`${proxyLink}?variant=thumbnail`);
    assert.equal(thumb.headers.get('location'), asset.variants.thumbnail);
  });

  it('refuses tampered proxy links', async () => {
    const tampered = proxyLink.replace(/\/media\/proxy\/([^/]+)\//, (_m, sig: string) => `/media/proxy/${sig.slice(0, -2)}AA/`);
    assert.equal((await get(tampered)).status, 404);
  });

  it('restarts the 45-day clock on every view', async () => {
    const id = remoteSourceId(sourceUrl);
    await pipeline.redis.zAdd('media:remote:viewed', [{ score: Date.now() - 44 * DAY_MS, value: id }]);
    await get(proxyLink);
    const score = await pipeline.redis.zScore('media:remote:viewed', id);
    assert.ok(score && Date.now() - score < 60_000, 'a view moves last-viewed to now');
  });

  it('keeps media viewed 44 days ago and drops it once 45 days pass without a view', async () => {
    const id = remoteSourceId(sourceUrl);
    await pipeline.redis.zAdd('media:remote:viewed', [{ score: Date.now() - 44 * DAY_MS, value: id }]);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.ok(await findAsset(sourceUrl), 'not yet due');

    await pipeline.redis.zAdd('media:remote:viewed', [{ score: Date.now() - 45 * DAY_MS - 60_000, value: id }]);
    await waitFor('eviction', async () => (await findAsset(sourceUrl)) === null, 20_000);
    assert.equal((await get(asset.variants.original)).status, 404, 'object removed from the store');
    assert.ok(
      pipeline.state.purgeRequests.some((body) => JSON.stringify(body).includes(`${asset.sha256}.webp`)),
      'CDN purge asked for the dropped object'
    );

    const again = await get(proxyLink);
    assert.equal(again.status, 302, 'the next view fetches it again');
    assert.equal(hits(), 2);
  });

  it('keeps local uploads forever, whatever the remote eviction does', async () => {
    const ids = await pipeline.redis.sMembers('media:assets:ids');
    const local = [];
    for (const id of ids) {
      const value = decodeAssetRecord((await pipeline.redis.get(commandOptions({ returnBuffers: true }), `media:assets:${id}`))!) as Asset;
      if (!value.ownerId.startsWith('remote:')) local.push(value);
    }
    assert.ok(local.length > 0);
    const viewed = await pipeline.redis.zRange('media:remote:viewed', 0, -1);
    for (const value of local) {
      assert.ok(!viewed.includes(value.sha256), 'local assets are never on the eviction clock');
    }
  });

  it('answers 410 for a taken-down URL, even with a cached copy, until lifted', async () => {
    assert.equal((await internal('/internal/remote-media/block', { sourceUrl, reason: 'e2e' })).status, 200);
    assert.equal((await get(proxyLink)).status, 410);
    const status = await (await internal('/internal/remote-media/status', { sourceUrl })).json() as { blocked: boolean };
    assert.equal(status.blocked, true);
    assert.equal((await internal('/internal/remote-media/unblock', { sourceUrl, reason: 'e2e' })).status, 200);
    assert.equal((await get(proxyLink)).status, 302);
  });

  it('answers 410 for every link of a suspended account', async () => {
    assert.equal((await internal('/internal/remote-media/block-account', { accounts: [account], reason: 'suspended' })).status, 200);
    assert.equal((await get(proxyLink)).status, 410);
    assert.equal((await internal('/internal/remote-media/unblock-account', { accounts: [account] })).status, 200);
    assert.equal((await get(proxyLink)).status, 302);
  });

  it('refuses remote hosts that resolve to internal addresses', async () => {
    const links = await internal('/internal/remote-media/links', { urls: ['http://127.0.0.1:6379/remote/x.png'] });
    const link = Object.values(((await links.json()) as { links: Record<string, string> }).links)[0];
    const response = await get(link);
    assert.ok([404, 503].includes(response.status), `internal address answered ${response.status}`);
  });
});

describe('takedowns of local media', { timeout: 300_000 }, () => {
  it('stops serving, purges the CDN, refuses re-upload and restores on lift', async () => {
    const { sourceUrl, traceId } = await uploadFromPod('takedown.png', await sharp(media.png).png({ compressionLevel: 1 }).toBuffer(), 'image/png', 'public');
    const asset = await assetOrFailure(sourceUrl, traceId);
    assert.equal((await get(asset.canonicalUrl)).status, 200);
    const purgesBefore = pipeline.state.purgeRequests.length;

    const block = await internal('/internal/remote-media/block', { sha256: asset.sha256, reason: 'e2e-takedown' });
    assert.equal(block.status, 200, await block.clone().text());
    assert.equal((await get(asset.canonicalUrl)).status, 404, 'public copy moved out');
    assert.ok(pipeline.state.purgeRequests.length > purgesBefore, 'CDN purge called');
    const status = await (await internal('/internal/remote-media/status', { sha256: asset.sha256 })).json() as { blocked: boolean };
    assert.equal(status.blocked, true, 'the pod asks this before serving its own copy');

    const reupload = await uploadFromPod('takedown-again.png', await sharp(media.png).png({ compressionLevel: 1 }).toBuffer(), 'image/png', 'public');
    const refused = await waitFor('re-upload refusal', () => dlqEntryFor(reupload.traceId), 60_000);
    assert.match(refused.errorCode, /TAKEN_DOWN/);

    const lift = await internal('/internal/remote-media/unblock', { sha256: asset.sha256, reason: 'e2e-takedown' });
    assert.equal(lift.status, 200);
    assert.equal((await get(asset.canonicalUrl)).status, 200, 'restored after the takedown is lifted');
  });
});

describe('ATProto blobs', { timeout: 120_000 }, () => {
  const blobUrl = (hash: string, suffix = '') => `${pipeline.baseUrl}/internal/blobs/${hash}${suffix}`;
  const auth = { authorization: `Bearer ${SECRETS.token}` };

  it('keeps a temporary blob out of public delivery until it is published', async () => {
    const body = await sharp(media.png).png({ compressionLevel: 2 }).toBuffer();
    const hash = sha(body);
    const put = await fetch(blobUrl(hash), { method: 'PUT', headers: { ...auth, 'content-type': 'image/png', 'x-blob-state': 'temporary' }, body });
    assert.ok(put.ok, `PUT ${put.status} ${await put.clone().text()}`);
    assert.equal((await get(`${pipeline.baseUrl}/media/${hash}.png`)).status, 404, 'temporary blobs are not public');
    const read = await fetch(`${blobUrl(hash)}?mimeType=image/png`, { headers: auth });
    assert.equal(read.status, 200);
    assert.equal(sha(Buffer.from(await read.arrayBuffer())), hash, 'blobs are stored byte for byte');

    const publish = await fetch(`${blobUrl(hash, '/publish')}?mimeType=image/png`, { method: 'POST', headers: auth });
    assert.ok(publish.ok, `publish ${publish.status}`);
    const served = await get(`${pipeline.baseUrl}/media/${hash}.png`);
    assert.equal(served.status, 200);
    assert.equal(sha(Buffer.from(await served.arrayBuffer())), hash);
    const meta = await (await fetch(`${blobUrl(hash, '/meta')}?mimeType=image/png`, { headers: auth })).json() as { size: number };
    assert.equal(meta.size, body.length);
  });

  it('refuses a body whose hash does not match the path, and unauthenticated calls', async () => {
    const body = media.png;
    const wrong = await fetch(blobUrl('0'.repeat(64)), { method: 'PUT', headers: { ...auth, 'content-type': 'image/png' }, body });
    assert.equal(wrong.status, 400);
    const anonymous = await fetch(blobUrl(sha(body)), { method: 'PUT', headers: { 'content-type': 'image/png' }, body });
    assert.equal(anonymous.status, 401);
  });

  it('refuses media carrying a location when asked to', async () => {
    const body = media.jpegWithGps;
    const put = await fetch(blobUrl(sha(body)), {
      method: 'PUT',
      headers: { ...auth, 'content-type': 'image/jpeg', 'x-reject-location-metadata': '1' },
      body
    });
    assert.equal(put.status, 422);
  });
});

describe('when parts of the pipeline are down', { timeout: 300_000 }, () => {
  it('queues uploads while the workers are down and finishes them on restart', async () => {
    await pipeline.stopWorkers();
    const body = await sharp(media.png).rotate(90).png().toBuffer();
    const { sourceUrl, traceId } = await uploadFromPod('queued.png', body, 'image/png', 'public');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await findAsset(sourceUrl), null);
    await pipeline.startWorkers();
    await assetOrFailure(sourceUrl, traceId);
  });

  it('still stores and serves media while the search index is down, and indexes it once search is back', async () => {
    pipeline.state.openSearchStatus = 503;
    let asset: Asset;
    try {
      const body = await sharp(media.png).flip().png().toBuffer();
      const { sourceUrl, traceId } = await uploadFromPod('no-search.png', body, 'image/png', 'public');
      asset = await assetOrFailure(sourceUrl, traceId, 60_000);
      assert.equal((await get(asset.canonicalUrl)).status, 200);
      // Indexing is tried (with its own retries) after the record is saved.
      await waitFor('deferral', () => pipeline.redis.hExists('media:index:retry', asset.sha256), 30_000);
    } finally {
      pipeline.state.openSearchStatus = 200;
    }
    const indexedAt = pipeline.state.bulkRequests.length;
    await waitFor('deferred indexing', async () =>
      pipeline.state.bulkRequests.slice(indexedAt).some((request) => request.includes(asset.sha256))
      && !(await pipeline.redis.hExists('media:index:retry', asset.sha256)), 30_000);
    const retried = pipeline.state.bulkRequests.slice(indexedAt).find((request) => request.includes(asset.sha256))!;
    assert.match(retried, /"version_type":"external_gte"/, 'the retry carries the version of its labels');
  });

  it('keeps the newest deferred labels: older ones never replace or remove them (Lua on this server)', async () => {
    const store = redisIndexRetryStore(pipeline.redis);
    const id = `e2e-version-${Date.now()}`;
    const entry = (label: string, version: number) => JSON.stringify({ signals: [{ source: 's', labels: [label] }], version });
    const first = await store.version();
    assert.ok((await store.version()) > first, 'server clock moves on');
    await store.defer(id, entry('newer', 200), 200);
    await store.defer(id, entry('older', 100), 100);
    assert.match((await pipeline.redis.hGet(INDEX_RETRY_KEY, id))!, /newer/);
    await store.settle(id, 150);
    assert.ok(await pipeline.redis.hExists(INDEX_RETRY_KEY, id), 'an older write does not remove a newer entry');
    await store.settle(id, 200);
    assert.equal(await pipeline.redis.hExists(INDEX_RETRY_KEY, id), false);
    await pipeline.redis.hSet(INDEX_RETRY_KEY, id, '[]'); // written before versions existed
    await store.settle(id, 1);
    assert.equal(await pipeline.redis.hExists(INDEX_RETRY_KEY, id), false);
  });

  it('answers the pod with 503 rather than hanging when a remote host is slow or gone', async () => {
    const links = await internal('/internal/remote-media/links', { urls: [`http://gone.e2e.test:${pipeline.fixturePort}/remote/missing.png`] });
    const link = Object.values(((await links.json()) as { links: Record<string, string> }).links)[0];
    const started = Date.now();
    const response = await get(link);
    assert.ok([404, 503].includes(response.status), `missing remote answered ${response.status}`);
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
    // The failure is remembered: the next view does not fetch again.
    const hitsBefore = pipeline.state.remoteHits.get('gone.e2e.test/remote/missing.png') ?? 0;
    await waitFor('failure mark', async () => (await get(link)).status === 404, 30_000);
    assert.equal(pipeline.state.remoteHits.get('gone.e2e.test/remote/missing.png') ?? 0, hitsBefore);
  });
});
