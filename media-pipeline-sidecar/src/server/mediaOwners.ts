import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CanonicalAsset } from '../contracts/CanonicalAsset';
import { logger } from '../logger';
import { isRemoteOwner } from '../remote/remoteMediaProxy';
import { loadAssets } from '../storage/assetStore';
import { isInternalBearerAuthorized } from './internalBlobs';

/**
 * POST /internal/media/owners   { "sha256": [...], "origin": "https://pod" }  (up to 1,000 files)
 *   -> { "owners": { "<sha256>": { "sources": ["https://pod/alice/files/1"], "remote": false } } }
 *
 * Whose files these are, for the Pod dashboard's split of what the CDN served:
 * the addresses on that Pod server the bytes came in from, and whether they are a copy of media from another server. A file's name on the
 * CDN starts with its SHA-256, which is also the id of its record. Files
 * without a record are left out: deleted ones, and uploads through ATProto,
 * which the federation server knows (its /internal/admin/blob-holders).
 */
const PATH = '/internal/media/owners';
const MAX_FILES = 1_000;
const MAX_BODY_BYTES = 128 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

export interface MediaOwners {
  sources: string[];
  remote: boolean;
}

export async function mediaOwners(
  ids: readonly string[],
  origin: string,
  load: (ids: string[]) => Promise<CanonicalAsset[]> = loadAssets
): Promise<Record<string, MediaOwners>> {
  const owners: Record<string, MediaOwners> = {};
  for (const asset of await load([...new Set(ids)])) {
    const all = asset.ownerIds?.length ? asset.ownerIds : [asset.ownerId];
    owners[asset.assetId] = {
      sources: (asset.sourceUrls ?? []).filter((url) => url.startsWith(`${origin}/`)),
      remote: all.some(isRemoteOwner)
    };
  }
  return owners;
}

async function readQuestion(request: IncomingMessage): Promise<{ ids: string[]; origin: string } | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const { sha256: ids, origin } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { sha256?: unknown; origin?: unknown };
    const valid = Array.isArray(ids) && ids.length <= MAX_FILES && ids.every((id) => typeof id === 'string' && SHA256.test(id));
    return valid && typeof origin === 'string' && new URL(origin).origin === origin ? { ids: ids as string[], origin } : null;
  } catch {
    return null;
  }
}

export async function handleMediaOwners(
  request: IncomingMessage,
  response: ServerResponse<IncomingMessage>
): Promise<boolean> {
  if ((request.url || '').split('?')[0] !== PATH) return false;
  const answer = (status: number, body: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(body));
    return true;
  };
  const authorization = typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
  if (!isInternalBearerAuthorized(authorization)) return answer(401, { error: 'unauthorized' });
  if (request.method !== 'POST') return answer(405, { error: 'method-not-allowed' });
  const question = await readQuestion(request);
  if (!question) return answer(400, { error: 'invalid-request' });
  try {
    return answer(200, { owners: await mediaOwners(question.ids, question.origin) });
  } catch (error) {
    logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'media-owners-not-read');
    return answer(502, { error: 'media-owners-unavailable' });
  }
}
