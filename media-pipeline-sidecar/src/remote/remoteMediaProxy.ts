import { mediaFederationBlocks } from './federationBlocks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../config/config';
import type { CanonicalAsset, VisualReviewScores } from '../contracts/CanonicalAsset';
import { MediaStreams } from '../contracts/MediaStreams';
import { logger } from '../logger';
import { enqueue } from '../queue/producer';
import { initRedis, redis } from '../queue/redisClient';
import { deleteAsset, loadAsset } from '../storage/assetStore';
import { objectKeyFromCanonicalMediaUrl } from '../storage/cdnUrlBuilder';
import { deleteFromFilebase } from '../storage/filebaseClient';
import { purgeCdnUrls } from '../storage/cdnPurge';
import { publicObjectKeys, publicObjectUrls } from '../storage/assetQuarantine';
import { buildMediaObjectUrl } from '../storage/mediaObjectLayout';
import { LOCAL_BLOB_KEYS, withAssetGcLock, type AssetGcStore } from '../storage/assetGc';
import { normalizeRemoteAccount, RemoteMediaCache, type RemoteCacheStore, signRemoteProxyPath, verifyRemoteProxyPathWithRotation } from './remoteMediaCache';
import { isInternalBearerAuthorized } from '../server/internalBlobs';
import { isOwnMediaUrl, ownMediaOrigins } from './ownMediaOrigins';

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
const MAX_WAITING_REQUESTS = 64;
/** How long a video stays wanted after its reader was last seen waiting, and after the time they were told to ask again. */
const WANTED_WHILE_WAITING_SECONDS = 10;
const WANTED_UNTIL_ASKED_AGAIN_SECONDS = 25;
/** How long a file stays wanted after an app last asked what is in it: it asks several times a second while it waits. */
const WANTED_WHILE_CHECKED_SECONDS = 5;
/** As long as a fetch claim lasts. */
const WANTED_ANYWAY_SECONDS = 600;
let waitingRequests = 0;

let cache: RemoteMediaCache | null = null;

export async function remoteMediaCache(): Promise<RemoteMediaCache> {
  if (!cache) {
    await initRedis();
    cache = new RemoteMediaCache(redis as unknown as RemoteCacheStore, {
      retentionDays: config.remoteMediaRetentionDays,
      rejectsHost: (hostname) => mediaFederationBlocks().rejectsMediaFrom(hostname)
    });
  }
  return cache;
}

export function isRemoteOwner(ownerId: string | undefined): boolean {
  return typeof ownerId === 'string' && ownerId.startsWith(REMOTE_OWNER_PREFIX);
}

function isRemoteAccount(value: string): boolean {
  try {
    normalizeRemoteAccount(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Deletes a remote asset's objects and record unless a local account also holds the bytes. False when an upload holds
 * them now or storage didn't delete them all: the cache then tries again on its next pass.
 */
export async function removeRemoteAssetIfUnowned(sha256: string): Promise<boolean> {
  await initRedis();
  // Under the GC lock and only while no local upload of the same bytes is in
  // flight (see assetGc.ts); the owners are re-read under the lock.
  let gone = false;
  const ran = await withAssetGcLock(redis as unknown as AssetGcStore, sha256, async () => { gone = await removeUnownedLocked(sha256); });
  return ran && gone;
}

async function removeUnownedLocked(sha256: string): Promise<boolean> {
  const asset = await loadAsset(sha256);
  if (!asset) return true;
  const owners = asset.ownerIds?.length ? asset.ownerIds : [asset.ownerId];
  if (owners.some((owner) => !isRemoteOwner(owner))) return true;
  const removed: string[] = [];
  let complete = true;
  for (const key of await remoteObjectKeys(asset)) {
    // The same key may hold a local account's ATProto blob of identical bytes.
    if (await redis.sIsMember(LOCAL_BLOB_KEYS, key)) continue;
    try {
      await deleteFromFilebase(key);
      removed.push(buildMediaObjectUrl(key));
    } catch (error) {
      complete = false;
      logger.warn({ sha256, key, error: error instanceof Error ? error.message : String(error) }, 'remote-media-object-delete-failed');
    }
  }
  // The record names what is left to delete, so it goes last.
  if (complete) await deleteAsset(sha256);
  // Takedowns, suspensions and evictions all end here: clear the edge copies too.
  await purgeCdnUrls(removed);
  return complete;
}

/** Every public object of a remote asset, with the streaming segments that videos cached before Dec 2026 have. */
async function remoteObjectKeys(asset: CanonicalAsset): Promise<string[]> {
  try {
    return await publicObjectKeys(asset);
  } catch (error) {
    // The segments could not be listed: what the record names goes all the same.
    logger.warn({ sha256: asset.sha256, error: error instanceof Error ? error.message : String(error) }, 'remote-media-segments-not-listed');
    return publicObjectUrls(asset)
      .map((url) => objectKeyFromCanonicalMediaUrl(url))
      .filter((key): key is string => Boolean(key) && !key!.startsWith('private/'));
  }
}

export async function handleRemoteMediaProxy(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = new URL(request.url || '/', 'http://localhost');
  if (!url.pathname.startsWith('/media/proxy/')) return false;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    send(response, 405, { allow: 'GET, HEAD' });
    return true;
  }
  const link = config.remoteMediaProxySecret
    ? verifyRemoteProxyPathWithRotation(
        url.pathname,
        [config.remoteMediaProxySecret, config.remoteMediaProxySecretPrevious].filter(Boolean)
      )
    : null;
  if (!link) {
    send(response, 404);
    return true;
  }
  const sourceUrl = link.url;
  const variant = url.searchParams.get('variant');
  const remote = await remoteMediaCache();
  if (link.account) await remote.linkAccount(sourceUrl, link.account);

  let entry = await remote.lookup(sourceUrl);
  if (await remote.isBlocked(sourceUrl, entry?.sha256, link.account)) {
    send(response, 410);
    return true;
  }

  let asset = entry ? await loadAsset(entry.sha256) : null;
  if (!asset) {
    // Each miss holds its request open while the pipeline fetches; past a
    // bound, answer at once instead of piling up waiting requests.
    if (waitingRequests >= MAX_WAITING_REQUESTS) {
      await askAgainLater(remote, sourceUrl, response, 5);
      return true;
    }
    if (await remote.recentlyFailed(sourceUrl)) {
      send(response, 404);
      return true;
    }
    if (!(await fetchQueueHasRoom())) {
      // Views must never push local uploads out of the shared fetch queue.
      await askAgainLater(remote, sourceUrl, response, 30);
      return true;
    }
    const admission = await remote.admitFetch(sourceUrl, {
      perHostPerMinute: config.remoteMediaFetchesPerHostPerMinute,
      perMinute: config.remoteMediaFetchesPerMinute
    });
    if (admission === 'recently-failed') {
      send(response, 404);
      return true;
    }
    if (admission !== 'ok') {
      await askAgainLater(remote, sourceUrl, response, 30);
      return true;
    }
    // Before the claim: whoever gives up an unwanted fetch looks at this again after letting go of it.
    await remote.keepWanted(sourceUrl, WANTED_WHILE_WAITING_SECONDS);
    if (await remote.claimFetch(sourceUrl)) {
      await enqueue(MediaStreams.FETCH, {
        onlyIfWanted: 'true',
        sourceUrl,
        ownerId: `${REMOTE_OWNER_PREFIX}${new URL(sourceUrl).host}`,
        visibility: 'public',
        traceId: randomUUID(),
        alt: '',
        contentWarning: '',
        isSensitive: 'false'
      });
    }
    waitingRequests += 1;
    try {
      const deadline = Date.now() + config.remoteMediaWaitMs;
      let wantedUntil = Date.now() + (WANTED_WHILE_WAITING_SECONDS * 1000) / 2;
      while (!asset && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        // The reader went on to something else: nobody is there to answer, or to keep it wanted.
        if (response.destroyed) return true;
        if (Date.now() > wantedUntil) {
          await remote.keepWanted(sourceUrl, WANTED_WHILE_WAITING_SECONDS);
          wantedUntil = Date.now() + (WANTED_WHILE_WAITING_SECONDS * 1000) / 2;
        }
        entry = await remote.lookup(sourceUrl);
        asset = entry ? await loadAsset(entry.sha256) : null;
        // The fetch failed for good (gone, refused, wrong type): answer now
        // rather than holding the reader until the wait runs out.
        if (!asset && (await remote.recentlyFailed(sourceUrl))) break;
      }
    } finally {
      waitingRequests -= 1;
    }
    if (!asset && (await remote.recentlyFailed(sourceUrl))) {
      send(response, 404);
      return true;
    }
    if (!asset) {
      await askAgainLater(remote, sourceUrl, response, 5);
      return true;
    }
    if (await remote.isBlocked(sourceUrl, asset.sha256, link.account)) {
      send(response, 410);
      return true;
    }
  }

  await remote.touch(sourceUrl);
  // A copy fetched long ago is fetched again in the background, so an image
  // replaced at the same address is picked up; this view still gets the copy
  // it has. Same limits as any view's fetch, and one fetch per source at a time.
  // A pinned copy (a post's card image) stays the image as it was when the post was made.
  if (entry && remote.ageMs(entry) > config.remoteMediaRevalidateHours * 3_600_000) {
    void (async () => {
      if (await remote.isPinned(sourceUrl)) return;
      // Once an hour per source at most, so views of a stale copy don't use up the host's fetch budget.
      if (await remote.claimRevalidation(sourceUrl)) await startRemoteFetch(remote, sourceUrl, { refetch: true });
    })().catch((error) => {
      logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'remote-media-revalidate-failed');
    });
  }
  const target =
    (variant === 'thumbnail' && asset.variants.thumbnail) ||
    (variant === 'preview' && asset.variants.preview) ||
    asset.variants.original ||
    asset.canonicalUrl;
  // Short: a takedown must stop the redirect quickly, even where it is cached.
  send(response, 302, { location: target, 'cache-control': 'public, max-age=300' });
  return true;
}

/**
 * Starts fetching a pinned source now unless it is cached, blocked, failed
 * recently or already being fetched. Same limits as a view: per remote host,
 * overall, and never crowding local uploads out of the fetch queue. When a
 * limit says no, the first view fetches it instead. Returns whether a fetch
 * is under way.
 */
async function startPinnedFetch(remote: RemoteMediaCache, sourceUrl: string): Promise<boolean> {
  return startRemoteFetch(remote, sourceUrl, { refetch: false });
}

/**
 * Starts a fetch of a remote source under the view limits. With `refetch`, a
 * source that is already cached is fetched again (its copy stays served until
 * the new one is recorded); without it, a cached source is left alone. With
 * `onlyIfWanted`, it is given up when nobody asks for it any more.
 */
async function startRemoteFetch(
  remote: RemoteMediaCache,
  sourceUrl: string,
  { refetch, onlyIfWanted = false }: { refetch: boolean; onlyIfWanted?: boolean }
): Promise<boolean> {
  const entry = await remote.lookup(sourceUrl);
  if (!refetch && entry && (await loadAsset(entry.sha256))) return false;
  if (await remote.isBlocked(sourceUrl, entry?.sha256)) return false;
  if (!(await fetchQueueHasRoom())) return false;
  const admission = await remote.admitFetch(sourceUrl, {
    perHostPerMinute: config.remoteMediaFetchesPerHostPerMinute,
    perMinute: config.remoteMediaFetchesPerMinute
  });
  if (admission !== 'ok') return false;
  // Also when a view started it already, whose reader may not stay.
  await remote.keepWanted(sourceUrl, onlyIfWanted ? WANTED_WHILE_CHECKED_SECONDS : WANTED_ANYWAY_SECONDS);
  if (!(await remote.claimFetch(sourceUrl))) return true;
  await enqueue(MediaStreams.FETCH, {
    ...(onlyIfWanted ? { onlyIfWanted: 'true' } : {}),
    sourceUrl,
    ownerId: `${REMOTE_OWNER_PREFIX}${new URL(sourceUrl).host}`,
    visibility: 'public',
    traceId: randomUUID(),
    alt: '',
    contentWarning: '',
    isSensitive: 'false'
  });
  return true;
}

/**
 * Whether to leave out a remote file that a view or an app's check asked for, because nobody waits for it any more:
 * they swiped past it, and getting it would only keep those behind it in the queue waiting. The next one starts it again.
 */
export async function leaveOutUnwanted(message: Record<string, string>): Promise<boolean> {
  if (message.onlyIfWanted !== 'true' || !message.sourceUrl || !isRemoteOwner(message.ownerId)) return false;
  try {
    return await (await remoteMediaCache()).giveUpUnwanted(message.sourceUrl);
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'remote-media-wanted-check-failed');
    return false;
  }
}

/** Remote fetches stop being admitted at half the stream's trim threshold. */
async function fetchQueueHasRoom(): Promise<boolean> {
  try {
    const length = await (redis as unknown as { xLen(key: string): Promise<number> }).xLen(MediaStreams.FETCH);
    return length < Math.max(1, Math.floor(config.streamMaxLen / 2));
  } catch {
    return false;
  }
}

/** Drops remote media that nobody viewed for the retention period, or that no longer fits, on a timer; returns a stop function. */
export function startRemoteMediaEviction(intervalMs = 15 * 60 * 1000): () => void {
  const timer = setInterval(() => {
    void (async () => {
      try {
        const remote = await remoteMediaCache();
        const dropped = await remote.evictUnviewed(removeRemoteAssetIfUnowned);
        if (dropped > 0) logger.info({ dropped }, 'remote-media-evicted');
        const retried = await remote.retryRemovals(removeRemoteAssetIfUnowned);
        if (retried > 0) logger.info({ retried }, 'remote-media-removals-finished');
        await remote.countExisting(async (sha256) => (await loadAsset(sha256))?.size ?? 0);
        const overLimit = await remote.evictOverLimit(config.remoteMediaMaxBytes, removeRemoteAssetIfUnowned);
        if (overLimit > 0) logger.info({ dropped: overLimit, bytes: await remote.totalBytes() }, 'remote-media-evicted-over-limit');
      } catch (error) {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'remote-media-eviction-failed');
      }
    })();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Not here yet. A fetch that is under way stays wanted until the reader has had the time to ask again. */
async function askAgainLater(remote: RemoteMediaCache, sourceUrl: string, response: ServerResponse, seconds: number): Promise<void> {
  await remote.keepWanted(sourceUrl, seconds + WANTED_UNTIL_ASKED_AGAIN_SECONDS);
  send(response, 503, { 'retry-after': String(seconds) });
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
 *   POST /internal/remote-media/links    {"items": [{"url", "account"?}]} or {"urls": [...]}
 *                                        -> {"links": {url: proxyUrl}} or {"items": [{url, account?, link}]}
 *                                        An item with "kind": "video" whose file is already here also gets
 *                                        "presentation": "gif" (short and silent: show it as a GIF) or "video".
 *                                        "state": "ready" once the file is here, with the visual review's
 *                                        scores ("visualReview": {nsfw, nsfl}) when it was reviewed; "failed"
 *                                        when it won't come for now; absent while it isn't here. With
 *                                        "fetch": true beside items, files that aren't here are fetched now.
 *   POST /internal/remote-media/block    {"sourceUrl"?, "sha256"?, "reason"}
 *   POST /internal/remote-media/unblock  {"sourceUrl"?, "sha256"?}
 *   POST /internal/remote-media/block-account    {"accounts": [...], "reason"}  (suspension)
 *   POST /internal/remote-media/unblock-account  {"accounts": [...]}
 *   POST /internal/remote-media/pin      {"url", "holder", "account"?, "accounts"?, "at"?} -> {"link", "fetching"}
 *                                        A link-card image of one of our own posts (holder: the post's
 *                                        id). It is fetched now, so the copy is the image as it was when
 *                                        the post was made, and kept while the post exists.
 *   POST /internal/remote-media/unpin    {"holder", "before"?} -> {"released", "kept"?}  (the post was deleted)
 *   POST /internal/remote-media/refresh  {"items": [{"url", "account"?}]} -> {"items": [{url, status}]}
 *                                        A remote profile's avatar and banner, when the profile changed or
 *                                        one of our accounts followed it: fetched now (again, if cached
 *                                        more than REMOTE_MEDIA_REFRESH_MIN_AGE_SECONDS ago), so the first
 *                                        view doesn't wait and a replaced image is picked up. Up to 8 items.
 *                                        status: fetching | fresh | deferred (a limit said no) | blocked | invalid
 *   POST /internal/remote-media/forget   {"urls": [...]} -> {"forgotten"}  (up to 100: a story that is over;
 *                                        its copy goes now instead of 45 days after its last view, unless pinned)
 * Links are only made for http(s) URLs; the proxy key never leaves this service.
 */
export async function handleRemoteMediaInternal(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = new URL(request.url || '/', 'http://localhost');
  const action = /^\/internal\/remote-media\/(links|block|unblock|block-account|unblock-account|status|pin|unpin|refresh|forget)$/.exec(url.pathname)?.[1];
  if (!action) return false;
  if (!isInternalBearerAuthorized(request.headers.authorization)) {
    sendJson(response, 401, { error: 'unauthorized' });
    return true;
  }
  if (request.method !== 'POST') {
    sendJson(response, 405, { error: 'method-not-allowed' });
    return true;
  }
  // Only minting proxy links needs the proxy configured; takedowns never do.
  if ((action === 'links' || action === 'pin' || action === 'refresh') && (!config.remoteMediaProxySecret || !config.remoteMediaProxyBaseUrl)) {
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
    const base = config.remoteMediaProxyBaseUrl.replace(/\/$/, '');
    const own = ownMediaOrigins();
    const sign = (source: string, account?: string): string | null => {
      // Our own media, or a link this proxy already made: kept as it is.
      if (isOwnMediaUrl(source, own)) return source;
      try {
        return `${base}${signRemoteProxyPath(source, config.remoteMediaProxySecret, account)}`;
      } catch {
        return null; // not an http(s) URL, or not an account
      }
    };
    if (Array.isArray(body.items)) {
      const items = await Promise.all(body.items.slice(0, 100).map(async (item) => {
        if (!item || typeof item !== 'object') return null;
        const { url: source, account, kind } = item as Record<string, unknown>;
        if (typeof source !== 'string') return null;
        const accountValue = typeof account === 'string' ? account : undefined;
        const signed = sign(source, accountValue);
        if (!signed) return null;
        const known = signed !== source ? await remoteFile(source, kind === 'video', body.fetch === true) : { state: 'ready' as const };
        return { url: source, ...(accountValue ? { account: accountValue } : {}), link: signed, ...known };
      }));
      sendJson(response, 200, { items: items.filter((item) => item !== null) });
      return true;
    }
    const urls = Array.isArray(body.urls) ? body.urls.filter((value): value is string => typeof value === 'string').slice(0, 100) : [];
    const links: Record<string, string> = {};
    for (const source of urls) {
      const signed = sign(source);
      if (signed) links[source] = signed;
    }
    sendJson(response, 200, { links });
    return true;
  }

  if (action === 'refresh') {
    const items = Array.isArray(body.items) ? body.items.slice(0, 8) : [];
    const remote = await remoteMediaCache();
    const own = ownMediaOrigins();
    const minAgeMs = config.remoteMediaRefreshMinAgeSeconds * 1000;
    const results: Array<{ url: string; status: string }> = [];
    for (const item of items) {
      const { url: source, account } = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      if (typeof source !== 'string') continue;
      let status: string;
      try {
        if (isOwnMediaUrl(source, own)) {
          status = 'fresh';
        } else {
          if (typeof account === 'string' && isRemoteAccount(account)) await remote.linkAccount(source, account);
          const entry = await remote.lookup(source);
          if (await remote.isBlocked(source, entry?.sha256, typeof account === 'string' ? account : undefined)) {
            status = 'blocked';
          } else if (entry && (await loadAsset(entry.sha256)) && (remote.ageMs(entry) < minAgeMs || (await remote.isPinned(source)))) {
            // Fetched moments ago, or pinned by a post (kept as it was when the post was made).
            status = 'fresh';
          } else {
            status = (await startRemoteFetch(remote, source, { refetch: true })) ? 'fetching' : 'deferred';
          }
        }
      } catch {
        status = 'invalid';
      }
      results.push({ url: source, status });
    }
    sendJson(response, 200, { items: results });
    return true;
  }

  if (action === 'forget') {
    const urls = Array.isArray(body.urls) ? body.urls.filter((value): value is string => typeof value === 'string').slice(0, 100) : [];
    const remote = await remoteMediaCache();
    let forgotten = 0;
    for (const source of urls) {
      if (!/^https?:\/\//iu.test(source) || !URL.canParse(source)) continue;
      if (await remote.forget(source, removeRemoteAssetIfUnowned)) forgotten += 1;
    }
    sendJson(response, 200, { forgotten });
    return true;
  }

  if (action === 'pin' || action === 'unpin') {
    const holder = typeof body.holder === 'string' ? body.holder : '';
    const remote = await remoteMediaCache();
    if (action === 'unpin') {
      try {
        // `before` (epoch ms): when the post was deleted. A retried release
        // then leaves alone a pin made later under a reused id or AT-URI.
        const before = typeof body.before === 'number' && Number.isFinite(body.before) ? body.before : undefined;
        const released = await remote.unpinHolder(holder, { pinnedBefore: before });
        sendJson(response, 200, released === 'newer-pin' ? { released: 0, kept: 'newer-pin' } : { released });
      } catch {
        sendJson(response, 400, { error: 'invalid-holder' });
      }
      return true;
    }
    const source = typeof body.url === 'string' ? body.url : '';
    // The posting account (its ActivityPub actor and DID): linked to the
    // source so a suspension of either reaches the pinned copy. Up to 4;
    // ones that aren't an account are left out.
    const accounts = [...new Set([body.account, ...(Array.isArray(body.accounts) ? body.accounts : [])])]
      .filter((value): value is string => typeof value === 'string' && isRemoteAccount(value))
      .slice(0, 4);
    let link: string;
    try {
      link = `${config.remoteMediaProxyBaseUrl.replace(/\/$/, '')}${signRemoteProxyPath(source, config.remoteMediaProxySecret, accounts[0])}`;
      // `at` (epoch ms): the caller's clock, the one its dated releases use.
      await remote.pin(source, holder, typeof body.at === 'number' ? body.at : undefined);
      for (const account of accounts) await remote.linkAccount(source, account);
    } catch {
      sendJson(response, 400, { error: 'invalid-url-or-holder' });
      return true;
    }
    sendJson(response, 200, { link, fetching: await startPinnedFetch(remote, source) });
    return true;
  }

  if (action === 'block-account' || action === 'unblock-account') {
    const accounts = Array.isArray(body.accounts) ? body.accounts.filter((value): value is string => typeof value === 'string').slice(0, 10) : [];
    if (accounts.length === 0) {
      sendJson(response, 400, { error: 'accounts-required' });
      return true;
    }
    const remote = await remoteMediaCache();
    let dropped = 0;
    try {
      for (const account of accounts) {
        if (action === 'block-account') {
          dropped += await remote.blockAccount(account, typeof body.reason === 'string' ? body.reason : 'suspended', removeRemoteAssetIfUnowned);
        } else {
          await remote.unblockAccount(account);
        }
      }
    } catch {
      sendJson(response, 400, { error: 'invalid-account' });
      return true;
    }
    sendJson(response, 200, { ok: true, ...(action === 'block-account' ? { dropped } : {}) });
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
    if (action === 'status') {
      // Asked by the pod before it serves or redirects to a file it holds.
      if (!sourceUrl && !sha256) throw new Error('no-target');
      const blocked = sourceUrl ? await remote.isBlocked(sourceUrl, sha256) : await remote.isBlockedHash(sha256!);
      sendJson(response, 200, { blocked });
      return true;
    }
    const { takeDownContent, liftContentTakedown } = await import('./contentTakedown');
    const reason = typeof body.reason === 'string' && body.reason.length > 0 ? body.reason : undefined;
    if (action === 'block') {
      // Blocks serving and ingest of the URL/hash and, for media our own
      // accounts posted, moves the public copies out and purges the CDN.
      const result = await takeDownContent({ sourceUrl, sha256 }, reason ?? 'takedown');
      sendJson(response, 200, { ok: true, ...(result ? { local: result.local, blobs: result.blobs } : {}) });
      return true;
    }
    // Lifts this takedown only; the bytes come back once no other takedown holds them.
    const { lifted, restored } = await liftContentTakedown({ sourceUrl, sha256 }, reason);
    sendJson(response, 200, { ok: true, lifted, restored });
    return true;
  } catch (error) {
    logger.warn({ action, error: error instanceof Error ? error.message : String(error) }, 'remote-media-takedown-failed');
    sendJson(response, 400, { error: 'invalid-target' });
    return true;
  }
}

interface RemoteFile {
  presentation?: 'gif' | 'video';
  state?: 'ready' | 'failed';
  visualReview?: VisualReviewScores;
}

/** What is known of a remote file: how a video is shown, whether it is here, and what the visual review found in it. */
async function remoteFile(sourceUrl: string, isVideo: boolean, fetchNow: boolean): Promise<RemoteFile> {
  try {
    const remote = await remoteMediaCache();
    const entry = await remote.lookup(sourceUrl);
    const asset = entry ? await loadAsset(entry.sha256) : null;
    if (asset) {
      return {
        ...(isVideo ? { presentation: asset.presentation === 'gif' ? 'gif' as const : 'video' as const } : {}),
        state: 'ready',
        ...(asset.visualReview ? { visualReview: asset.visualReview } : {})
      };
    }
    if ((await remote.recentlyFailed(sourceUrl)) || (await remote.isBlocked(sourceUrl, entry?.sha256))) return { state: 'failed' };
    // Asked again and again while it is on its way: only the first counts against the remote host's limit.
    if (fetchNow) {
      // First, so that one being given up just now is either kept or seen to be gone.
      await remote.keepWanted(sourceUrl, WANTED_WHILE_CHECKED_SECONDS);
      if (!(await remote.isFetching(sourceUrl))) await startRemoteFetch(remote, sourceUrl, { refetch: false, onlyIfWanted: true });
    }
    return {};
  } catch {
    return {}; // the link matters more
  }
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
