/**
 * An upload on disk, hashed as it arrived: one chunk of it is in memory at a
 * time, so uploads of any size, and several at once, cost next to none.
 *
 * It goes to a file rather than straight on to the media pipeline because the
 * SHA-256 names the blob: the takedown check and the pipeline's address both
 * need it before any byte is stored. A file can also be sent again when the
 * pipeline fails once.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

export interface SpooledBlob {
  path: string;
  size: number;
  sha256: string;
}

/** A blob to store: bytes in memory, or an upload on disk. */
export type BlobSource = Uint8Array | SpooledBlob;

export function isSpooledBlob(source: BlobSource): source is SpooledBlob {
  return !(source instanceof Uint8Array);
}

export async function blobSourceBytes(source: BlobSource): Promise<Uint8Array> {
  return isSpooledBlob(source) ? new Uint8Array(await readFile(source.path)) : source;
}

/**
 * Sends the file as a request's body. Not with fetch: Node's reads a stream
 * faster than it sends it, and ends up holding the whole file in memory.
 */
export async function sendSpooledBlob(
  url: string,
  init: { method: string; headers: Record<string, string>; signal: AbortSignal },
  blob: SpooledBlob
): Promise<Response> {
  const { request } = url.startsWith('https:') ? https : http;
  const outgoing = request(url, { ...init, headers: { ...init.headers, 'content-length': blob.size } });
  const answered = new Promise<Response>((resolve, reject) => {
    outgoing.on('error', reject);
    outgoing.on('response', (incoming) => {
      buffer(incoming).then((body) => {
        const status = incoming.statusCode ?? 502;
        const type = incoming.headers['content-type'];
        resolve(new Response(body.length > 0 ? new Uint8Array(body) : null, { status, headers: type ? { 'content-type': type } : {} }));
      }, reject);
    });
  });
  // An answer can come before the end of the body, a refusal above all: it counts, not the sending it cut off.
  const sent = pipeline(createReadStream(blob.path), outgoing).then(() => answered);
  try {
    return await Promise.any([answered, sent]);
  } catch (error) {
    throw error instanceof AggregateError ? error.errors[0] : error;
  } finally {
    outgoing.destroy();
    await sent.catch(() => undefined);
  }
}

export class BlobBodyTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Blob is larger than ${maxBytes} bytes`);
    this.name = 'BlobBodyTooLargeError';
  }
}

/**
 * Writes `body` to a file of its own, runs `work` with it, and removes it
 * whatever happens. Throws BlobBodyTooLargeError past `maxBytes`, leaving the
 * rest of the body unread so the caller can still be answered.
 */
export async function withSpooledBlob<T>(
  body: Readable,
  maxBytes: number,
  work: (blob: SpooledBlob) => Promise<T>
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'at-blob-upload-'));
  try {
    const filePath = path.join(dir, 'blob');
    const hash = createHash('sha256');
    let size = 0;
    const file = await open(filePath, 'wx', 0o600);
    try {
      for await (const chunk of body.iterator({ destroyOnReturn: false })) {
        const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        size += bytes.byteLength;
        if (size > maxBytes) throw new BlobBodyTooLargeError(maxBytes);
        hash.update(bytes);
        // Waiting for the disk is what slows the sender down to its speed.
        await file.writeFile(bytes);
      }
    } finally {
      await file.close();
    }
    return await work({ path: filePath, size, sha256: hash.digest('hex') });
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
