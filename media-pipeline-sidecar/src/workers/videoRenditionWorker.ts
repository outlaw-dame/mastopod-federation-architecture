import path from 'node:path';
import { isRemoteOwner } from '../remote/remoteMediaProxy';
import { readFile } from 'node:fs/promises';
import { safetyAdapters } from '../adapters';
import { parseSafetySignals, runSafetyAdapters, serializeSafetySignals } from '../adapters/safetySignals';
import { config } from '../config/config';
import { MediaStreams } from '../contracts/MediaStreams';
import { logger } from '../logger';
import { renderVideoRenditions } from '../processing/video';
import { enqueue } from '../queue/producer';
import { runSecureWorker } from '../queue/secureWorker';
import { buildMediaObjectUrl, normalizeVisibility } from '../storage/mediaObjectLayout';
import { downloadFromFilebaseToPath } from '../storage/filebaseClient';
import { persistVideoRenditions } from '../storage/videoArtifactPersistence';
import { cleanupWorkerScratchDir, createWorkerScratchDir } from '../utils/tempFiles';
import { serializePlaybackVariants, serializeStreamingManifests } from '../utils/playbackVariants';
import { assertVideoToolingReady } from '../utils/videoTooling';
import { computeBlurhash } from '../processing/blurhash';

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 */
await assertVideoToolingReady();

runSecureWorker({
  stream: MediaStreams.RENDITION_VIDEO,
  group: 'media',
  consumer: 'video-rendition-worker-1',
  handler: async (message) => {
    let scratchDir: string | undefined;

    try {
      const originalObjectKey = message.originalObjectKey || '';
      if (!originalObjectKey) {
        throw new Error('Missing canonical video object key for rendition stage');
      }

      scratchDir = await createWorkerScratchDir('video-rendition');
      const inputPath = path.join(scratchDir, 'canonical-video.bin');
      await downloadFromFilebaseToPath(originalObjectKey, inputPath);

      let renditions;
      try {
        const presentation = message.presentation === 'gif' ? 'gif' : undefined;
        const ours = !isRemoteOwner(message.ownerId);
        renditions = await renderVideoRenditions(inputPath, scratchDir, message.mimeType, {
          playback: ours,
          av1: ours,
          // A GIF is a few seconds that loop: progressive MP4 only, no HLS/DASH.
          streaming: presentation !== 'gif'
        });
      } catch (error) {
        logger.warn({
          traceId: message.traceId || null,
          originalObjectKey,
          error: error instanceof Error ? error.message : String(error)
        }, 'video-rendition-worker-derivatives-failed');
        renditions = {};
      }

      const visibility = normalizeVisibility(message.visibility);
      const persistedRenditions = await persistVideoRenditions(message.sha256, renditions, visibility);

      const existingSignals = message.visibility === 'public' ? parseSafetySignals(message.signals) : [];
      const previewBuffer = renditions.previewPath ? await readFile(renditions.previewPath) : undefined;
      const canonicalUrl = message.canonicalUrl || buildMediaObjectUrl(originalObjectKey);
      const contentSignals = await runSafetyAdapters(safetyAdapters, {
        visibility: message.visibility === 'public' ? 'public' : 'private',
        // Only public URLs and bytes are shown to third-party safety services.
        url: visibility === 'public' ? canonicalUrl : undefined,
        buffer: previewBuffer,
        mimeType: previewBuffer ? 'image/webp' : message.mimeType
      });

      await enqueue(MediaStreams.FINALIZE, {
        traceId: message.traceId,
        ownerId: message.ownerId,
        sourceUrl: message.sourceUrl || '',
        alt: message.alt || '',
        contentWarning: message.contentWarning || '',
        isSensitive: message.isSensitive || 'false',
        visibility,
        sha256: message.sha256,
        cid: message.cid || '',
        canonicalUrl,
        gatewayUrl: message.gatewayUrl || '',
        previewUrl: persistedRenditions.previewUrl || '',
        thumbnailUrl: persistedRenditions.thumbnailUrl || '',
        playbackVariants: serializePlaybackVariants(persistedRenditions.playbackVariants),
        streamingManifests: serializeStreamingManifests(persistedRenditions.streamingManifests),
        mimeType: message.mimeType,
        presentation: message.presentation === 'gif' ? 'gif' : '',
        size: message.size,
        duration: renditions.duration || '',
        width: renditions.width ? String(renditions.width) : '',
        height: renditions.height ? String(renditions.height) : '',
        // Placeholder from the poster frame, as Mastodon's video attachments carry.
        blurhash: (renditions.previewPath ? await computeBlurhash(renditions.previewPath) : undefined) || '',
        signals: serializeSafetySignals([...existingSignals, ...contentSignals], config.maxSignalPayloadBytes)
      });
    } finally {
      await cleanupWorkerScratchDir(scratchDir);
    }
  }
});
