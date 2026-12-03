import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../config/config';
import { logger } from '../logger';
import { downloadFromFilebase, headFilebaseObject, uploadToFilebase } from '../storage/filebaseClient';

/**
 * Internal blob API for the fedify sidecar's ATProto blob store.
 *
 *   PUT /internal/blobs/<sha256>   body = exact blob bytes, Content-Type = MIME
 *   GET /internal/blobs/<sha256>?mimeType=<MIME>
 *
 * Bytes are stored once at `<sha256>.<ext>` in the public bucket, the same key
 * the pipeline uses for its own processed originals, so a blob that is also an
 * ActivityPub image is one object. The ATProto CID is derived from the same
 * SHA-256 by the caller. The body is hashed here and must match the path.
 *
 * Bearer-authenticated with INTERNAL_BEARER_TOKEN; never exposed publicly.
 */

const SHA256_PATH = /^\/internal\/blobs\/([0-9a-f]{64})$/;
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
  'audio/webm': 'weba'
};

export function blobObjectKey(sha256: string, mimeType: string): string {
  const extension = MIME_EXTENSIONS[normalizeMime(mimeType)] || 'bin';
  return `${sha256}.${extension}`;
}

function normalizeMime(value: string | undefined | null): string {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

function isAllowedBlobMime(mimeType: string): boolean {
  return /^(image|video|audio)\/[a-z0-9.+-]+$/.test(mimeType);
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

  const match = SHA256_PATH.exec(url.pathname);
  if (!match) {
    writeJson(response, 404, { error: 'not-found' });
    return true;
  }
  const sha256 = match[1];

  try {
    if (request.method === 'PUT') {
      const mimeType = normalizeMime(request.headers['content-type']);
      if (!isAllowedBlobMime(mimeType)) {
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
      const stored = await uploadToFilebase({
        key: blobObjectKey(sha256, mimeType),
        body,
        contentType: mimeType,
        objectClass: 'canonical-original'
      });
      writeJson(response, 200, { sha256, size: body.byteLength, key: stored.key, url: stored.url });
      return true;
    }

    if (request.method === 'GET') {
      const mimeType = normalizeMime(url.searchParams.get('mimeType'));
      if (!isAllowedBlobMime(mimeType)) {
        writeJson(response, 400, { error: 'mimeType query parameter is required' });
        return true;
      }
      const key = blobObjectKey(sha256, mimeType);
      const head = await headFilebaseObject(key);
      if (!head.exists) {
        writeJson(response, 404, { error: 'not-found' });
        return true;
      }
      const bytes = await downloadFromFilebase(key);
      response.statusCode = 200;
      response.setHeader('content-type', mimeType);
      response.setHeader('content-length', String(bytes.byteLength));
      response.setHeader('cache-control', 'no-store');
      response.end(bytes);
      return true;
    }

    response.setHeader('allow', 'GET, PUT');
    writeJson(response, 405, { error: 'method-not-allowed' });
    return true;
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, 'internal-blob-request-failed');
    if (!response.headersSent) writeJson(response, 502, { error: 'storage-unavailable' });
    else response.destroy();
    return true;
  }
}
