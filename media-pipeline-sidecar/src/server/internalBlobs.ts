import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileTypeFromBuffer } from 'file-type';
import { config } from '../config/config';
import { logger } from '../logger';
import {
  deleteFromFilebase,
  downloadFromFilebase,
  headFilebaseObject,
  uploadToFilebase
} from '../storage/filebaseClient';
import { buildMediaObjectUrl } from '../storage/mediaObjectLayout';
import { purgeCdnUrls } from '../storage/cdnPurge';
import { LOCAL_BLOB_KEYS, pinAssetForWriteBestEffort, type AssetGcStore } from '../storage/assetGc';
import { redis } from '../queue/redisClient';
import { loadAsset } from '../storage/assetStore';
import { hasLocationMetadata } from '../processing/locationMetadata';
import {
  isAtprotoRenditionProfile,
  renderForAtproto,
  RenditionTooLargeError
} from '../processing/atprotoRenditions';

/**
 * Internal blob API for the fedify sidecar's ATProto blob store.
 *
 *   PUT    /internal/blobs/<sha256>                   exact bytes (ATProto uploadBlob); the
 *                                                     sniffed MIME type wins over the declared
 *                                                     one, as in the reference PDS;
 *                                                     `x-reject-location-metadata: 1` refuses
 *                                                     media that carries a location
 *                                                     `x-blob-state: temporary` keeps an upload
 *                                                     no record references yet out of public
 *                                                     delivery (under private/) until publish
 *   POST   /internal/blobs/<sha256>/publish?mimeType= makes a temporary upload public
 *   GET    /internal/blobs/<sha256>?mimeType=         bytes (public or temporary)
 *   GET    /internal/blobs/<sha256>/meta?mimeType=    { sha256, size, mimeType, url } or 404
 *   DELETE /internal/blobs/<sha256>?mimeType=         deletes the object unless a canonical
 *                                                     media asset uses it
 *   POST   /internal/blobs/<sha256>/quarantine?mimeType=    moves the object out of the
 *   POST   /internal/blobs/<sha256>/unquarantine?mimeType=  public bucket and back (takedowns)
 *   POST   /internal/blobs/prepare?profile=<p>        body = source bytes: stores an ATProto
 *   POST   /internal/blobs/<sha256>/prepare?profile=<p>&mimeType=   rendition (see
 *                                                     processing/atprotoRenditions.ts) and
 *                                                     returns { sha256, size, mimeType, url }
 *
 * Bytes are stored once at `<sha256>.<ext>` in the public bucket, the same key
 * the pipeline uses for its own processed originals, so a blob that is also an
 * ActivityPub image is one object. The ATProto CID is derived from the same
 * SHA-256 by the caller. The body is hashed here and must match the path.
 *
 * Bearer-authenticated with INTERNAL_BEARER_TOKEN; never exposed publicly.
 */

const BLOB_PATH = /^\/internal\/blobs\/([0-9a-f]{64})(?:\/(meta|quarantine|unquarantine|prepare|publish))?$/;
const PREPARE_PATH = '/internal/blobs/prepare';
const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/webm': 'weba',
  'text/vtt': 'vtt'
};

export function blobObjectKey(sha256: string, mimeType: string): string {
  const extension = MIME_EXTENSIONS[normalizeMime(mimeType)] || 'bin';
  return `${sha256}.${extension}`;
}

function normalizeMime(value: string | undefined | null): string {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

function isAllowedBlobMime(mimeType: string): boolean {
  // Never a type a browser runs as a document (SVG and other XML).
  if (/(?:svg|xml|html)/.test(mimeType)) return false;
  // text/vtt for app.bsky.embed.video captions.
  return /^(image|video|audio)\/[a-z0-9.+-]+$/.test(mimeType) || mimeType === 'text/vtt';
}

/** The sniffed type wins when it is a known media type, as in the reference PDS. */
async function effectiveMime(body: Buffer, declared: string): Promise<string | null> {
  if (declared === 'text/vtt') {
    return body.subarray(0, 16).toString('utf8').replace(/^\uFEFF/, '').startsWith('WEBVTT') ? 'text/vtt' : null;
  }
  // Only recognised bytes are stored. Falling back to the declared type let
  // an SVG or HTML body labelled image/* be stored and served inline from
  // the media origin.
  const detected = (await fileTypeFromBuffer(body))?.mime?.toLowerCase();
  return detected && isAllowedBlobMime(detected) ? detected : null;
}

/** Where an ATProto upload waits, outside public delivery, until a record references it. */
function temporaryBlobKey(key: string): string {
  return `private/blobs/temporary/${key}`;
}

/** The public object, else the temporary copy, else null. */
async function findBlobObject(key: string): Promise<string | null> {
  if ((await headFilebaseObject(key)).exists) return key;
  if (config.mediaPrivateStore === 'none') return null;
  const temporary = temporaryBlobKey(key);
  return (await headFilebaseObject(temporary)).exists ? temporary : null;
}

export function isInternalBearerAuthorized(authorizationHeader: string | undefined): boolean {
  if (!config.token || !authorizationHeader) return false;
  const expected = Buffer.from(`Bearer ${config.token}`);
  const provided = Buffer.from(authorizationHeader);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

function writeJson(response: ServerResponse<IncomingMessage>, status: number, payload: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.end(JSON.stringify(payload));
}

async function readBoundedBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total);
}

export async function handleInternalBlobs(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>
): Promise<boolean> {
  const url = new URL(request.url || '/', 'http://media-pipeline.local');
  if (!url.pathname.startsWith('/internal/blobs/')) return false;

  const authorization = typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
  if (!isInternalBearerAuthorized(authorization)) {
    writeJson(response, 401, { error: 'unauthorized' });
    return true;
  }

  try {
    if (url.pathname === PREPARE_PATH) {
      if (request.method !== 'POST') return methodNotAllowed(response, 'POST');
      const declared = normalizeMime(request.headers['content-type']);
      const body = await readBoundedBody(request, config.blobMaxBytes);
      if (!body) {
        writeJson(response, 413, { error: 'payload-too-large', maxBytes: config.blobMaxBytes });
        return true;
      }
      const mimeType = await effectiveMime(body, declared);
      if (!mimeType) {
        writeJson(response, 415, { error: 'unsupported-media-type' });
        return true;
      }
      await prepareRendition(response, body, mimeType, url.searchParams.get('profile'));
      return true;
    }

    const match = BLOB_PATH.exec(url.pathname);
    if (!match) {
      writeJson(response, 404, { error: 'not-found' });
      return true;
    }
    const sha256 = match[1];
    const action = match[2] ?? '';

    if (action === '' && request.method === 'PUT') {
      // The sniffed type decides (below), as in the reference PDS: clients may
      // send application/octet-stream or no type at all. A declared type a
      // browser would run as a document is refused outright.
      const declared = normalizeMime(request.headers['content-type']);
      if (/(?:svg|xml|html)/.test(declared)) {
        writeJson(response, 415, { error: 'unsupported-media-type' });
        return true;
      }
      const claimed = request.headers['x-content-sha256'];
      if (typeof claimed === 'string' && claimed !== sha256) {
        writeJson(response, 400, { error: 'digest-mismatch' });
        return true;
      }
      const body = await readBoundedBody(request, config.blobMaxBytes);
      if (!body) {
        writeJson(response, 413, { error: 'payload-too-large', maxBytes: config.blobMaxBytes });
        return true;
      }
      const actual = createHash('sha256').update(body).digest('hex');
      if (actual !== sha256) {
        writeJson(response, 400, { error: 'digest-mismatch' });
        return true;
      }
      // Taken-down bytes are never published again, whoever uploads them.
      if (await isTakenDown(sha256)) {
        writeJson(response, 410, { error: 'taken-down' });
        return true;
      }
      const mimeType = await effectiveMime(body, declared);
      if (!mimeType) {
        writeJson(response, 415, { error: 'unsupported-media-type' });
        return true;
      }
      if (request.headers['x-reject-location-metadata'] === '1' && (await hasLocationMetadata(body, mimeType))) {
        writeJson(response, 422, { error: 'location-metadata' });
        return true;
      }
      const blobKey = blobObjectKey(sha256, mimeType);
      // An upload no record references yet (ATProto uploadBlob) is not public:
      // it waits under private/ until a record makes it permanent (publish).
      // Bytes already public (an ActivityPub copy, another account's blob) stay
      // where they are.
      if (request.headers['x-blob-state'] === 'temporary' && config.mediaPrivateStore !== 'none') {
        if (!(await headFilebaseObject(blobKey)).exists) {
          const stored = await uploadToFilebase({
            key: temporaryBlobKey(blobKey),
            body,
            contentType: mimeType,
            objectClass: 'canonical-original'
          });
          writeJson(response, 200, { sha256, size: body.byteLength, mimeType, key: stored.key, temporary: true });
          return true;
        }
      } else if (request.headers['x-blob-state'] === 'temporary') {
        logger.warn({ sha256 }, 'temporary-blob-stored-public-no-private-store');
      }
      await trackLocalBlobKey(sha256, blobKey, 'add');
      const stored = await uploadToFilebase({
        key: blobKey,
        body,
        contentType: mimeType,
        objectClass: 'canonical-original'
      });
      writeJson(response, 200, { sha256, size: body.byteLength, mimeType, key: stored.key, url: stored.url });
      return true;
    }

    const mimeType = normalizeMime(url.searchParams.get('mimeType'));
    if (!isAllowedBlobMime(mimeType)) {
      writeJson(response, 400, { error: 'mimeType query parameter is required' });
      return true;
    }
    const key = blobObjectKey(sha256, mimeType);

    if (action === '' && request.method === 'GET') {
      const found = await findBlobObject(key);
      if (!found) {
        writeJson(response, 404, { error: 'not-found' });
        return true;
      }
      const bytes = await downloadFromFilebase(found);
      response.statusCode = 200;
      response.setHeader('content-type', mimeType);
      response.setHeader('content-length', String(bytes.byteLength));
      response.setHeader('cache-control', 'no-store');
      response.end(bytes);
      return true;
    }

    if (action === 'meta' && request.method === 'GET') {
      const found = await findBlobObject(key);
      if (!found) {
        writeJson(response, 404, { error: 'not-found' });
        return true;
      }
      const head = await headFilebaseObject(found);
      const temporary = found !== key;
      writeJson(response, 200, {
        sha256,
        size: head.contentLength ?? null,
        mimeType,
        key: found,
        ...(temporary ? { temporary: true } : { url: buildMediaObjectUrl(key) })
      });
      return true;
    }

    if (action === 'publish' && request.method === 'POST') {
      // A record now references the blob: its bytes become public. Taken-down
      // bytes are refused even when a public copy is still there (a takedown
      // blocks the hash first; moving the objects can fail after it).
      if (await isTakenDown(sha256)) {
        writeJson(response, 410, { error: 'taken-down' });
        return true;
      }
      const published = async (): Promise<true> => {
        await trackLocalBlobKey(sha256, key, 'add');
        writeJson(response, 200, { published: true, url: buildMediaObjectUrl(key) });
        return true;
      };
      if ((await headFilebaseObject(key)).exists) return published();
      const from = temporaryBlobKey(key);
      if (config.mediaPrivateStore === 'none' || !(await headFilebaseObject(from)).exists) {
        // Another record may have published the same bytes in between.
        if ((await headFilebaseObject(key)).exists) return published();
        writeJson(response, 404, { error: 'not-found' });
        return true;
      }
      await trackLocalBlobKey(sha256, key, 'add');
      await uploadToFilebase({ key, body: await downloadFromFilebase(from), contentType: mimeType, objectClass: 'canonical-original' });
      await deleteFromFilebase(from);
      writeJson(response, 200, { published: true, url: buildMediaObjectUrl(key) });
      return true;
    }

    if (action === '' && request.method === 'DELETE') {
      // A canonical media asset keyed by the same SHA-256 means ActivityPub
      // still publishes these bytes; only the ATProto hold goes away.
      if (await loadAsset(sha256)) {
        writeJson(response, 200, { deleted: false, reason: 'in-use' });
        return true;
      }
      if (config.mediaPrivateStore !== 'none') {
        const temporary = temporaryBlobKey(key);
        if ((await headFilebaseObject(temporary)).exists) await deleteFromFilebase(temporary);
      }
      const head = await headFilebaseObject(key);
      if (head.exists) await deleteFromFilebase(key);
      await trackLocalBlobKey(sha256, key, 'remove');
      const cdnPurge = head.exists ? await purgeCdnUrls([buildMediaObjectUrl(key)]) : 'not-configured';
      writeJson(response, 200, { deleted: head.exists, cdnPurge });
      return true;
    }

    if ((action === 'quarantine' || action === 'unquarantine') && request.method === 'POST') {
      // An ATProto blob takedown is a takedown of these bytes: the same path as
      // a moderation takedown by hash, held under its own reason so revoking
      // one leaves the other in force.
      const { takeDownContent, liftContentTakedown } = await import('../remote/contentTakedown');
      const requested = url.searchParams.get('reason');
      if (requested !== null && !TAKEDOWN_REASON.test(requested)) {
        writeJson(response, 400, { error: 'invalid-reason' });
        return true;
      }
      const reason = requested ?? AT_BLOB_TAKEDOWN_REASON;
      if (action === 'quarantine') {
        const result = await takeDownContent({ sha256 }, reason);
        const blobs = result && 'keys' in result.blobs ? result.blobs : null;
        if (result && !blobs) throw new Error('blob quarantine failed');
        writeJson(response, 200, {
          moved: (blobs?.keys.length ?? 0) > 0,
          cdnPurge: blobs?.cdnPurge ?? 'not-configured',
          ...(result ? { local: result.local } : {})
        });
      } else {
        const { lifted, restored } = await liftContentTakedown({ sha256 }, reason);
        writeJson(response, 200, { moved: restored > 0, cdnPurge: 'not-configured', lifted });
      }
      return true;
    }

    if (action === 'prepare' && request.method === 'POST') {
      if (await isTakenDown(sha256)) {
        writeJson(response, 410, { error: 'taken-down' });
        return true;
      }
      const head = await headFilebaseObject(key);
      if (!head.exists) {
        writeJson(response, 404, { error: 'not-found' });
        return true;
      }
      await prepareRendition(response, await downloadFromFilebase(key), mimeType, url.searchParams.get('profile'));
      return true;
    }

    return methodNotAllowed(response, 'GET, PUT, DELETE, POST');
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, 'internal-blob-request-failed');
    if (!response.headersSent) writeJson(response, 502, { error: 'storage-unavailable' });
    else response.destroy();
    return true;
  }
}

const AT_BLOB_TAKEDOWN_REASON = 'at-blob';
/** A takedown's own hold, e.g. `at-blob` or `account:did:plc:...`. */
const TAKEDOWN_REASON = /^[A-Za-z0-9:._%-]{1,256}$/;

async function isTakenDown(sha256: string): Promise<boolean> {
  // The server connects Redis at start; never wait here for a connection,
  // since the client retries forever (same as local blob key tracking).
  if (!redis.isReady) {
    logger.warn({ sha256 }, 'takedown-check-skipped-redis-not-ready');
    return false;
  }
  const { isContentTakenDown } = await import('../remote/contentTakedown');
  return isContentTakenDown(sha256);
}

function methodNotAllowed(response: ServerResponse<IncomingMessage>, allow: string): true {
  response.setHeader('allow', allow);
  writeJson(response, 405, { error: 'method-not-allowed' });
  return true;
}

async function prepareRendition(
  response: ServerResponse<IncomingMessage>,
  source: Buffer,
  mimeType: string,
  profile: string | null
): Promise<void> {
  if (!isAtprotoRenditionProfile(profile)) {
    writeJson(response, 400, { error: 'profile must be post-image, external-thumb, profile-image or post-video' });
    return;
  }
  const expectsVideo = profile === 'post-video';
  if (expectsVideo !== mimeType.startsWith('video/') || (!expectsVideo && !mimeType.startsWith('image/'))) {
    writeJson(response, 415, { error: 'unsupported-media-type' });
    return;
  }
  try {
    const sourceSha256 = createHash('sha256').update(source).digest('hex');
    if (await isTakenDown(sourceSha256)) {
      writeJson(response, 410, { error: 'taken-down' });
      return;
    }
    const rendition = await renderForAtproto(source, mimeType, profile);
    const sha256 = createHash('sha256').update(rendition.buffer).digest('hex');
    if (await isTakenDown(sha256)) {
      writeJson(response, 410, { error: 'taken-down' });
      return;
    }
    const renditionKey = blobObjectKey(sha256, rendition.mimeType);
    // The rendition key can equal a remote asset's canonical WebP: track it as
    // a local blob so evicting that remote asset never deletes it.
    await trackLocalBlobKey(sha256, renditionKey, 'add');
    const stored = await uploadToFilebase({
      key: renditionKey,
      body: rendition.buffer,
      contentType: rendition.mimeType,
      objectClass: 'canonical-original'
    });
    writeJson(response, 200, {
      sha256,
      size: rendition.buffer.byteLength,
      mimeType: rendition.mimeType,
      width: rendition.width,
      height: rendition.height,
      sourceSha256,
      key: stored.key,
      url: stored.url
    });
  } catch (error) {
    if (error instanceof RenditionTooLargeError) {
      writeJson(response, 422, { error: 'rendition-too-large' });
      return;
    }
    throw error;
  }
}

/**
 * Records which object keys hold a local account's blob (see assetGc.ts).
 * Best effort: a removal of remote media needs its lock in the same Redis,
 * so without Redis nothing can delete the blob either.
 */
async function trackLocalBlobKey(sha256: string, key: string, change: 'add' | 'remove'): Promise<void> {
  // The server connects Redis at start (ingress enqueues through it); never
  // wait for a connection here, since the client retries forever.
  if (!redis.isReady) {
    logger.warn({ key }, 'local-blob-key-tracking-unavailable');
    return;
  }
  try {
    if (change === 'add') {
      await pinAssetForWriteBestEffort(redis as unknown as AssetGcStore, sha256);
      await redis.sAdd(LOCAL_BLOB_KEYS, key);
    } else {
      await redis.sRem(LOCAL_BLOB_KEYS, key);
    }
  } catch (error) {
    logger.warn({ key, error: error instanceof Error ? error.message : String(error) }, 'local-blob-key-tracking-unavailable');
  }
}
