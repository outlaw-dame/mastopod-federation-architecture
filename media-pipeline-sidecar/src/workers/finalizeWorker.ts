import { MediaEvents } from '../contracts/MediaEvents';
import { MediaStreams } from '../contracts/MediaStreams';
import { CanonicalAsset } from '../contracts/CanonicalAsset';
import type { MediaAssetIndexRequest } from '../indexing/openSearchMediaIndexer';
import { indexOrDefer, redisIndexRetryStore, startDeferredIndexing } from '../indexing/deferredIndexing';
import { initRedis, redis } from '../queue/redisClient';
import { config } from '../config/config';
import { parseSafetySignals, visualReviewScores } from '../adapters/safetySignals';
import { runSecureWorker } from '../queue/secureWorker';
import { publishMediaEvent } from '../events/redpandaProducer';
import { loadAsset, saveAsset } from '../storage/assetStore';
import { sha256HexToDigestMultibase } from '../utils/digest';
import { parseMediaAlternates, parsePlaybackVariants, parseStreamingManifests } from '../utils/playbackVariants';
import { projectToActivityPubMedia } from '../projection/activitypubMedia';
import { isRemoteOwner, remoteMediaCache, removeRemoteAssetIfUnowned } from '../remote/remoteMediaProxy';

await initRedis();
const indexRetryStore = redisIndexRetryStore(redis);
startDeferredIndexing(indexRetryStore, loadAsset, config.mediaIndexRetryIntervalMs);

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 */
runSecureWorker({
  stream: MediaStreams.FINALIZE,
  group: 'media',
  consumer: 'finalize-worker-1',
  readCount: config.opensearchBulkIndexBatchSize,
  handler: async (message) => {
    await persistAndPublish([message]);
  },
  batchHandler: async (messages) => {
    const rawMessages = messages.map((message) => message.message);
    const builtAssets = buildAssets(rawMessages);

    const handledMessageIds: string[] = [];
    const failedMessages: typeof messages = [];
    const persisted: MediaAssetIndexRequest[] = [];

    for (let index = 0; index < messages.length; index += 1) {
      const built = builtAssets[index];
      try {
        const persistedAsset = await saveAsset(built.asset);
        await recordRemoteSource(rawMessages[index], persistedAsset);
        await publishMediaEvent(MediaEvents.ASSET_CREATED, {
          asset: persistedAsset,
          signals: built.signals,
          bindings: {
            activitypub: projectToActivityPubMedia(persistedAsset),
          },
        });
        persisted.push({ asset: persistedAsset, signals: built.signals });
        handledMessageIds.push(messages[index].id);
      } catch {
        failedMessages.push(messages[index]);
      }
    }

    // Search is indexed after the records are saved, and never fails them.
    await indexOrDefer(indexRetryStore, publicOnly(persisted));

    return {
      handledMessageIds,
      failedMessages
    };
  }
});

async function persistAndPublish(messages: Array<Record<string, string>>): Promise<void> {
  const builtAssets = buildAssets(messages);
  const persisted: MediaAssetIndexRequest[] = [];

  for (const built of builtAssets) {
    const persistedAsset = await saveAsset(built.asset);
    await recordRemoteSource(messages[persisted.length], persistedAsset);
    await publishMediaEvent(MediaEvents.ASSET_CREATED, {
      asset: persistedAsset,
      signals: built.signals,
      bindings: {
        activitypub: projectToActivityPubMedia(persistedAsset),
      },
    });
    persisted.push({ asset: persistedAsset, signals: built.signals });
  }

  await indexOrDefer(indexRetryStore, publicOnly(persisted));
}

/** Remote media: map the source URL to the asset so views can be served and counted. */
async function recordRemoteSource(message: Record<string, string>, asset: CanonicalAsset): Promise<void> {
  if (!isRemoteOwner(message.ownerId) || !message.sourceUrl) return;
  const remote = await remoteMediaCache();
  await remote.record(message.sourceUrl, asset.sha256, asset.mimeType, removeRemoteAssetIfUnowned, asset.size);
}

/**
 * The shared search index is readable across accounts, so private media
 * (alt text, owner, URLs) is never indexed there.
 */
function publicOnly<T extends { asset: CanonicalAsset }>(items: T[]): T[] {
  return items.filter((item) => item.asset.visibility !== 'private');
}

function buildAssets(messages: Array<Record<string, string>>): Array<{ asset: CanonicalAsset; signals: ReturnType<typeof parseSafetySignals> }> {
  return messages.map((message) => {
    const createdAt = new Date().toISOString();
    const signals = parseSafetySignals(message.signals);
    const asset: CanonicalAsset = {
      assetId: message.sha256,
      ownerId: message.ownerId,
      ownerIds: [message.ownerId],
      sha256: message.sha256,
      cid: message.cid || undefined,
      digestMultibase: message.digestMultibase || sha256HexToDigestMultibase(message.sha256),
      mimeType: message.mimeType,
      size: Number(message.size),
      duration: message.duration || undefined,
      width: message.width ? Number(message.width) : undefined,
      height: message.height ? Number(message.height) : undefined,
      focalPoint: parseFocalPoint(message.focalPoint),
      canonicalUrl: message.canonicalUrl,
      ...(message.presentation === 'gif' ? { presentation: 'gif' as const } : {}),
      visibility: message.visibility === 'private' ? 'private' : 'public',
      gatewayUrl: message.gatewayUrl || undefined,
      sourceUrls: message.sourceUrl ? [message.sourceUrl] : undefined,
      variants: {
        original: message.canonicalUrl,
        preview: message.previewUrl || undefined,
        thumbnail: message.thumbnailUrl || undefined,
        playback: parsePlaybackVariants(message.playbackVariants),
        streaming: parseStreamingManifests(message.streamingManifests),
        alternates: parseMediaAlternates(message.alternates)
      },
      alt: message.alt || undefined,
      blurhash: message.blurhash || undefined,
      contentWarning: message.contentWarning || undefined,
      isSensitive: message.isSensitive === 'true',
      visualReview: visualReviewScores(signals),
      createdAt,
      firstSeenAt: createdAt,
      lastSeenAt: createdAt,
      ingestCount: 1
    };

    return {
      asset,
      signals
    };
  });
}

function parseFocalPoint(value: unknown): [number, number] | undefined {
  if (!value) {
    return undefined;
  }

  if (Array.isArray(value) && value.length >= 2) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : undefined;
  }

  if (typeof value === 'string') {
    try {
      return parseFocalPoint(JSON.parse(value));
    } catch {
      return undefined;
    }
  }

  return undefined;
}
