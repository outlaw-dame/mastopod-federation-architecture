import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';

export interface SpooledBody {
  path: string;
  size: number;
  sha256: string;
}

/**
 * Writes a request body to a file as it arrives, hashing it on the way, so an
 * upload of any size costs one chunk of memory. Returns null once the body is
 * larger than `maxBytes`; the request is left open so the caller can answer.
 * A body cut short (the caller hung up) throws.
 */
export async function spoolRequestBody(
  request: IncomingMessage,
  path: string,
  maxBytes: number
): Promise<SpooledBody | null> {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const hash = createHash('sha256');
  let size = 0;
  const file = await open(path, 'wx', 0o600);
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const bytes: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.byteLength;
      if (size > maxBytes) return null;
      hash.update(bytes);
      // Waiting for the disk is what slows the sender down to its speed.
      await file.writeFile(bytes);
    }
  } finally {
    await file.close();
  }
  return { path, size, sha256: hash.digest('hex') };
}
