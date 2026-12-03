import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../config/config';
import type { CanonicalAsset } from '../contracts/CanonicalAsset';
import { MediaStreams } from '../contracts/MediaStreams';
import { logger } from '../logger';
import { enqueue } from '../queue/producer';
import { initRedis, redis } from '../queue/redisClient';
import { deleteAsset, loadAsset } from '../storage/assetStore';
import { objectKeyFromCanonicalMediaUrl } from '../storage/cdnUrlBuilder';
import { deleteFromFilebase } from '../storage/filebaseClient';
import { RemoteMediaCache, type RemoteCacheStore, signRemoteProxyPath, verifyRemoteProxyPath } from './remoteMediaCache';
import { isInternalBearerAuthorized } from '../server/internalBlobs';

/**
 * GET /media/proxy/<sig>/<base64url(url)>[?variant=preview|thumbnail]
 *
 * Serves remote media (other ActivityPub servers, other ATProto PDSes) as the
 * pipeline's processed copy, so readers here never load the remote server
 * directly (their address is not shown to it) and never get its metadata.
 *
 *   cached      -> 302 to the processed object on the CDN; the view restarts
 *                  the retention clock
 *   not cached  -> the pipeline fetches it (SSRF guard, size and type caps);
 *                  the first view waits up to REMOTE_MEDIA_WAIT_MS, then gets
 *                  503 with Retry-After
 *   taken down  -> 410, even when a copy is still cached
 *   bad link    -> 404
 */
export const REMOTE_OWNER_PREFIX = 'remote:';

let cache: RemoteMediaCache | null = null;

export async function remoteMediaCache(): Promise<RemoteMediaCache> {
  if (!cache) {
    await initRedis();
    cache = new RemoteMediaCache(redis as unknown as RemoteCacheStore, { retentionDays: config.remoteMediaRetentionDays });
  }
  return cache;
}

export function isRemoteOwner(ownerId: string | undefined): boolean {
  return typeof ownerId === 'string' && ownerId.startsWith(REMOTE_OWNER_PREFIX);
}

/** Deletes a remote asset's objects and record unless a local account also holds the bytes. */
export async function removeRemoteAssetIfUnowned(sha256: string): Promise<void> {
  const asset = await loadAsset(sha256);
  if (!asset) return;
  const owners = asset.ownerIds?.length ? asset.ownerIds : [asset.ownerId];
  if (owners.some((owner) => !isRemoteOwner(owner))) return;
  for (const url of assetObjectUrls(asset)) {
    const key = objectKeyFromCanonicalMediaUrl(url);
    if (!key || key.startsWith('private/')) continue;
    try {
      await deleteFromFilebase(key);
    } catch (error) {
      logger.warn({ sha256, key, error: error instanceof Error ? error.message : String(error) }, 'remote-media-object-delete-failed');
    }
  }
  await deleteAsset(sha256);
}

function assetObjectUrls(asset: CanonicalAsset): string[] {
  const urls = [asset.canonicalUrl, asset.variants.original, asset.variants.preview, asset.variants.thumbnail];
  for (const playback of asset.variants.playback ?? []) urls.push(playback.url);
  // Streaming manifests point at a directory of segments; the manifest is
  // removed here and the segment prefix is left for bucket lifecycle rules.
  for (const manifest of asset.variants.streaming ?? []) urls.push(manifest.url);
  return [...new Set(urls.filter((url): url is string => typeof url === 'string' && url.length > 0))];
}

export async function handleRemoteMediaProxy(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = new URL(request.url || '/', 'http://localhost');
  if (!url.pathname.startsWith('/media/proxy/')) return false;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(response, 405, { allow: 'GET, HEAD' });
    return true;
  }
  const sourceUrl = verifyRemoteProxyPath(url.pathname, config.remoteMediaProxySecret);
  if (!sourceUrl) {
    send(response, 404);
    return true;
  }
  const variant = url.searchParams.get('variant');
  const remote = await remoteMediaCache();

  let entry = await remote.lookup(sourceUrl);
  if (await remote.isBlocked(sourceUrl, entry?.sha256)) {
    send(response, 410);
    return true;
  }

  let asset = entry ? await loadAsset(entry.sha256) : null;
  if (!asset) {
    if (await remote.claimFetch(sourceUrl)) {
      await enqueue(MediaStreams.FETCH, {
        sourceUrl,
        ownerId: `${REMOTE_OWNER_PREFIX}${new URL(sourceUrl).host}`,
        visibility: 'public',
        traceId: randomUUID(),
        alt: '',
        contentWarning: '',
        isSensitive: 'false'
      });
    }
    const deadline = Date.now() + config.remoteMediaWaitMs;
    while (!asset && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      entry = await remote.lookup(sourceUrl);
      asset = entry ? await loadAsset(entry.sha256) : null;
    }
    if (!asset) {
      send(response, 503, { 'retry-after': '5' });
      return true;
    }
    if (await remote.isBlocked(sourceUrl, asset.sha256)) {
      send(response, 410);
      return true;
    }
  }

  await remote.touch(sourceUrl);
  const target =
    (variant === 'thumbnail' && asset.variants.thumbnail) ||
    (variant === 'preview' && asset.variants.preview) ||
    asset.variants.original ||
    asset.canonicalUrl;
  send(response, 302, { location: target, 'cache-control': 'public, max-age=3600' });
  return true;
}

/** Drops unviewed remote media on a timer; returns a stop function. */
export function startRemoteMediaEviction(intervalMs = 15 * 60 * 1000): () => void {
  const timer = setInterval(() => {
    void (async () => {
      try {
        const remote = await remoteMediaCache();
        const dropped = await remote.evictUnviewed(removeRemoteAssetIfUnowned);
        if (dropped > 0) logger.info({ dropped }, 'remote-media-evicted');
      } catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'remote-media-eviction-failed');
      }
    })();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

function send(response: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  response.statusCode = status;
  response.setHeader('referrer-policy', 'no-referrer');
  if (!headers['cache-control']) response.setHeader('cache-control', 'no-store');
  for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
  response.end();
}

/**
 * Internal API (bearer INTERNAL_BEARER_TOKEN):
 *   POST /internal/remote-media/links    {"urls": [...]} -> {"links": {url: proxyUrl}}
 *   POST /internal/remote-media/block    {"sourceUrl"?, "sha256"?, "reason"}
 *   POST /internal/remote-media/unblock  {"sourceUrl"?, "sha256"?}
 * Links are only made for http(s) URLs; the proxy key never leaves this service.
 */
export async function handleRemoteMediaInternal(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = new URL(request.url || '/', 'http://localhost');
  const action = /^\/internal\/remote-media\/(links|block|unblock)$/.exec(url.pathname)?.[1];
  if (!action) return false;
  if (!isInternalBearerAuthorized(request.headers.authorization)) {
    sendJson(response, 401, { error: 'unauthorized' });
    return true;
  }
  if (request.method !== 'POST') {
    sendJson(response, 405, { error: 'method-not-allowed' });
    return true;
  }
  if (!config.remoteMediaProxySecret || !config.remoteMediaProxyBaseUrl) {
    sendJson(response, 409, { error: 'remote-media-proxy-disabled' });
    return true;
  }
  let body: Record<string, unknown>;
  try {
    body = await readJson(request, 256 * 1024);
  } catch {
    sendJson(response, 400, { error: 'invalid-json' });
    return true;
  }

  if (action === 'links') {
    const urls = Array.isArray(body.urls) ? body.urls.filter((value): value is string => typeof value === 'string').slice(0, 100) : [];
    const base = config.remoteMediaProxyBaseUrl.replace(/\/$/, '');
    const links: Record<string, string> = {};
    for (const source of urls) {
      try {
        links[source] = `${base}${signRemoteProxyPath(source, config.remoteMediaProxySecret)}`;
      } catch {
        // Not an http(s) URL: no link.
      }
    }
    sendJson(response, 200, { links });
    return true;
  }

  const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl : undefined;
  const sha256 = typeof body.sha256 === 'string' && /^[0-9a-f]{64}$/.test(body.sha256) ? body.sha256 : undefined;
  if (!sourceUrl && !sha256) {
    sendJson(response, 400, { error: 'sourceUrl-or-sha256-required' });
    return true;
  }
  const remote = await remoteMediaCache();
  try {
    if (action === 'block') {
      const reason = typeof body.reason === 'string' ? body.reason : 'takedown';
      await remote.block({ sourceUrl, sha256 }, reason, removeRemoteAssetIfUnowned);
    } else {
      await remote.unblock({ sourceUrl, sha256 });
    }
  } catch {
    sendJson(response, 400, { error: 'invalid-target' });
    return true;
  }
  sendJson(response, 200, { ok: true });
  return true;
}

async function readJson(request: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new Error('too-large');
    chunks.push(buffer);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not-object');
  return parsed as Record<string, unknown>;
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(JSON.stringify(payload));
}
