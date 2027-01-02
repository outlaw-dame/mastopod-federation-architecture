import path from 'node:path';
import { safetyAdapters } from '../adapters';
import { parseSafetySignals, runSafetyAdapters, serializeSafetySignals } from '../adapters/safetySignals';
import { config } from '../config/config';
import { reviewPublicImage } from '../processing/localVisualReview';
import { MediaStreams } from '../contracts/MediaStreams';
import { logger } from '../logger';
import { processImage, processImageFile, sha256, type ImageProcessingOptions } from '../processing/image';
import type { MediaAlternate } from '../contracts/CanonicalAsset';
import { generateBlurPreview } from '../processing/blurPreview';
import { enqueue } from '../queue/producer';
import { runSecureWorker } from '../queue/secureWorker';
import { buildGatewayUrl } from '../storage/cdnUrlBuilder';
import { buildMediaObjectUrl, mediaObjectLayout, normalizeVisibility, shouldUploadDerivatives } from '../storage/mediaObjectLayout';
import { tryResolveTrustedActivityPodsSource } from '../ingest/trustedPodSource';
import { NonRetryableMediaPipelineError } from '../utils/errorHandling';
import { deleteFromFilebase, downloadFromFilebaseToPath, uploadToFilebase } from '../storage/filebaseClient';
import { pinAssetForWriteBestEffort, type AssetGcStore } from '../storage/assetGc';
import { redis } from '../queue/redisClient';
import { isRemoteOwner } from '../remote/remoteMediaProxy';
import { refuseTakenDownContent } from '../remote/contentTakedown';
import { cleanupWorkerScratchDir, createWorkerScratchDir } from '../utils/tempFiles';

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 */
runSecureWorker({
  stream: MediaStreams.PROCESS_IMAGE,
  group: 'media',
  consumer: 'process-image-worker-1',
  concurrency: config.imageWorkerConcurrency,
  handler: async (message) => {
    const transientKey = message.sourceObjectKey || '';
    let scratchDir: string | undefined;
    const startedAt = Date.now();

    try {
      const visibility = normalizeVisibility(message.visibility);
      // Extra formats are for our own users' media; remote media is cached
      // for a while in one format only.
      const options = { avif: !isRemoteOwner(message.ownerId) };
      const processed = transientKey
        ? await processTransientImage(transientKey, options, (dir) => {
            scratchDir = dir;
          })
        : message.refetchFromPod === 'true'
          ? await processPodSourceImage(message, options, (dir) => {
              scratchDir = dir;
            })
          : await processInlineImage(message.bytesBase64 || '', options);
      const convertedAt = Date.now();
      const blurPreview = await generateBlurPreview(processed.buffer);
      const fileHash = sha256(processed.buffer);
      // A takedown can name the processed bytes (assets are keyed by them):
      // never publish them again from a new source or upload.
      await refuseTakenDownContent(fileHash);
      // Same bytes may be under removal as unviewed remote media: wait it out.
      if (!isRemoteOwner(message.ownerId)) await pinAssetForWriteBestEffort(redis as unknown as AssetGcStore, fileHash);
      const existingSignals = message.visibility === 'public' ? parseSafetySignals(message.signals) : [];
      // The review only reports what it finds, it holds nothing back, and it
      // takes one picture at a time: the copies are stored meanwhile, so that
      // pictures in line for it don't wait for both. It never throws.
      const reviewing = reviewPublicImage(processed.buffer, message.visibility === 'public' ? 'public' : 'private');

      if (!shouldUploadDerivatives(visibility)) {
        const localSignals = await reviewing;
        // No private store: private media never leaves the pod. The pipeline
        // still extracts metadata and safety signals; the pod keeps serving
        // the original behind its own access check.
        const contentSignals = await runSafetyAdapters(safetyAdapters, {
          visibility: message.visibility === 'public' ? 'public' : 'private',
          buffer: processed.buffer,
          mimeType: 'image/webp'
        });
        await enqueue(MediaStreams.FINALIZE, buildFinalizeMessage(message, {
          visibility,
          sha256: fileHash,
          canonicalUrl: requirePodSourceUrl(message),
          size: processed.buffer.byteLength,
          width: processed.width,
          height: processed.height,
          blurhash: processed.blurhash,
          signals: [...localSignals, ...existingSignals, ...contentSignals]
        }));
        return;
      }

      const layout = mediaObjectLayout(fileHash, visibility);
      const [localSignals, original, preview, thumbnail, avif] = await Promise.all([
        reviewing,
        uploadToFilebase({
          key: layout.original('webp'),
          body: processed.buffer,
          contentType: 'image/webp',
          resolveCid: visibility === 'public',
          objectClass: 'canonical-original'
        }),
        uploadToFilebase({
          key: layout.preview(),
          body: blurPreview,
          contentType: 'image/webp',
          objectClass: 'image-preview'
        }),
        processed.thumbnail
          ? uploadToFilebase({
              key: layout.thumbnail(),
              body: processed.thumbnail,
              contentType: 'image/webp',
              objectClass: 'image-thumbnail'
            })
          : Promise.resolve(null),
        processed.avif
          ? uploadToFilebase({
              key: layout.alternate('avif', 'avif'),
              body: processed.avif,
              contentType: 'image/avif',
              objectClass: 'canonical-original'
            })
          : Promise.resolve(null)
      ]);

      // Of no one picture or person: only where the time goes.
      logger.info({ convertMs: convertedAt - startedAt, storeAndReviewMs: Date.now() - convertedAt, bytes: processed.buffer.byteLength }, 'image-steps');

      const canonicalUrl = buildMediaObjectUrl(original.key);
      const contentSignals = await runSafetyAdapters(safetyAdapters, {
        visibility: message.visibility === 'public' ? 'public' : 'private',
        // Only public URLs and bytes are shown to third-party safety services.
        url: visibility === 'public' ? canonicalUrl : undefined,
        buffer: processed.buffer,
        mimeType: 'image/webp'
      });

      await enqueue(MediaStreams.FINALIZE, buildFinalizeMessage(message, {
        visibility,
        sha256: fileHash,
        cid: original.cid,
        canonicalUrl,
        gatewayUrl: visibility === 'public' ? buildGatewayUrl(original.cid) : undefined,
        previewUrl: buildMediaObjectUrl(preview.key),
        thumbnailUrl: thumbnail ? buildMediaObjectUrl(thumbnail.key) : undefined,
        alternates: avif
          ? [{ url: buildMediaObjectUrl(avif.key), mimeType: 'image/avif', width: processed.width, height: processed.height }]
          : undefined,
        size: processed.buffer.byteLength,
        width: processed.width,
        height: processed.height,
        blurhash: processed.blurhash,
        signals: [...localSignals, ...existingSignals, ...contentSignals]
      }));
    } finally {
      if (transientKey) {
        await deleteTransientObject(transientKey, message.traceId);
      }
      await cleanupWorkerScratchDir(scratchDir);
    }
  }
});

function buildFinalizeMessage(
  message: Record<string, string>,
  result: {
    visibility: 'public' | 'private';
    sha256: string;
    canonicalUrl: string;
    cid?: string;
    gatewayUrl?: string;
    previewUrl?: string;
    thumbnailUrl?: string;
    alternates?: MediaAlternate[];
    size: number;
    width?: number;
    height?: number;
    blurhash?: string;
    signals: ReturnType<typeof parseSafetySignals>;
  }
): Record<string, string> {
  return {
    traceId: message.traceId,
    ownerId: message.ownerId,
    sourceUrl: message.sourceUrl || '',
    alt: message.alt || '',
    contentWarning: message.contentWarning || '',
    isSensitive: message.isSensitive || 'false',
    visibility: result.visibility,
    sha256: result.sha256,
    cid: result.cid || '',
    canonicalUrl: result.canonicalUrl,
    gatewayUrl: result.gatewayUrl || '',
    previewUrl: result.previewUrl || '',
    thumbnailUrl: result.thumbnailUrl || '',
    alternates: result.alternates ? JSON.stringify(result.alternates) : '',
    mimeType: 'image/webp',
    size: String(result.size),
    width: String(result.width || ''),
    height: String(result.height || ''),
    blurhash: result.blurhash || '',
    signals: serializeSafetySignals(result.signals, config.maxSignalPayloadBytes)
  };
}

function requirePodSourceUrl(message: Record<string, string>): string {
  if (!message.sourceUrl) {
    throw new NonRetryableMediaPipelineError({
      code: 'PRIVATE_SOURCE_URL_MISSING',
      message: 'Private media without a private store needs the pod source URL as its canonical URL'
    });
  }
  return message.sourceUrl;
}

async function processPodSourceImage(
  message: Record<string, string>,
  options: ImageProcessingOptions,
  onScratchDir: (dirPath: string) => void
): Promise<Awaited<ReturnType<typeof processImageFile>>> {
  const scratchDir = await createWorkerScratchDir('process-image');
  onScratchDir(scratchDir);
  const resolved = await tryResolveTrustedActivityPodsSource(message, scratchDir);
  if (!resolved) {
    throw new NonRetryableMediaPipelineError({
      code: 'PRIVATE_SOURCE_UNAVAILABLE',
      message: 'The pod did not return the private source for processing'
    });
  }
  return processImageFile(path.join(scratchDir, 'source.bin'), options);
}

async function processTransientImage(
  transientKey: string,
  options: ImageProcessingOptions,
  onScratchDir: (dirPath: string) => void
): Promise<Awaited<ReturnType<typeof processImageFile>>> {
  const scratchDir = await createWorkerScratchDir('process-image');
  onScratchDir(scratchDir);
  const inputPath = path.join(scratchDir, 'source-image.bin');
  await downloadFromFilebaseToPath(transientKey, inputPath);
  return processImageFile(inputPath, options);
}

async function processInlineImage(base64Payload: string, options: ImageProcessingOptions): Promise<Awaited<ReturnType<typeof processImage>>> {
  const input = Buffer.from(base64Payload, 'base64');
  if (!input.byteLength) {
    throw new Error('Missing image payload for processing');
  }

  return processImage(input, options);
}

async function deleteTransientObject(key: string, traceId: string | undefined): Promise<void> {
  try {
    await deleteFromFilebase(key);
  } catch (error) {
    logger.warn({
      traceId: traceId || null,
      key,
      error: error instanceof Error ? error.message : String(error)
    }, 'process-image-worker-transient-cleanup-failed');
  }
}
