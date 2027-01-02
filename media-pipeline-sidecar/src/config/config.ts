import { join } from 'node:path';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value || '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Digits only: "50GB" must not be read as 50 bytes. */
export function parseByteLimit(value: string | undefined, fallback: number): number {
  const parsed = /^\d+$/.test(value?.trim() ?? '') ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

export type RedpandaCompression = 'gzip' | 'zstd' | 'none';

function parseRedpandaCompression(value: string | undefined): RedpandaCompression {
  const normalized = (value || '').trim().toLowerCase();
  // Zstd by default: resolveMediaEventCompression falls back to gzip on a
  // Node.js without native Zstd. REDPANDA_COMPRESSION=gzip or none pins it.
  return normalized === 'none' || normalized === 'gzip' ? normalized : 'zstd';
}

function parseNonEmptyString(value: string | undefined, fallback: string): string {
  if (!value) {
    return fallback;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : fallback;
}

function parseBooleanOrAuto(value: string | undefined, auto: boolean): boolean {
  if (value === undefined || value.trim().toLowerCase() === 'auto' || value.trim() === '') return auto;
  return parseBoolean(value, auto);
}

const R2_HOST = /(^|\.)r2\.cloudflarestorage\.com$/i;

function endpointHostMatches(endpoint: string, pattern: RegExp): boolean {
  try {
    return pattern.test(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

function parsePositiveIntList(value: string | undefined, fallback: number[]): number[] {
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const parsed = value
    .split(',')
    .map((entry) => Number.parseInt(entry.trim(), 10))
    .filter((entry) => Number.isFinite(entry) && entry > 0);

  return parsed.length > 0 ? parsed : fallback;
}

export type MediaVisibility = 'public' | 'private';
export type MediaPrivateStoreMode = 'none' | 'local' | 's3';

function parseVisibility(value: string | undefined, fallback: MediaVisibility): MediaVisibility {
  const normalized = (value || '').trim().toLowerCase();
  return normalized === 'public' || normalized === 'private' ? normalized : fallback;
}

function parsePrivateStoreMode(value: string | undefined): MediaPrivateStoreMode {
  const normalized = (value || '').trim().toLowerCase();
  return normalized === 'local' || normalized === 's3' ? normalized : 'none';
}

type VideoDeliveryPreference = 'playback' | 'original' | 'stream:hls' | 'stream:dash';

function parseVideoDeliveryOrder(
  value: string | undefined,
  fallback: VideoDeliveryPreference[]
): VideoDeliveryPreference[] {
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const allowed = new Set<VideoDeliveryPreference>(['playback', 'original', 'stream:hls', 'stream:dash']);
  const parsed = value
    .split(',')
    .map((entry) => entry.trim().toLowerCase() as VideoDeliveryPreference)
    .filter((entry): entry is VideoDeliveryPreference => allowed.has(entry));

  return parsed.length > 0 ? [...new Set(parsed)] : fallback;
}

/** 99 MB, mastodon.social's video limit: servers with that limit would not copy a larger video. */
const MAX_MEDIA_BYTES = 99 * 1024 * 1024;

function loadConfigFromEnv() {
  const port = parsePositiveInt(process.env.PORT, 8090);
  const mediaDataDir = process.env.MEDIA_DATA_DIR || './data';
  const mediaObjectStoreBackend = process.env.MEDIA_OBJECT_STORE_BACKEND === 'file' ? 'file' : 's3';
  const mediaObjectPublicBaseUrl = parseNonEmptyString(
    process.env.MEDIA_OBJECT_PUBLIC_BASE_URL,
    `http://localhost:${port}/media`
  );

  return {
    port,
    host: process.env.HOST || '0.0.0.0',
    token: process.env.INTERNAL_BEARER_TOKEN || '',
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
    maxDownloadBytes: parsePositiveInt(process.env.MAX_DOWNLOAD_BYTES, MAX_MEDIA_BYTES),
    requestTimeoutMs: parsePositiveInt(process.env.REQUEST_TIMEOUT_MS, 20000),
    blobMaxBytes: parsePositiveInt(process.env.MEDIA_BLOB_MAX_BYTES, MAX_MEDIA_BYTES),
    // Files up to this size are uploaded whole from memory, larger ones as multipart uploads of
    // parts this size (at least 5 MiB): R2 refuses PutObject sent as a file stream.
    mediaUploadPartBytes: parsePositiveInt(process.env.MEDIA_UPLOAD_PART_BYTES, 8 * 1024 * 1024),
    /**
     * Remote (fediverse and other PDS) media cached through the pipeline is
     * dropped after this many days without a view, then fetched again on the
     * next view. One setting for every network.
     */
    remoteMediaRetentionDays: parsePositiveInt(process.env.REMOTE_MEDIA_RETENTION_DAYS, 45),
    /**
     * The most that remote media may take together. Over it, what was viewed
     * longest ago is dropped before its retention ends. 0: no limit.
     */
    remoteMediaMaxBytes: parseByteLimit(process.env.REMOTE_MEDIA_MAX_BYTES, 50 * 1024 * 1024 * 1024),
    /** How often unviewed remote media past its retention is dropped. */
    remoteMediaEvictionIntervalMs: parsePositiveInt(process.env.REMOTE_MEDIA_EVICTION_INTERVAL_MS, 15 * 60 * 1000),
    /** HMAC key for /media/proxy/ links; the proxy is off when empty. */
    remoteMediaProxySecret: process.env.MEDIA_PROXY_SECRET || '',
    // During a key rotation: links signed with the previous key are still accepted (never used to sign).
    remoteMediaProxySecretPrevious: process.env.MEDIA_PROXY_SECRET_PREVIOUS || '',
    /** Public origin readers reach /media/proxy/ on, e.g. https://media.example. */
    remoteMediaProxyBaseUrl: process.env.MEDIA_PROXY_PUBLIC_BASE_URL || '',
    /** How long a first view waits for the pipeline to fetch and process a remote file. */
    remoteMediaWaitMs: parsePositiveInt(process.env.REMOTE_MEDIA_WAIT_MS, 8000),
    // A viewed copy older than this is fetched again in the background, so an
    // image replaced at the same address (an avatar, a banner) is picked up.
    remoteMediaRevalidateHours: parsePositiveInt(process.env.REMOTE_MEDIA_REVALIDATE_HOURS, 168),
    // A refresh asked for (a profile update, a new follow) skips copies fetched this recently.
    remoteMediaRefreshMinAgeSeconds: parsePositiveInt(process.env.REMOTE_MEDIA_REFRESH_MIN_AGE_SECONDS, 600),
    /** The captions service (captions-sidecar/) and its bearer token; captions are off without them. */
    captionsServiceUrl: process.env.CAPTIONS_SERVICE_URL?.trim() || '',
    captionsServiceToken: process.env.CAPTIONS_SERVICE_TOKEN?.trim() || '',
    captionsMaxSeconds: parsePositiveInt(process.env.CAPTIONS_MAX_SECONDS, 2 * 60 * 60),
    ingressMaxBodyBytes: parsePositiveInt(process.env.INGRESS_MAX_BODY_BYTES, 16384),
    streamMaxLen: parsePositiveInt(process.env.STREAM_MAX_LEN, 10000),
    dlqMaxLen: parsePositiveInt(process.env.DLQ_MAX_LEN, 50000),
    pendingMinIdleMs: parsePositiveInt(process.env.PENDING_MIN_IDLE_MS, 60000),
    pendingClaimBatchSize: parsePositiveInt(process.env.PENDING_CLAIM_BATCH_SIZE, 50),
    workerReadCount: parsePositiveInt(process.env.WORKER_READ_COUNT, 10),
    // Other servers' files fetched at once (about what a browser opens to one
    // site), and pictures converted and stored at once. Both mostly wait on the
    // network; the visual review still takes one picture at a time.
    fetchWorkerConcurrency: parsePositiveInt(process.env.FETCH_WORKER_CONCURRENCY, 6),
    imageWorkerConcurrency: parsePositiveInt(process.env.IMAGE_WORKER_CONCURRENCY, 4),
    workerBlockMs: parsePositiveInt(process.env.WORKER_BLOCK_MS, 5000),
    workerMaxScheduledRetries: parsePositiveInt(process.env.WORKER_MAX_SCHEDULED_RETRIES, 4),
    workerRetryBaseDelayMs: parsePositiveInt(process.env.WORKER_RETRY_BASE_DELAY_MS, 1000),
    workerRetryMaxDelayMs: parsePositiveInt(process.env.WORKER_RETRY_MAX_DELAY_MS, 60000),
    imageMaxInputPixels: parsePositiveInt(process.env.IMAGE_MAX_INPUT_PIXELS, 40_000_000),
    // Largest still image we publish, in pixels (0: no cap). Bigger images are
    // scaled down for the published WebP/AVIF; the original is kept as is.
    // 4096x4096 (16.8 MP) is twice Mastodon's 8.3 MP: 12 MP phone photos pass
    // untouched, and 24/48 MP photos publish ~20%/~47% smaller (measured).
    imageMaxOutputPixels: parseNonNegativeInt(process.env.IMAGE_MAX_OUTPUT_PIXELS, 4096 * 4096),
    // Screenshots, charts and other flat images also try lossless WebP and keep
    // the smaller file: a UI screenshot came out 79% smaller and pixel-exact.
    imageLosslessFlatEnabled: parseBoolean(process.env.IMAGE_LOSSLESS_FLAT_ENABLED, true),
    // Animated GIFs from our own users with no transparency are published as a
    // short silent H.264 MP4 (62-94% smaller than animated WebP, far cheaper to
    // play); GIFs with transparency stay animated WebP. false keeps every GIF
    // as animated WebP.
    gifAsVideoEnabled: parseBoolean(process.env.GIF_AS_VIDEO_ENABLED, true),
    // x264's default and Mastodon's: within a few VMAF points of the GIF.
    gifVideoCrf: parsePositiveInt(process.env.GIF_VIDEO_CRF, 23),
    mediaSniffBytes: parsePositiveInt(process.env.MEDIA_SNIFF_BYTES, 8192),
    maxSignalPayloadBytes: parsePositiveInt(process.env.MAX_SIGNAL_PAYLOAD_BYTES, 8192),
    dlqPayloadPreviewBytes: parsePositiveInt(process.env.DLQ_PAYLOAD_PREVIEW_BYTES, 1024),
    opensearchBulkIndexBatchSize: parsePositiveInt(process.env.OPENSEARCH_BULK_INDEX_BATCH_SIZE, 25),
    // Media search is a rebuildable projection. Local runs index into a local
    // OpenSearch by default; a production deploy indexes only when it is pointed
    // at one, so an unset URL means media search is off, not "try localhost".
    opensearchUrl: (process.env.OPENSEARCH_URL?.trim()
      || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:9200')).replace(/\/+$/, ''),
    // A scoped login and the private CA for a hosted, security-enabled node.
    opensearchUsername: process.env.OPENSEARCH_USERNAME || undefined,
    opensearchPassword: process.env.OPENSEARCH_PASSWORD || undefined,
    opensearchCaPem: process.env.OPENSEARCH_CA_PEM?.trim() || undefined,
    /** How often assets that could not be indexed (search down) are indexed again. */
    mediaIndexRetryIntervalMs: parsePositiveInt(process.env.MEDIA_INDEX_RETRY_INTERVAL_MS, 30_000),
    mediaDataDir,
    mediaObjectStoreBackend,
    mediaObjectRoot: process.env.MEDIA_OBJECT_ROOT || join(mediaDataDir, 'object-store'),
    mediaObjectPublicBaseUrl,
    workerScratchDir: process.env.WORKER_SCRATCH_DIR || 'tmp',
    workerScratchMaxAgeMs: parsePositiveInt(process.env.WORKER_SCRATCH_MAX_AGE_MS, 6 * 60 * 60 * 1000),
    workerScratchCleanupIntervalMs: parsePositiveInt(process.env.WORKER_SCRATCH_CLEANUP_INTERVAL_MS, 10 * 60 * 1000),
    // Optional CDN purge hook (Cloudflare purge-by-URL format), called when a public object is removed.
    cdnPurgeUrl: process.env.CDN_PURGE_URL?.trim() || '',
    cdnPurgeToken: process.env.CDN_PURGE_TOKEN?.trim() || '',
    immutableAssetCacheControl: parseNonEmptyString(
      process.env.IMMUTABLE_ASSET_CACHE_CONTROL,
      'public, max-age=31536000, immutable'
    ),
    streamingManifestCacheControl: parseNonEmptyString(
      process.env.STREAMING_MANIFEST_CACHE_CONTROL,
      'public, max-age=60, s-maxage=300, stale-while-revalidate=60'
    ),
    transientObjectCacheControl: parseNonEmptyString(
      process.env.TRANSIENT_OBJECT_CACHE_CONTROL,
      'private, no-store, max-age=0'
    ),
    assetStoreBackend: process.env.ASSET_STORE_BACKEND === 'file' ? 'file' : 'redis',
    assetStoreRedisPrefix: process.env.ASSET_STORE_REDIS_PREFIX || 'media:assets',
    // Asset records in Redis are deflated with a built-in dictionary (~75%
    // smaller). Records written either way are always read; false writes JSON.
    assetStoreCompression: parseBoolean(process.env.ASSET_STORE_COMPRESSION, true),
    transientObjectPrefix: process.env.TRANSIENT_OBJECT_PREFIX || 'transient-media',
    videoRenditionTimeoutMs: parsePositiveInt(process.env.VIDEO_RENDITION_TIMEOUT_MS, 120000),
    // Remote media proxy: bounds on fetches started by views.
    remoteMediaFetchesPerHostPerMinute: parsePositiveInt(process.env.REMOTE_MEDIA_FETCHES_PER_HOST_PER_MINUTE, 60),
    remoteMediaFetchesPerMinute: parsePositiveInt(process.env.REMOTE_MEDIA_FETCHES_PER_MINUTE, 600),
    remoteMediaFailureTtlSeconds: parsePositiveInt(process.env.REMOTE_MEDIA_FAILURE_TTL_SECONDS, 3600),
    // Remote and local videos longer or larger than this are refused before transcoding.
    videoMaxDurationSeconds: parsePositiveInt(process.env.VIDEO_MAX_DURATION_SECONDS, 3600),
    videoMaxPixels: parsePositiveInt(process.env.VIDEO_MAX_PIXELS, 3840 * 2160),
    videoMaxFrameRate: parsePositiveInt(process.env.VIDEO_MAX_FRAME_RATE, 120),
    // Audio longer than this is refused (podcast-length episodes fit).
    audioMaxDurationSeconds: parsePositiveInt(process.env.AUDIO_MAX_DURATION_SECONDS, 4 * 60 * 60),
    videoPosterCaptureOffsetSeconds: parsePositiveInt(process.env.VIDEO_POSTER_CAPTURE_OFFSET_SECONDS, 1),
    videoPreviewWidth: parsePositiveInt(process.env.VIDEO_PREVIEW_WIDTH, 960),
    videoThumbnailWidth: parsePositiveInt(process.env.VIDEO_THUMBNAIL_WIDTH, 320),
    videoPlaybackRenditionWidths: parsePositiveIntList(process.env.VIDEO_PLAYBACK_RENDITION_WIDTHS, [480, 720]),
    // x264 medium at CRF 30 is smaller than veryfast at CRF 28 and scores
    // higher (VMAF 87.3 vs 83.4 on a 1080p clip at 720p, measured).
    videoPlaybackCrf: parsePositiveInt(process.env.VIDEO_PLAYBACK_CRF, 30),
    videoPlaybackAudioBitrateKbps: parsePositiveInt(process.env.VIDEO_PLAYBACK_AUDIO_BITRATE_KBPS, 96),
    videoPlaybackPreset: process.env.VIDEO_PLAYBACK_PRESET || 'medium',
    videoStreamSegmentDurationSeconds: parsePositiveInt(process.env.VIDEO_STREAM_SEGMENT_DURATION_SECONDS, 4),
    // Royalty-free renditions for our own apps, beside the H.264/AAC, WebP and
    // MP3 that every fediverse and Bluesky client reads (federation never gets
    // these). AV1 needs ffmpeg built with SVT-AV1: when the configured ffmpeg
    // lacks it, a system ffmpeg that has it is used for that step, and without
    // one the step is skipped with a warning (libaom needed ~6x the CPU).
    videoAv1Enabled: parseBoolean(process.env.VIDEO_AV1_ENABLED, true),
    // CRF 45 keeps the AV1 copy at least as good as the H.264 one (CRF 50
    // scored VMAF 82 on a 720p clip); it is still ~45% smaller.
    videoAv1Crf: parsePositiveInt(process.env.VIDEO_AV1_CRF, 45),
    videoAv1Preset: parsePositiveInt(process.env.VIDEO_AV1_PRESET, 8),
    videoAv1AudioBitrateKbps: parsePositiveInt(process.env.VIDEO_AV1_AUDIO_BITRATE_KBPS, 64),
    imageAvifEnabled: parseBoolean(process.env.IMAGE_AVIF_ENABLED, true),
    // Quality 64 matches the WebP q82's SSIMULACRA2 on most photos (55 fell
    // short) and is still ~18% smaller than the WebP.
    imageAvifQuality: parsePositiveInt(process.env.IMAGE_AVIF_QUALITY, 64),
    imageAvifEffort: parsePositiveInt(process.env.IMAGE_AVIF_EFFORT, 2),
    audioOpusEnabled: parseBoolean(process.env.AUDIO_OPUS_ENABLED, true),
    audioOpusBitrateKbps: parsePositiveInt(process.env.AUDIO_OPUS_BITRATE_KBPS, 96),
    activityPubVideoDeliveryOrder: parseVideoDeliveryOrder(
      process.env.ACTIVITYPUB_VIDEO_DELIVERY_ORDER,
      ['playback', 'original', 'stream:hls', 'stream:dash']
    ),
    firstPartyVideoDeliveryOrder: parseVideoDeliveryOrder(
      process.env.FIRST_PARTY_VIDEO_DELIVERY_ORDER,
      ['stream:hls', 'stream:dash', 'playback', 'original']
    ),
    activityPodsMediaSourceBaseUrl: process.env.ACTIVITYPODS_MEDIA_SOURCE_BASE_URL || '',
    activityPodsMediaSourceToken: process.env.ACTIVITYPODS_MEDIA_SOURCE_TOKEN || '',
    activityPodsMediaSourcePath: parseNonEmptyString(
      process.env.ACTIVITYPODS_MEDIA_SOURCE_PATH,
      '/api/internal/media-pipeline/resolve-source'
    ),
    cloudflareMediaDomain: process.env.CLOUDFLARE_MEDIA_DOMAIN || '',
    /**
     * Audience assumed for pod uploads that don't state one. Pods that gate
     * private media always send `visibility`; older pods and jobs queued before
     * an upgrade don't, and treating those as private would stop public posts
     * getting CDN media. Set `private` once every pod sends `visibility`.
     */
    mediaDefaultVisibility: parseVisibility(process.env.MEDIA_DEFAULT_VISIBILITY, 'public'),
    /**
     * Where derivatives of non-public media are stored.
     * - none (default): nothing is uploaded; the pod keeps serving the
     *   original behind its access check.
     * - local: the sidecar's own file store, served only through signed links.
     * - s3: a separate, non-public, non-IPFS bucket, served only through
     *   signed links.
     */
    mediaPrivateStore: parsePrivateStoreMode(process.env.MEDIA_PRIVATE_STORE),
    mediaPrivateBaseUrl: (process.env.MEDIA_PRIVATE_BASE_URL || '').trim(),
    mediaUrlSigningSecret: process.env.MEDIA_URL_SIGNING_SECRET || '',
    mediaPrivateNameSecret: process.env.MEDIA_PRIVATE_NAME_SECRET || process.env.MEDIA_URL_SIGNING_SECRET || '',
    mediaSignedUrlMaxTtlSeconds: parsePositiveInt(process.env.MEDIA_SIGNED_URL_MAX_TTL_SECONDS, 7 * 24 * 60 * 60),
    mediaPrivateMaxCacheSeconds: parsePositiveInt(process.env.MEDIA_PRIVATE_MAX_CACHE_SECONDS, 3600),
    mediaPrivateAllowIpfsProvider: parseBoolean(process.env.MEDIA_PRIVATE_ALLOW_IPFS_PROVIDER, false),
    /**
     * Ask the store for an IPFS CID on public originals. Optional; CDN URLs
     * stay primary. auto (default): on for Filebase, the only provider that
     * returns one, off elsewhere so other providers skip a HEAD per upload.
     */
    mediaIpfsLinksEnabled: parseBooleanOrAuto(
      process.env.MEDIA_IPFS_LINKS_ENABLED,
      endpointHostMatches(process.env.S3_ENDPOINT || 'https://s3.filebase.com', /(^|\.)filebase\.com$/i)
    ),
    /**
     * Write content-addressed objects with If-None-Match: * so two workers
     * racing on the same hash cannot both write. auto (default): on for AWS S3
     * and Cloudflare R2, which document conditional writes; off elsewhere.
     */
    s3ConditionalWrites: parseBooleanOrAuto(
      process.env.S3_CONDITIONAL_WRITES,
      endpointHostMatches(process.env.S3_ENDPOINT || 'https://s3.filebase.com', /(^|\.)(amazonaws\.com|r2\.cloudflarestorage\.com)$/i)
    ),
    /**
     * Send object tags (x-amz-tagging) on uploads. auto (default): off for
     * Cloudflare R2, which answers 501 NotImplemented to the header and so
     * refuses every upload; on elsewhere. Metadata carries the same labels.
     */
    s3ObjectTagging: parseBooleanOrAuto(
      process.env.S3_OBJECT_TAGGING,
      !endpointHostMatches(process.env.S3_ENDPOINT || 'https://s3.filebase.com', R2_HOST)
    ),
    /** Skip re-uploading content-addressed objects that already exist (HEAD before PUT). */
    mediaSkipExistingObjects: parseBoolean(process.env.MEDIA_SKIP_EXISTING_OBJECTS, true),
    privateS3: {
      endpoint: process.env.MEDIA_PRIVATE_S3_ENDPOINT || process.env.S3_ENDPOINT || 'https://s3.filebase.com',
      region: process.env.MEDIA_PRIVATE_S3_REGION || process.env.S3_REGION || 'us-east-1',
      bucket: process.env.MEDIA_PRIVATE_S3_BUCKET || '',
      accessKeyId: process.env.MEDIA_PRIVATE_S3_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.MEDIA_PRIVATE_S3_SECRET_ACCESS_KEY || process.env.S3_SECRET_ACCESS_KEY || '',
      forcePathStyle: parseBoolean(process.env.MEDIA_PRIVATE_S3_FORCE_PATH_STYLE ?? process.env.S3_FORCE_PATH_STYLE, true),
      objectTagging: parseBooleanOrAuto(
        process.env.MEDIA_PRIVATE_S3_OBJECT_TAGGING ?? process.env.S3_OBJECT_TAGGING,
        !endpointHostMatches(process.env.MEDIA_PRIVATE_S3_ENDPOINT || process.env.S3_ENDPOINT || 'https://s3.filebase.com', R2_HOST)
      )
    },
    ipfsGatewayBase: process.env.IPFS_GATEWAY_BASE || process.env.FILEBASE_GATEWAY_BASE || 'https://ipfs.filebase.io/ipfs',
    filebaseGatewayBase: process.env.FILEBASE_GATEWAY_BASE || 'https://ipfs.filebase.io/ipfs',
    safeBrowsingApiKey: process.env.SAFE_BROWSING_API_KEY || '',
    googleVisionApiKey: process.env.GOOGLE_VISION_API_KEY || '',
    googleVideoAccessToken: process.env.GOOGLE_VIDEO_ACCESS_TOKEN || '',
    pdqHashServiceBaseUrl: process.env.PDQ_HASH_SERVICE_BASE_URL || '',
    pdqHashServiceBearerToken: process.env.PDQ_HASH_SERVICE_BEARER_TOKEN || '',
    s3: {
      endpoint: process.env.S3_ENDPOINT || 'https://s3.filebase.com',
      region: process.env.S3_REGION || 'us-east-1',
      bucket: process.env.S3_BUCKET || '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
      publicBaseUrl: process.env.S3_PUBLIC_BASE_URL || '',
      forcePathStyle: parseBoolean(process.env.S3_FORCE_PATH_STYLE, true)
    },
    redpanda: {
      brokers: (process.env.REDPANDA_BROKERS || '').split(',').filter(Boolean),
      enabled: process.env.ENABLE_EVENT_PUBLISH === 'true',
      // Batch compression for media events: zstd by default (the
      // fedify-sidecar consumer decodes it on Node.js with native Zstd).
      compression: parseRedpandaCompression(process.env.REDPANDA_COMPRESSION)
    }
  };
}

export const config = loadConfigFromEnv();

export function reloadConfigFromEnv(): void {
  const next = loadConfigFromEnv();
  const nextS3 = next.s3;
  const nextRedpanda = next.redpanda;
  const currentS3 = config.s3;
  const currentRedpanda = config.redpanda;
  const nextPrivateS3 = next.privateS3;
  const currentPrivateS3 = config.privateS3;

  Object.assign(config, next);
  Object.assign(currentS3, nextS3);
  Object.assign(currentRedpanda, nextRedpanda);
  config.s3 = currentS3;
  config.redpanda = currentRedpanda;
  Object.assign(currentPrivateS3, nextPrivateS3);
  config.privateS3 = currentPrivateS3;
}
