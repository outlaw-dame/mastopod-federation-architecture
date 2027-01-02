import path from 'node:path';
import { MediaStreams } from '../contracts/MediaStreams';
import { logger } from '../logger';
import { reviewPublicVideo } from '../processing/localVisualReview';
import { parseSafetySignals, serializeSafetySignals } from '../adapters/safetySignals';
import { config } from '../config/config';
import { assertVideoFileWithinLimits, processVideoFile, stripVideoContainerMetadata, videoExtensionForMime } from '../processing/video';
import { convertGifToMp4, isSilentLoop } from '../processing/gifVideo';
import { enqueue } from '../queue/producer';
import { runSecureWorker } from '../queue/secureWorker';
import { rename } from 'node:fs/promises';
import { buildGatewayUrl } from '../storage/cdnUrlBuilder';
import { buildMediaObjectUrl, mediaObjectLayout, normalizeVisibility, shouldUploadDerivatives } from '../storage/mediaObjectLayout';
import { tryResolveTrustedActivityPodsSource } from '../ingest/trustedPodSource';
import { NonRetryableMediaPipelineError } from '../utils/errorHandling';
import { deleteFromFilebase, downloadFromFilebaseToPath, uploadFileToFilebase } from '../storage/filebaseClient';
import { pinAssetForWriteBestEffort, type AssetGcStore } from '../storage/assetGc';
import { redis } from '../queue/redisClient';
import { isRemoteOwner, leaveOutUnwanted } from '../remote/remoteMediaProxy';
import { refuseTakenDownContent } from '../remote/contentTakedown';
import { cleanupWorkerScratchDir, createWorkerScratchDir } from '../utils/tempFiles';
import { encodeOpusAlternate, probeMediaStreams, processAudioFile } from '../processing/audio';
import type { MediaVisibility } from '../config/config';

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 */
runSecureWorker({
  stream: MediaStreams.PROCESS_VIDEO,
  group: 'media',
  consumer: 'process-video-worker-1',
  handler: async (message) => {
    const transientKey = message.sourceObjectKey || '';
    let scratchDir: string | undefined;
    let deleteTransientOnExit = false;

    try {
      // Checked when its turn comes, as it may have waited behind others.
      if (await leaveOutUnwanted(message)) {
        deleteTransientOnExit = true;
        logger.info({ traceId: message.traceId || null }, 'process-video-worker-left-out-unwanted');
        return;
      }

      const visibility = normalizeVisibility(message.visibility);
      scratchDir = await createWorkerScratchDir('process-video');
      const inputPath = path.join(scratchDir, 'source-video.bin');

      if (transientKey) {
        await downloadFromFilebaseToPath(transientKey, inputPath);
      } else if (message.refetchFromPod === 'true') {
        const resolved = await tryResolveTrustedActivityPodsSource(message, scratchDir);
        if (!resolved) {
          throw new NonRetryableMediaPipelineError({
            code: 'PRIVATE_SOURCE_UNAVAILABLE',
            message: 'The pod did not return the private source for processing'
          });
        }
        await rename(path.join(scratchDir, 'source.bin'), inputPath);
      } else {
        throw new Error('Missing transient video object reference');
      }

      // An animated GIF routed here (presentation "gif") becomes a silent
      // H.264 MP4 first; that MP4, written with no metadata, is the original.
      const fromGif = message.mimeType === 'image/gif';
      if (fromGif) {
        const convertedPath = path.join(scratchDir, 'source-gif.mp4');
        await convertGifToMp4(inputPath, convertedPath).catch((error: unknown) => {
          throw new NonRetryableMediaPipelineError({
            code: 'GIF_VIDEO_CONVERSION_FAILED',
            message: `The GIF could not be converted to video: ${error instanceof Error ? error.message : String(error)}`
          });
        });
        await rename(convertedPath, inputPath);
      }

      if (!fromGif && await isAudioOnly(inputPath, message.mimeType)) {
        await finalizeAudio(message, inputPath, scratchDir, visibility);
        deleteTransientOnExit = true;
        return;
      }

      await assertVideoFileWithinLimits(inputPath);

      // The stored original is public on the CDN for public posts, so it must
      // not carry the location and device tags the camera wrote. MP4 and
      // QuickTime sources are remuxed into a clean MP4; the asset is keyed by
      // the cleaned bytes.
      let sourcePath = inputPath;
      let sourceMimeType = fromGif ? 'video/mp4' : message.mimeType;
      const container = sourceMimeType === 'video/webm' ? 'webm' : 'mp4';
      const strippedPath = path.join(scratchDir, `source-video-clean.${container}`);
      if (fromGif) {
        // Already written without metadata.
      } else if (await stripVideoContainerMetadata(inputPath, strippedPath, container)) {
        sourcePath = strippedPath;
        sourceMimeType = container === 'webm' ? 'video/webm' : 'video/mp4';
      } else if (visibility === 'public') {
        // Never publish a source whose metadata could not be removed.
        throw new NonRetryableMediaPipelineError({
          code: 'VIDEO_METADATA_STRIP_FAILED',
          message: 'Video metadata could not be removed; the source is not published'
        });
      } else {
        logger.warn({ traceId: message.traceId || null }, 'process-video-worker-metadata-strip-failed');
      }

      const processed = await processVideoFile(sourcePath, sourceMimeType);
      const presentation = fromGif || (isRemoteOwner(message.ownerId) && await isSilentLoop(sourcePath)) ? 'gif' : '';
      const localSignals = await reviewPublicVideo(sourcePath, message.visibility === 'public' ? 'public' : 'private');
      const publicSignals = message.visibility === 'public' ? serializeSafetySignals([...localSignals, ...parseSafetySignals(message.signals)], config.maxSignalPayloadBytes) : '[]';

      if (!shouldUploadDerivatives(visibility)) {
        // No private store: private video never leaves the pod; skip
        // renditions (they would have nowhere private to live) and finalize
        // with metadata only. The pod keeps serving the original.
        if (!message.sourceUrl) {
          throw new NonRetryableMediaPipelineError({
            code: 'PRIVATE_SOURCE_URL_MISSING',
            message: 'Private media without a private store needs the pod source URL as its canonical URL'
          });
        }
        await enqueue(MediaStreams.FINALIZE, {
          traceId: message.traceId,
          ownerId: message.ownerId,
          sourceUrl: message.sourceUrl,
          alt: message.alt || '',
          contentWarning: message.contentWarning || '',
          isSensitive: message.isSensitive || 'false',
          visibility,
          sha256: processed.sha256,
          cid: '',
          canonicalUrl: message.sourceUrl,
          gatewayUrl: '',
          previewUrl: '',
          thumbnailUrl: '',
          playbackVariants: '',
          streamingManifests: '',
          mimeType: processed.mimeType,
          size: String(processed.size),
          signals: publicSignals
        });
        deleteTransientOnExit = true;
        return;
      }

      // A takedown can name the processed bytes (assets are keyed by them):
      // never publish them again from a new source or upload.
      await refuseTakenDownContent(processed.sha256);
      if (!isRemoteOwner(message.ownerId)) await pinAssetForWriteBestEffort(redis as unknown as AssetGcStore, processed.sha256);
      const layout = mediaObjectLayout(processed.sha256, visibility);
      const original = await uploadFileToFilebase({
        key: layout.original(videoExtensionForMime(processed.mimeType)),
        filePath: sourcePath,
        contentType: processed.mimeType,
        resolveCid: visibility === 'public',
        objectClass: 'canonical-original'
      });

      await enqueue(MediaStreams.RENDITION_VIDEO, {
        traceId: message.traceId,
        ownerId: message.ownerId,
        sourceUrl: message.sourceUrl || '',
        alt: message.alt || '',
        contentWarning: message.contentWarning || '',
        isSensitive: message.isSensitive || 'false',
        visibility,
        sha256: processed.sha256,
        cid: original.cid || '',
        originalObjectKey: original.key,
        canonicalUrl: buildMediaObjectUrl(original.key),
        gatewayUrl: visibility === 'public' ? buildGatewayUrl(original.cid) || '' : '',
        mimeType: processed.mimeType,
        presentation,
        size: String(processed.size),
        signals: publicSignals
      });

      deleteTransientOnExit = true;
    } finally {
      if (deleteTransientOnExit && transientKey) {
        await deleteTransientObject(transientKey, message.traceId);
      }
      await cleanupWorkerScratchDir(scratchDir);
    }
  }
});

/** Audio files, and MP4/WebM files that hold only audio (no picture stream). */
async function isAudioOnly(inputPath: string, mimeType: string): Promise<boolean> {
  if (mimeType.startsWith('audio/')) return true;
  try {
    const streams = await probeMediaStreams(inputPath);
    return !streams.hasVideo && streams.hasAudio;
  } catch {
    return false; // let the video path report what is wrong with the file
  }
}

/**
 * Audio has no renditions: the cleaned file (tags and cover art removed, see
 * processing/audio.ts) is the stored original, and it goes straight to
 * finalize.
 */
async function finalizeAudio(
  message: Record<string, string>,
  inputPath: string,
  scratchDir: string,
  visibility: MediaVisibility
): Promise<void> {
  const audio = await processAudioFile(inputPath, scratchDir);
  const base = {
    traceId: message.traceId,
    ownerId: message.ownerId,
    sourceUrl: message.sourceUrl || '',
    alt: message.alt || '',
    contentWarning: message.contentWarning || '',
    isSensitive: message.isSensitive || 'false',
    visibility,
    sha256: audio.sha256,
    previewUrl: '',
    thumbnailUrl: '',
    playbackVariants: '',
    streamingManifests: '',
    mimeType: audio.mimeType,
    size: String(audio.size),
    duration: audio.duration || '',
    signals: visibility === 'public' ? message.signals || '[]' : '[]'
  };

  if (!shouldUploadDerivatives(visibility)) {
    // No private store: the pod keeps serving its own copy; record metadata only.
    if (!message.sourceUrl) {
      throw new NonRetryableMediaPipelineError({
        code: 'PRIVATE_SOURCE_URL_MISSING',
        message: 'Private media without a private store needs the pod source URL as its canonical URL'
      });
    }
    await enqueue(MediaStreams.FINALIZE, { ...base, cid: '', canonicalUrl: message.sourceUrl, gatewayUrl: '' });
    return;
  }

  await refuseTakenDownContent(audio.sha256);
  if (!isRemoteOwner(message.ownerId)) await pinAssetForWriteBestEffort(redis as unknown as AssetGcStore, audio.sha256);
  const layout = mediaObjectLayout(audio.sha256, visibility);
  const original = await uploadFileToFilebase({
    key: layout.original(audio.extension),
    filePath: audio.filePath,
    contentType: audio.mimeType,
    resolveCid: visibility === 'public',
    objectClass: 'canonical-original'
  });
  const opusPath = !isRemoteOwner(message.ownerId) && audio.reencoded ? await encodeOpusAlternate(inputPath, scratchDir) : undefined;
  const opus = opusPath
    ? await uploadFileToFilebase({
        key: layout.alternate('opus', 'ogg'),
        filePath: opusPath,
        contentType: 'audio/ogg',
        objectClass: 'canonical-original'
      }).catch((error: unknown) => {
        logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'audio-opus-upload-failed');
        return null;
      })
    : null;
  await enqueue(MediaStreams.FINALIZE, {
    ...base,
    alternates: opus ? JSON.stringify([{ url: buildMediaObjectUrl(opus.key), mimeType: 'audio/ogg; codecs=opus' }]) : '',
    cid: original.cid || '',
    canonicalUrl: buildMediaObjectUrl(original.key),
    gatewayUrl: visibility === 'public' ? buildGatewayUrl(original.cid) || '' : ''
  });
}

async function deleteTransientObject(key: string, traceId: string | undefined): Promise<void> {
  try {
    await deleteFromFilebase(key);
  } catch (error) {
    logger.warn({
      traceId: traceId || null,
      key,
      error: error instanceof Error ? error.message : String(error)
    }, 'process-video-worker-transient-cleanup-failed');
  }
}
