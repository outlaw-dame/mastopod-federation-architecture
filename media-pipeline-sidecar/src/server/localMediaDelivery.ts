import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { config } from '../config/config';
import { logger } from '../logger';
import { getLocalObjectHandle } from '../storage/localObjectStore';
import { headFilebaseObject, openStoredObject } from '../storage/filebaseClient';
import { SIGNED_PATH_MARKER, verifySignedMediaPath } from '../storage/mediaSigning';

const DENIED_UNSIGNED_PREFIXES = ['private/', 'private-transient/'];

/**
 * Serves `/media/*`.
 *
 * - `/media/_s/<exp>/<sig>/private/<name>/<role>`: private tier, only with a
 *   valid, unexpired signature issued by the pod after its access check.
 *   Works for the local and the S3 private store.
 * - `/media/private/...`, `/media/private-transient/...` and transient
 *   handoff objects: always refused without a signature.
 * - anything else: public objects from the local file backend (development
 *   and single-host deployments; production public media is served by the CDN).
 */
export async function handleLocalMediaDelivery(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>
): Promise<boolean> {
  const parsedUrl = new URL(request.url || '/', 'http://media-pipeline.local');
  if (!parsedUrl.pathname.startsWith('/media/')) {
    return false;
  }

  const method = request.method || 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    writeResponse(response, 405, {
      allow: 'GET, HEAD',
      'cache-control': 'no-store'
    });
    response.end();
    return true;
  }

  const rawKey = parsedUrl.pathname.slice('/media/'.length);
  let key: string;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    writeResponse(response, 400, { 'cache-control': 'no-store' });
    response.end();
    return true;
  }

  // Only canonical keys: the storage layer strips leading slashes and turns
  // backslashes into slashes, so `//private/x`, `%2Fprivate/x` or
  // `private\\x` would otherwise dodge the `private/` check below and be
  // served unsigned.
  if (!isCanonicalObjectKey(key)) {
    writeResponse(response, 404, { 'cache-control': 'no-store' });
    response.end();
    return true;
  }

  if (key.startsWith(`${SIGNED_PATH_MARKER}/`)) {
    await serveSignedPrivateObject(request, response, key, method);
    return true;
  }

  if (
    DENIED_UNSIGNED_PREFIXES.some((prefix) => key.startsWith(prefix))
    || key.startsWith(`${config.transientObjectPrefix}/`)
  ) {
    writeResponse(response, 403, { 'cache-control': 'no-store' });
    response.end();
    return true;
  }

  if (config.mediaObjectStoreBackend !== 'file') {
    writeResponse(response, 404, { 'cache-control': 'no-store' });
    response.end();
    return true;
  }

  const handle = await getLocalObjectHandle(key);
  if (!handle) {
    writeResponse(response, 404, { 'cache-control': 'no-store' });
    response.end();
    return true;
  }

  await serveLocalHandle(request, response, handle, method, undefined);
  return true;
}

async function serveSignedPrivateObject(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>,
  signedPath: string,
  method: string
): Promise<void> {
  if (config.mediaPrivateStore === 'none') {
    writeResponse(response, 404, { 'cache-control': 'no-store' });
    response.end();
    return;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const verified = verifySignedMediaPath(signedPath, {
    secret: config.mediaUrlSigningSecret,
    nowSeconds,
    maxTtlSeconds: config.mediaSignedUrlMaxTtlSeconds
  });
  if (!verified.ok) {
    writeResponse(response, 403, { 'cache-control': 'no-store', 'x-media-denied': verified.reason });
    response.end();
    return;
  }

  const browserCacheSeconds = Math.max(0, Math.min(verified.exp - nowSeconds, config.mediaPrivateMaxCacheSeconds));
  const privateHeaders = {
    cacheControl: `private, max-age=${browserCacheSeconds}`,
    extra: {
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
      vary: 'Origin'
    }
  };

  if (config.mediaPrivateStore === 'local') {
    const handle = await getLocalObjectHandle(verified.key);
    if (!handle) {
      writeResponse(response, 404, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    await serveLocalHandle(request, response, handle, method, privateHeaders);
    return;
  }

  try {
    const head = await headFilebaseObject(verified.key);
    if (!head.exists || head.contentLength === undefined) {
      writeResponse(response, 404, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    const size = head.contentLength;
    const range = parseRangeHeader(typeof request.headers.range === 'string' ? request.headers.range : undefined, size);
    if (range === 'invalid') {
      writeObjectHeaders(response, head.contentType, privateHeaders.cacheControl, 'inline', undefined, undefined, size);
      applyExtraHeaders(response, privateHeaders.extra);
      response.statusCode = 416;
      response.setHeader('content-range', `bytes */${size}`);
      response.end();
      return;
    }

    if (method === 'HEAD') {
      writeObjectHeaders(response, head.contentType, privateHeaders.cacheControl, 'inline', undefined, undefined, range ? range.end - range.start + 1 : size);
      applyExtraHeaders(response, privateHeaders.extra);
      response.statusCode = range ? 206 : 200;
      if (range) response.setHeader('content-range', `bytes ${range.start}-${range.end}/${size}`);
      response.end();
      return;
    }

    const opened = await openStoredObject(verified.key, range || undefined);
    if (!opened) {
      writeResponse(response, 404, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    writeObjectHeaders(response, opened.contentType || head.contentType, privateHeaders.cacheControl, 'inline', opened.etag, opened.lastModified, opened.contentLength);
    applyExtraHeaders(response, privateHeaders.extra);
    response.statusCode = range ? 206 : 200;
    if (range) response.setHeader('content-range', `bytes ${range.start}-${range.end}/${size}`);
    await pipeline(opened.body, response);
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, 'private-media-delivery-failed');
    if (!response.headersSent) {
      writeResponse(response, 502, { 'cache-control': 'no-store' });
      response.end();
    } else {
      response.destroy();
    }
  }
}

async function serveLocalHandle(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>,
  handle: NonNullable<Awaited<ReturnType<typeof getLocalObjectHandle>>>,
  method: string,
  override: { cacheControl: string; extra: Record<string, string> } | undefined
): Promise<void> {
  const cacheControl = override ? override.cacheControl : handle.cacheControl;
  const contentLength = handle.contentLength ?? 0;
  const finishHeaders = () => {
    if (override) applyExtraHeaders(response, override.extra);
  };
  const conditionalResult = evaluateConditionalRequest(request, handle.etag, handle.lastModified);
  if (conditionalResult === 'not-modified') {
    writeObjectHeaders(response, handle.contentType, cacheControl, handle.contentDisposition, handle.etag, handle.lastModified, contentLength);
    finishHeaders();
    response.statusCode = 304;
    response.end();
    return;
  }

  const range = parseRangeHeader(typeof request.headers.range === 'string' ? request.headers.range : undefined, contentLength);
  if (range === 'invalid') {
    writeObjectHeaders(response, handle.contentType, cacheControl, handle.contentDisposition, handle.etag, handle.lastModified, contentLength);
    finishHeaders();
    response.statusCode = 416;
    response.setHeader('content-range', `bytes */${contentLength}`);
    response.end();
    return;
  }

  if (range) {
    const partialLength = range.end - range.start + 1;
    writeObjectHeaders(response, handle.contentType, cacheControl, handle.contentDisposition, handle.etag, handle.lastModified, partialLength);
    finishHeaders();
    response.statusCode = 206;
    response.setHeader('content-range', `bytes ${range.start}-${range.end}/${contentLength}`);
    if (method === 'HEAD') {
      response.end();
      return;
    }

    await pipeline(createReadStream(handle.filePath, { start: range.start, end: range.end }), response);
    return;
  }

  writeObjectHeaders(response, handle.contentType, cacheControl, handle.contentDisposition, handle.etag, handle.lastModified, contentLength);
  finishHeaders();
  response.statusCode = 200;
  if (method === 'HEAD') {
    response.end();
    return;
  }

  await pipeline(createReadStream(handle.filePath), response);
}

function applyExtraHeaders(response: ServerResponse<IncomingMessage>, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) {
    response.setHeader(name, value);
  }
}

function writeObjectHeaders(
  response: ServerResponse<IncomingMessage>,
  contentType: string | undefined,
  cacheControl: string | undefined,
  contentDisposition: string | undefined,
  etag: string | undefined,
  lastModified: Date | undefined,
  contentLength: number
): void {
  writeResponse(response, response.statusCode || 200, {
    'content-type': contentType || 'application/octet-stream',
    'cache-control': cacheControl || 'public, max-age=60',
    'content-disposition': contentDisposition || 'inline',
    'x-content-type-options': 'nosniff',
    // Media is never a document: if a stored object were ever script-capable,
    // opening it directly still runs nothing and reaches nothing.
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'cross-origin',
    'accept-ranges': 'bytes',
    'content-length': String(contentLength)
  });

  if (etag) {
    response.setHeader('etag', etag);
  }

  if (lastModified) {
    response.setHeader('last-modified', lastModified.toUTCString());
  }
}

function writeResponse(
  response: ServerResponse<IncomingMessage>,
  statusCode: number,
  headers: Record<string, string>
): void {
  response.statusCode = statusCode;
  for (const [key, value] of Object.entries(headers)) {
    response.setHeader(key, value);
  }
}

function evaluateConditionalRequest(
  request: IncomingMessage,
  etag: string | undefined,
  lastModified: Date | undefined
): 'proceed' | 'not-modified' {
  const ifNoneMatch = typeof request.headers['if-none-match'] === 'string'
    ? request.headers['if-none-match']
    : undefined;
  if (etag && ifNoneMatch && ifNoneMatch.split(',').map((entry) => entry.trim()).includes(etag)) {
    return 'not-modified';
  }

  const ifModifiedSince = typeof request.headers['if-modified-since'] === 'string'
    ? request.headers['if-modified-since']
    : undefined;
  if (lastModified && ifModifiedSince) {
    const parsed = Date.parse(ifModifiedSince);
    if (Number.isFinite(parsed) && lastModified.getTime() <= parsed) {
      return 'not-modified';
    }
  }

  return 'proceed';
}

function parseRangeHeader(
  header: string | undefined,
  size: number
): { start: number; end: number } | null | 'invalid' {
  if (!header) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) {
    return 'invalid';
  }

  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) {
    return 'invalid';
  }

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffixLength = Number.parseInt(rawEnd, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return 'invalid';
    }

    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd ? Number.parseInt(rawEnd, 10) : size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
    return 'invalid';
  }

  return {
    start,
    end: Math.min(end, size - 1)
  };
}

/** A key exactly as stored: no leading slash, no backslash, no empty, `.` or `..` segment, no control characters. */
export function isCanonicalObjectKey(key: string): boolean {
  if (!key || key.length > 1024) return false;
  if (key.startsWith('/') || key.includes('\\') || /[\u0000-\u001f\u007f]/.test(key)) return false;
  return key.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}
