import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand
} from '@aws-sdk/client-s3';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config/config';
import { buildMediaObjectUrl } from './mediaObjectLayout';
import { retryAsync } from '../utils/retry';
import { buildPutObjectPolicy } from './objectStorePolicy';
import {
  copyLocalObjectToPath,
  deleteLocalObject,
  headLocalObject,
  listLocalObjectKeys,
  measureLocalObjects,
  putLocalObject,
  readLocalObject
} from './localObjectStore';
import type { MediaObjectClass, MediaObjectMetadata } from './objectStoreTypes';
import { isPrivateObjectKey } from './mediaSigning';
import { open, readFile, stat } from 'node:fs/promises';
import { logger } from '../logger';

let client: S3Client | null = null;
let clientSignature = '';
let privateClient: S3Client | null = null;
let privateClientSignature = '';

type StoreTarget =
  | { kind: 'local' }
  | { kind: 's3'; bucket: string; client: S3Client; isPrivate: boolean; objectTagging: boolean };

const IPFS_PUBLISHING_S3_HOSTS = [/(^|\.)filebase\.com$/i];

/**
 * Refuses private-tier configurations that would publish private media:
 * a missing signing secret, a private bucket that is the public bucket, or a
 * provider that announces every object to the public IPFS network.
 */
export function assertPrivateMediaConfig(): void {
  if (config.mediaPrivateStore === 'none') {
    return;
  }

  if (!config.mediaUrlSigningSecret || config.mediaUrlSigningSecret.length < 32) {
    throw new Error('MEDIA_URL_SIGNING_SECRET (32+ characters) is required when MEDIA_PRIVATE_STORE is set');
  }

  if (config.mediaPrivateStore === 's3') {
    const privateS3 = config.privateS3;
    if (!privateS3.bucket) {
      throw new Error('MEDIA_PRIVATE_S3_BUCKET is required when MEDIA_PRIVATE_STORE=s3');
    }
    if (privateS3.bucket === config.s3.bucket && sameEndpoint(privateS3.endpoint, config.s3.endpoint)) {
      throw new Error('MEDIA_PRIVATE_S3_BUCKET must not be the public media bucket');
    }
    if (!config.mediaPrivateAllowIpfsProvider && isIpfsPublishingEndpoint(privateS3.endpoint)) {
      throw new Error(
        'MEDIA_PRIVATE_S3_ENDPOINT points at a provider that publishes every object to the public IPFS DHT; '
        + 'use a non-IPFS bucket or set MEDIA_PRIVATE_ALLOW_IPFS_PROVIDER=true'
      );
    }
  }
}

function sameEndpoint(a: string, b: string): boolean {
  try {
    return new URL(a).host.toLowerCase() === new URL(b).host.toLowerCase();
  } catch {
    return a === b;
  }
}

function isIpfsPublishingEndpoint(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname;
    return IPFS_PUBLISHING_S3_HOSTS.some((pattern) => pattern.test(host));
  } catch {
    return false;
  }
}

// Since @aws-sdk/client-s3 3.729 a stream body is sent aws-chunked with a
// trailing checksum. Cloudflare R2 rejects that (SignatureDoesNotMatch), so
// every upload from a file failed. Checksums are sent only where an operation
// requires one, as Cloudflare's R2 guidance for the SDK says, and a stream
// carries its length (see putObjectWithRetry).
const R2_SAFE_CHECKSUMS = {
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED'
} as const;

// Headers that decide how a request is signed and framed. Never the
// Authorization header or anything else that carries a credential.
const SIGNING_SHAPE_HEADERS = [
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'x-amz-content-sha256',
  'x-amz-decoded-content-length',
  'x-amz-trailer',
  'x-amz-sdk-checksum-algorithm',
  'content-md5'
];

/**
 * Logs, for a refused upload, the shape of the request as it went on the
 * wire: which headers were signed and how the body was framed. A provider's
 * SignatureDoesNotMatch says nothing about which part it disagreed with, so
 * this is what tells an R2 framing problem from a key or clock problem.
 */
function withSigningDiagnostics(client: S3Client, store: string): S3Client {
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (error) {
        if ((context as { commandName?: string }).commandName === 'PutObjectCommand') {
          const request = (args as { request?: { headers?: Record<string, string>; body?: unknown; protocol?: string } }).request;
          const headers = request?.headers ?? {};
          const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
          const authorization = String(lower['authorization'] ?? '');
          const signedHeaders = /SignedHeaders=([^,\s]+)/.exec(authorization)?.[1]?.split(';') ?? [];
          logger.warn({
            store,
            status: httpStatusOf(error),
            code: (error as { Code?: unknown; name?: unknown })?.Code ?? (error as { name?: unknown })?.name,
            protocol: request?.protocol,
            bodyType: request?.body === undefined || request?.body === null ? 'none' : (request.body as object).constructor?.name ?? typeof request.body,
            signedHeaders,
            shape: Object.fromEntries(SIGNING_SHAPE_HEADERS.filter((h) => lower[h] !== undefined).map((h) => [h, lower[h]]))
          }, 'object-store-put-refused');
        }
        throw error;
      }
    },
    // After signing (finalizeRequest, low priority) and outside the deserializer,
    // so the request is the signed one and a refusal arrives as an error.
    { step: 'finalizeRequest', priority: 'low', name: 'mediaSigningDiagnostics', override: true }
  );
  return client;
}

function getPrivateClient(): S3Client {
  const privateS3 = config.privateS3;
  const nextSignature = JSON.stringify(privateS3);
  if (!privateClient || privateClientSignature !== nextSignature) {
    privateClient?.destroy();
    privateClient = withSigningDiagnostics(new S3Client({
      endpoint: privateS3.endpoint,
      region: privateS3.region,
      forcePathStyle: privateS3.forcePathStyle,
      credentials: {
        accessKeyId: privateS3.accessKeyId,
        secretAccessKey: privateS3.secretAccessKey
      },
      ...R2_SAFE_CHECKSUMS
    }), 'private');
    privateClientSignature = nextSignature;
  }
  return privateClient;
}

function targetForKey(key: string): StoreTarget {
  if (isPrivateObjectKey(key)) {
    assertPrivateMediaConfig();
    switch (config.mediaPrivateStore) {
      case 'local':
        return { kind: 'local' };
      case 's3':
        return {
          kind: 's3',
          bucket: config.privateS3.bucket,
          client: getPrivateClient(),
          isPrivate: true,
          objectTagging: config.privateS3.objectTagging
        };
      default:
        throw new Error('Private media store is disabled (MEDIA_PRIVATE_STORE=none); private objects are never uploaded');
    }
  }

  if (useLocalObjectStore()) {
    return { kind: 'local' };
  }

  return { kind: 's3', bucket: config.s3.bucket, client: getClient(), isPrivate: false, objectTagging: config.s3ObjectTagging };
}

function shouldSkipExisting(objectClass: FilebaseObjectClass): boolean {
  return config.mediaSkipExistingObjects && objectClass !== 'transient';
}

async function existingObjectMatches(key: string, expectedSize: number | undefined): Promise<boolean> {
  try {
    const head = await headFilebaseObject(key);
    if (!head.exists) return false;
    return expectedSize === undefined || head.contentLength === undefined || head.contentLength === expectedSize;
  } catch {
    // A failed HEAD must never block the upload; fall through to PUT.
    return false;
  }
}

export type FilebaseObjectClass = MediaObjectClass;
export type FilebaseObjectMetadata = MediaObjectMetadata;

function getClient(): S3Client {
  const nextSignature = JSON.stringify({
    endpoint: config.s3.endpoint,
    region: config.s3.region,
    forcePathStyle: config.s3.forcePathStyle,
    accessKeyId: config.s3.accessKeyId,
    secretAccessKey: config.s3.secretAccessKey
  });

  if (!client || clientSignature !== nextSignature) {
    client?.destroy();
    client = withSigningDiagnostics(new S3Client({
      endpoint: config.s3.endpoint,
      region: config.s3.region,
      forcePathStyle: config.s3.forcePathStyle,
      credentials: {
        accessKeyId: config.s3.accessKeyId,
        secretAccessKey: config.s3.secretAccessKey
      },
      ...R2_SAFE_CHECKSUMS
    }), 'public');
    clientSignature = nextSignature;
  }

  return client;
}

export async function uploadToFilebase(params: {
  key: string;
  body: Buffer;
  contentType: string;
  resolveCid?: boolean;
  objectClass?: FilebaseObjectClass;
}): Promise<{ key: string; cid?: string; url: string }> {
  const objectClass = params.objectClass || 'canonical-original';
  const target = targetForKey(params.key);
  const exists = shouldSkipExisting(objectClass)
    && await existingObjectMatches(params.key, params.body.byteLength);

  if (target.kind === 'local') {
    if (!exists) {
      await putLocalObject(params.key, params.contentType, () => params.body, objectClass);
    }
    return {
      key: params.key,
      url: buildMediaObjectUrl(params.key)
    };
  }

  if (!exists) {
    await putObjectWithRetry(params.key, params.contentType, () => params.body, objectClass);
  }

  const cid = shouldResolveCid(params.resolveCid, target) ? await resolveObjectCid(params.key) : undefined;

  return {
    key: params.key,
    cid,
    url: buildMediaObjectUrl(params.key)
  };
}

export async function uploadTransientToFilebase(params: {
  body?: Buffer;
  filePath?: string;
  contentType: string;
  traceId?: string;
  /** Private sources are handed off through the private store, never the public bucket. */
  private?: boolean;
}): Promise<{ key: string }> {
  if (!params.body && !params.filePath) {
    throw new Error('Transient upload requires either an in-memory body or a file path');
  }

  const prefix = params.private ? 'private-transient' : config.transientObjectPrefix;
  const key = `${prefix}/${sanitizeTraceSegment(params.traceId) || randomUUID()}/${randomUUID()}`;
  if (targetForKey(key).kind === 'local') {
    await putLocalObject(key, params.contentType, () => {
      if (params.filePath) {
        return createReadStream(params.filePath);
      }

      return params.body as Buffer;
    }, 'transient');

    return { key };
  }

  if (!params.filePath) {
    await putObjectWithRetry(key, params.contentType, () => params.body as Buffer, 'transient');
    return { key };
  }
  await putFileWithRetry(key, params.contentType, params.filePath, 'transient');

  return { key };
}

export async function downloadFromFilebase(key: string): Promise<Buffer> {
  const target = targetForKey(key);
  if (target.kind === 'local') {
    return readLocalObject(key);
  }

  return retryAsync(async () => {
    const response = await target.client.send(new GetObjectCommand({
      Bucket: target.bucket,
      Key: key
    }));

    if (!response.Body) {
      throw new Error(`Filebase object body missing for key: ${key}`);
    }

    return readBodyAsBuffer(response.Body);
  }, {
    retries: 3,
    baseDelayMs: 400,
    maxDelayMs: 4000
  });
}

export async function uploadFileToFilebase(params: {
  key: string;
  filePath: string;
  contentType: string;
  resolveCid?: boolean;
  objectClass?: FilebaseObjectClass;
}): Promise<{ key: string; cid?: string; url: string }> {
  const objectClass = params.objectClass || 'canonical-original';
  const target = targetForKey(params.key);
  const fileSize = (await stat(params.filePath)).size;
  const exists = shouldSkipExisting(objectClass)
    && await existingObjectMatches(params.key, fileSize);

  if (target.kind === 'local') {
    if (!exists) {
      await putLocalObject(
        params.key,
        params.contentType,
        () => createReadStream(params.filePath),
        objectClass
      );
    }

    return {
      key: params.key,
      url: buildMediaObjectUrl(params.key)
    };
  }

  if (!exists) {
    await putFileWithRetry(params.key, params.contentType, params.filePath, objectClass, fileSize);
  }

  let cid: string | undefined;
  if (shouldResolveCid(params.resolveCid, target)) {
    cid = await resolveObjectCid(params.key);
  }

  return {
    key: params.key,
    cid,
    url: buildMediaObjectUrl(params.key)
  };
}

export async function downloadFromFilebaseToPath(key: string, destinationPath: string): Promise<void> {
  const target = targetForKey(key);
  if (target.kind === 'local') {
    await copyLocalObjectToPath(key, destinationPath);
    return;
  }

  await retryAsync(async () => {
    const response = await target.client.send(new GetObjectCommand({
      Bucket: target.bucket,
      Key: key
    }));

    if (!response.Body) {
      throw new Error(`Filebase object body missing for key: ${key}`);
    }

    await pipeline(bodyToReadable(response.Body), createWriteStream(destinationPath));
  }, {
    retries: 3,
    baseDelayMs: 400,
    maxDelayMs: 4000
  });
}

export async function deleteFromFilebase(key: string): Promise<void> {
  const target = targetForKey(key);
  if (target.kind === 'local') {
    await deleteLocalObject(key);
    return;
  }

  await retryAsync(async () => {
    await target.client.send(new DeleteObjectCommand({
      Bucket: target.bucket,
      Key: key
    }));
  }, {
    retries: 3,
    baseDelayMs: 400,
    maxDelayMs: 4000
  });
}

/**
 * Keys under a directory prefix (`<prefix>/...`) in the store that holds that
 * prefix, at most `limit`. Used to find every segment of a streaming set.
 */
export async function listFilebaseKeys(prefix: string, limit = 10_000): Promise<string[]> {
  const base = prefix.replace(/\/+$/, '');
  const target = targetForKey(`${base}/x`);
  if (target.kind === 'local') return listLocalObjectKeys(base, limit);
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await retryAsync(() => target.client.send(new ListObjectsV2Command({
      Bucket: target.bucket,
      Prefix: `${base}/`,
      ContinuationToken: token,
      MaxKeys: Math.min(1000, limit - keys.length)
    })), { retries: 3, baseDelayMs: 400, maxDelayMs: 4000 });
    for (const item of page.Contents ?? []) if (item.Key) keys.push(item.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token && keys.length < limit);
  return keys;
}

export interface ObjectStoreUsage {
  bytes: number;
  objects: number;
}

/** What the media stores hold, from a listing of each: one request per 1,000 objects. */
export async function measureObjectStores(): Promise<ObjectStoreUsage> {
  const usage = { bytes: 0, objects: 0 };
  const targets = [targetForKey('x')];
  if (config.mediaPrivateStore === 's3') targets.push(targetForKey('private/x'));
  else if (config.mediaPrivateStore === 'local' && targets[0].kind !== 'local') targets.push({ kind: 'local' });
  for (const target of targets) {
    if (target.kind === 'local') {
      const local = await measureLocalObjects();
      usage.bytes += local.bytes;
      usage.objects += local.objects;
      continue;
    }
    let token: string | undefined;
    do {
      const page = await retryAsync(() => target.client.send(new ListObjectsV2Command({
        Bucket: target.bucket,
        ContinuationToken: token
      })), { retries: 3, baseDelayMs: 400, maxDelayMs: 4000 });
      for (const item of page.Contents ?? []) {
        usage.bytes += item.Size ?? 0;
        usage.objects += 1;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }
  return usage;
}

export async function headFilebaseObject(key: string): Promise<FilebaseObjectMetadata> {
  const target = targetForKey(key);
  if (target.kind === 'local') {
    return headLocalObject(key);
  }

  try {
    const response = await retryAsync(async () => target.client.send(new HeadObjectCommand({
      Bucket: target.bucket,
      Key: key
    })), {
      retries: 3,
      baseDelayMs: 400,
      maxDelayMs: 4000
    });

    return {
      exists: true,
      contentLength: typeof response.ContentLength === 'number' ? response.ContentLength : undefined,
      contentType: response.ContentType,
      cacheControl: response.CacheControl,
      contentDisposition: response.ContentDisposition,
      metadata: response.Metadata
    };
  } catch (error) {
    if (isMissingObjectError(error)) {
      return { exists: false };
    }

    throw error;
  }
}

const MIN_PART_BYTES = 5 * 1024 * 1024;
const PART_UPLOAD_CONCURRENCY = 4;

/**
 * Uploads a file the way R2 accepts it. R2 refuses a PutObject whose body is a
 * file stream with SignatureDoesNotMatch, even with the file's hash signed,
 * while the same request from memory goes through. So a file up to one part
 * (MEDIA_UPLOAD_PART_BYTES, default 8 MiB) is read into memory and sent whole;
 * a larger one goes as a multipart upload of in-memory parts read from the
 * file, PART_UPLOAD_CONCURRENCY at a time. Memory stays at about four parts
 * however big the file is. Misskey and Cloudflare's own upload guide do the same.
 */
async function putFileWithRetry(
  key: string,
  contentType: string,
  filePath: string,
  objectClass: FilebaseObjectClass,
  knownSize?: number
): Promise<void> {
  const size = knownSize ?? (await stat(filePath)).size;
  const partBytes = Math.max(MIN_PART_BYTES, config.mediaUploadPartBytes);
  if (size <= partBytes) {
    const bytes = await readFile(filePath);
    await putObjectWithRetry(key, contentType, () => bytes, objectClass);
    return;
  }
  await multipartUploadFile(key, contentType, filePath, size, partBytes, objectClass);
}

async function multipartUploadFile(
  key: string,
  contentType: string,
  filePath: string,
  size: number,
  partBytes: number,
  objectClass: FilebaseObjectClass
): Promise<void> {
  const policy = buildPutObjectPolicy(key, contentType, objectClass);
  const target = targetForKey(key);
  if (target.kind !== 's3') {
    throw new Error('multipartUploadFile called for a local object');
  }
  const retry = { retries: 3, baseDelayMs: 400, maxDelayMs: 4000 };
  let uploadId: string | undefined;
  try {
    const created = await retryAsync(() => target.client.send(new CreateMultipartUploadCommand({
      Bucket: target.bucket,
      Key: key,
      ContentType: contentType,
      CacheControl: policy.cacheControl,
      ContentDisposition: policy.contentDisposition,
      Metadata: policy.metadata,
      Tagging: target.objectTagging && policy.tagging ? policy.tagging : undefined
    })), retry);
    uploadId = created.UploadId;
    if (!uploadId) throw new Error('CreateMultipartUpload returned no UploadId');

    const count = Math.ceil(size / partBytes);
    const parts: Array<{ ETag?: string; PartNumber: number }> = new Array(count);
    const handle = await open(filePath, 'r');
    try {
      let next = 0;
      const uploadParts = async () => {
        while (next < count) {
          const index = next++;
          const start = index * partBytes;
          const length = Math.min(partBytes, size - start);
          const bytes = Buffer.alloc(length);
          const { bytesRead } = await handle.read(bytes, 0, length, start);
          if (bytesRead !== length) throw new Error(`Short read of part ${index + 1} of ${key}`);
          const result = await retryAsync(() => target.client.send(new UploadPartCommand({
            Bucket: target.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: index + 1,
            Body: bytes,
            ContentLength: length
          })), retry);
          parts[index] = { ETag: result.ETag, PartNumber: index + 1 };
        }
      };
      await Promise.all(Array.from({ length: Math.min(PART_UPLOAD_CONCURRENCY, count) }, uploadParts));
    } finally {
      await handle.close();
    }

    await retryAsync(() => target.client.send(new CompleteMultipartUploadCommand({
      Bucket: target.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts }
    })), retry);
  } catch (error) {
    if (uploadId) {
      // Unfinished parts otherwise sit in the bucket (R2 drops them after 7 days).
      await target.client.send(new AbortMultipartUploadCommand({ Bucket: target.bucket, Key: key, UploadId: uploadId })).catch(() => undefined);
    }
    throw describeS3Error(error, 'MultipartUpload', key);
  }
}

async function putObjectWithRetry(
  key: string,
  contentType: string,
  bodyFactory: () => Buffer | Readable,
  objectClass: FilebaseObjectClass
): Promise<void> {
  const policy = buildPutObjectPolicy(key, contentType, objectClass);
  const target = targetForKey(key);
  if (target.kind !== 's3') {
    throw new Error('putObjectWithRetry called for a local object');
  }
  // Content-addressed keys never change content, so a conditional create is
  // safe: if another worker already wrote the key, 412 means "done".
  let conditional = config.s3ConditionalWrites && objectClass !== 'transient';
  await retryAsync(async () => {
    try {
      const command = new PutObjectCommand({
        Bucket: target.bucket,
        Key: key,
        Body: bodyFactory(),
        ContentType: contentType,
        CacheControl: policy.cacheControl,
        ContentDisposition: policy.contentDisposition,
        Metadata: policy.metadata,
        // R2 refuses x-amz-tagging with 501, which would fail every upload.
        Tagging: target.objectTagging && policy.tagging ? policy.tagging : undefined,
        IfNoneMatch: conditional ? '*' : undefined
      });
      await target.client.send(command);
    } catch (error) {
      const status = httpStatusOf(error);
      if (conditional && (status === 412 || status === 409)) {
        return;
      }
      if (conditional && status === 501) {
        // Provider does not implement conditional writes: fall back once.
        conditional = false;
      }
      throw describeS3Error(error, 'PutObject', key);
    }
  }, {
    retries: 3,
    baseDelayMs: 400,
    maxDelayMs: 4000
  });
}

function useLocalObjectStore(): boolean {
  return config.mediaObjectStoreBackend === 'file';
}

function shouldResolveCid(requested: boolean | undefined, target: StoreTarget): boolean {
  return Boolean(requested) && config.mediaIpfsLinksEnabled && target.kind === 's3' && !target.isPrivate;
}

function sanitizeTraceSegment(traceId: string | undefined): string {
  return (traceId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

/**
 * Opens a stored object for delivery (used by the signed private route).
 * Returns null when the object does not exist.
 */
export async function openStoredObject(key: string, range?: { start: number; end: number }): Promise<{
  body: Readable;
  contentLength: number;
  totalLength?: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
} | null> {
  const target = targetForKey(key);
  if (target.kind === 'local') {
    throw new Error('openStoredObject is only used for S3-backed objects; local objects are streamed from disk');
  }

  try {
    const response = await target.client.send(new GetObjectCommand({
      Bucket: target.bucket,
      Key: key,
      Range: range ? `bytes=${range.start}-${range.end}` : undefined
    }));
    if (!response.Body) return null;
    const totalFromRange = typeof response.ContentRange === 'string'
      ? Number.parseInt(response.ContentRange.split('/')[1] || '', 10)
      : undefined;
    return {
      body: bodyToReadable(response.Body),
      contentLength: typeof response.ContentLength === 'number' ? response.ContentLength : 0,
      totalLength: Number.isFinite(totalFromRange) ? totalFromRange : undefined,
      contentType: response.ContentType,
      etag: response.ETag,
      lastModified: response.LastModified
    };
  } catch (error) {
    if (isMissingObjectError(error)) return null;
    throw error;
  }
}

async function resolveObjectCid(key: string): Promise<string | undefined> {
  if (isPrivateObjectKey(key)) {
    return undefined;
  }
  try {
    const head = await getClient().send(new HeadObjectCommand({
      Bucket: config.s3.bucket,
      Key: key
    }));
    const rawCid = head.Metadata?.cid;
    if (rawCid && rawCid.trim().length > 0) {
      return rawCid.trim();
    }
  } catch {
    // CID retrieval is best-effort; the rest of the pipeline continues without it
  }

  return undefined;
}

async function readBodyAsBuffer(body: unknown): Promise<Buffer> {
  if (body && typeof body === 'object' && 'transformToByteArray' in body && typeof (body as { transformToByteArray?: unknown }).transformToByteArray === 'function') {
    const bytes = await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray();
    return Buffer.from(bytes);
  }

  if (body instanceof Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of body) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  throw new Error('Unsupported S3 body type');
}

function bodyToReadable(body: unknown): Readable {
  if (body instanceof Readable) {
    return body;
  }

  if (body && typeof body === 'object' && 'transformToWebStream' in body && typeof (body as { transformToWebStream?: unknown }).transformToWebStream === 'function') {
    return Readable.fromWeb((body as { transformToWebStream(): unknown }).transformToWebStream() as never);
  }

  throw new Error('Unsupported S3 body type');
}

/**
 * The SDK reports a refused streaming upload only as "An error was encountered
 * in a non-retryable streaming request", hiding what the store said. Add the
 * operation, key, status and error code so the worker log shows the cause.
 */
function describeS3Error(error: unknown, operation: string, key: string): unknown {
  if (!(error instanceof Error)) return error;
  const status = httpStatusOf(error);
  const code = (error as { Code?: unknown; name?: unknown }).Code ?? error.name;
  const detail = `${operation} ${key}: ${String(code || 'Error')}${status ? ` ${status}` : ''}`;
  if (!error.message.includes(detail)) {
    error.message = `${error.message} (${detail})`;
  }
  return error;
}

function httpStatusOf(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Delivery settings that break a provider's terms or leak private media.
 * Logged at startup; see README "Hash-keyed bucket behind the CDN".
 */
export function mediaDeliveryConfigWarnings(): string[] {
  const warnings: string[] = [];
  const hostOf = (value: string): string | null => {
    try {
      return new URL(value.includes('://') ? value : `https://${value}`).hostname.toLowerCase();
    } catch {
      return null;
    }
  };
  const gatewayHost = hostOf(config.ipfsGatewayBase);
  const cdnHosts = [config.cloudflareMediaDomain, config.s3.publicBaseUrl, config.mediaPrivateBaseUrl]
    .filter(Boolean)
    .map((value) => hostOf(value))
    .filter((value): value is string => Boolean(value));
  if (gatewayHost && cdnHosts.includes(gatewayHost)) {
    warnings.push(
      'IPFS_GATEWAY_BASE uses the same host as the media CDN. Filebase forbids serving its IPFS gateway through a '
      + 'third-party CDN; point the CDN at the S3 bucket and keep gateway links on the provider\'s own host.'
    );
  }
  if (config.remoteMediaProxySecret && !config.remoteMediaProxyBaseUrl) {
    warnings.push(
      'MEDIA_PROXY_SECRET is set but MEDIA_PROXY_PUBLIC_BASE_URL is not, so the remote-media proxy is off: every link '
      + 'request gets 409 and remote media is passed through unproxied. Set MEDIA_PROXY_PUBLIC_BASE_URL to the public '
      + 'origin readers reach /media/proxy/ on.'
    );
  }
  if (config.mediaIpfsLinksEnabled && !/(^|\.)filebase\.com$/i.test(hostOf(config.s3.endpoint) || '')) {
    warnings.push('MEDIA_IPFS_LINKS_ENABLED is on but the S3 endpoint is not Filebase; no CID will be found and each upload pays an extra HEAD.');
  }
  return warnings;
}

function isMissingObjectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const candidate = error as {
    name?: unknown;
    Code?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };

  if (candidate.$metadata?.httpStatusCode === 404) {
    return true;
  }

  const code = typeof candidate.Code === 'string'
    ? candidate.Code
    : typeof candidate.code === 'string'
      ? candidate.code
      : '';

  return code === 'NotFound' || code === 'NoSuchKey';
}
