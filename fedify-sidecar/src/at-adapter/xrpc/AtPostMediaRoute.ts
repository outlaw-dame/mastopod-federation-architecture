/**
 * The media of a post that an account's ActivityPods app writes on Bluesky: POST /api/internal/atproto/media.
 *
 * An app such as Memory writes a reply to a Bluesky post as a record in the account's own repo (the Pod's
 * /api/atproto/records). Its pictures and video are files on the account's Pod, so the Pod, which checks that the file
 * is the account's own, asks here for the blob to put in the record. The media pipeline reads the file from the Pod
 * and makes the same rendition a fediverse post's media gets on Bluesky: no location or other metadata, within the
 * lexicon's limits, and a GIF as a video. The blob is temporary until a record holds it.
 *
 * With `avatar: true` the file becomes a record's avatar, such as a feed's: a PNG or JPEG, which is all its lexicon
 * takes, where a post's picture can be WebP.
 *
 * A video's captions come as their text (`vtt` in place of `url`), and the answer is their blob.
 */
import type { FastifyInstance } from 'fastify';
import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { bearerAuthorized } from '../../discovery/routes.js';
import { BlobRejectedError } from '../blob/AtBlobStore.js';
import type { AtBlobUploadService } from '../blob/AtBlobUploadService.js';
import { isExternalAtprotoBinding } from '../identity/ExternalAccountMode.js';

export interface AtPostMediaRouteDeps {
  token: string;
  uploads: Pick<AtBlobUploadService, 'ensurePodFile' | 'ensureCaptions'>;
  getIdentity: (canonicalAccountId: string) => Promise<IdentityBinding | null>;
  logger?: { error: (meta: object, message: string) => void };
}

const isWebAddress = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    return ['https:', 'http:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

/** The JSON object of a request; this server hands some JSON bodies on as text. */
function bodyOf(body: unknown): Record<string, unknown> {
  try {
    const value: unknown = typeof body === 'string' ? JSON.parse(body) : body;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function registerAtPostMediaRoute(app: FastifyInstance, deps: AtPostMediaRouteDeps): void {
  app.post('/api/internal/atproto/media', async (request, reply) => {
    void reply.header('cache-control', 'no-store');
    if (!bearerAuthorized(request, deps.token)) return reply.status(401).send({ error: 'Unauthorized' });
    const { canonicalAccountId, url, vtt, avatar } = bodyOf(request.body);
    if (!isWebAddress(canonicalAccountId) || (typeof vtt === 'string' ? url !== undefined : !isWebAddress(url))) {
      return reply.status(400).send({ error: 'InvalidRequest', message: 'canonicalAccountId and either url or vtt are required' });
    }
    const binding = await deps.getIdentity(canonicalAccountId);
    if (!binding?.atprotoDid || isExternalAtprotoBinding(binding)) {
      return reply.status(404).send({ error: 'NotFound', message: 'This account has no ATProto identity here' });
    }
    try {
      if (typeof vtt === 'string') {
        const blob = await deps.uploads.ensureCaptions?.(binding.atprotoDid, new TextEncoder().encode(vtt));
        return blob
          ? reply.status(200).send({ blob })
          : reply.status(422).send({ error: 'InvalidCaptions', message: 'The captions are not WebVTT, or are longer than Bluesky takes' });
      }
      const media = await deps.uploads.ensurePodFile?.(binding.atprotoDid, url as string, avatar === true);
      return media
        ? reply.status(200).send(media)
        : reply.status(404).send({ error: 'NotFound', message: 'The file could not be read' });
    } catch (error) {
      if (error instanceof BlobRejectedError) {
        return reply.status(422).send({ error: error.code, message: error.message });
      }
      deps.logger?.error({ error: error instanceof Error ? error.message : String(error) }, 'Media for a Bluesky post could not be prepared');
      return reply.status(502).send({ error: 'UpstreamFailure', message: 'The file could not be prepared' });
    }
  });
}
