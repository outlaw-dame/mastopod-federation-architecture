import path from 'node:path';
import { fetch } from 'undici';
import { safetyAdapters } from '../adapters';
import { runSafetyAdapters, serializeSafetySignals } from '../adapters/safetySignals';
import { config } from '../config/config';
import { MediaStreams } from '../contracts/MediaStreams';
import { validateMediaPayload } from '../ingest/mimeValidation';
import { logger } from '../logger';
import { enqueue } from '../queue/producer';
import { runSecureWorker } from '../queue/secureWorker';
import { canScheduleRetry } from '../queue/retryScheduler';
import { assertSafeRemoteUrl, createRemoteFetchDispatcher } from '../security/ssrfGuard';
import { deleteFromFilebase, uploadTransientToFilebase } from '../storage/filebaseClient';
import { MediaPipelineError, NonRetryableMediaPipelineError, isLikelyTransientError } from '../utils/errorHandling';
import { cleanupWorkerScratchDir, createWorkerScratchDir } from '../utils/tempFiles';
import { fetchMediaResponseOnce } from '../utils/remoteFetchRetry';
import { normalizeVisibility, privateStoreEnabled } from '../storage/mediaObjectLayout';
import { isRemoteOwner, leaveOutUnwanted, remoteMediaCache } from '../remote/remoteMediaProxy';
import { mediaFederationBlocks } from '../remote/federationBlocks';
import { sha256File } from '../utils/digest';
import { inspectGif } from '../processing/gifVideo';
import {
  normalizeSourceUrl,
  parseContentLength,
  readBodyToTempFile,
  tryResolveTrustedActivityPodsSource,
  type FetchResponse
} from '../ingest/trustedPodSource';

/**
 * MEDIA PIPELINE RULE:
 * This service MUST NOT make moderation decisions.
 * Only emits raw safety signals.
 * Policy decisions are handled by MRF.
 */
runSecureWorker({
  stream: MediaStreams.FETCH,
  group: 'media',
  consumer: 'fetch-worker-1',
  concurrency: config.fetchWorkerConcurrency,
  handler: async (message) => {
    let transientObjectKey: string | null = null;
    let scratchDir: string | undefined;

    try {
      // Checked when its turn comes, as it may have waited behind others.
      if (await leaveOutUnwanted(message)) {
        logger.info({ traceId: message.traceId || null }, 'fetch-worker-left-out-unwanted');
        return;
      }

      let resolvedSourceUrl = normalizeSourceUrl(message.sourceUrl);
      let serializedSignals = '[]';
      let trustedPodSourceUsed = false;
      let validatedMedia:
        | Awaited<ReturnType<typeof validateMediaPayload>>
        | undefined;
      let download:
        | {
            sniffBuffer: Buffer;
          }
        | undefined;

      if (message.sourceResolver === 'activitypods-file') {
        scratchDir = await createWorkerScratchDir('fetch');
        const trustedResolution = await tryResolveTrustedActivityPodsSource(message, scratchDir);
        if (trustedResolution) {
          trustedPodSourceUsed = true;
          download = trustedResolution.download;
          validatedMedia = trustedResolution.validatedMedia;
          resolvedSourceUrl = trustedResolution.sourceUrl;
        }
      }

      if (!download || !validatedMedia) {
        const safeUrl = await assertSafeRemoteUrl(message.sourceUrl);
        await refuseBlockedMediaHost(safeUrl);
        const urlSignals = await runSafetyAdapters(safetyAdapters, { visibility: message.visibility === 'public' ? 'public' : 'private', url: safeUrl.toString() });
        const res = await fetchMediaResponseOnce(() => fetchWithValidatedRedirects(safeUrl, {
          timeoutMs: config.requestTimeoutMs,
          maxRedirects: 4
        }));

        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new NonRetryableMediaPipelineError({
            code: 'FETCH_REJECTED',
            message: `Fetch failed: ${res.status}`,
            statusCode: res.status
          });
        }

        const contentLength = parseContentLength(res.headers.get('content-length'));
        if (contentLength !== undefined && contentLength > config.maxDownloadBytes) {
          throw new NonRetryableMediaPipelineError({
            code: 'FETCH_CONTENT_LENGTH_EXCEEDED',
            message: 'Remote media exceeds configured maximum before download'
          });
        }

        if (!scratchDir) {
          scratchDir = await createWorkerScratchDir('fetch');
        }
        const spoolPath = path.join(scratchDir, 'source.bin');
        download = await readBodyToTempFile(res, {
          destinationPath: spoolPath,
          maxBytes: config.maxDownloadBytes,
          sniffBytes: config.mediaSniffBytes
        });

        const declaredMimeType = res.headers.get('content-type') || 'application/octet-stream';
        validatedMedia = await validateMediaPayload({
          buffer: download.sniffBuffer,
          declaredMimeType
        });
        resolvedSourceUrl = safeUrl.toString();
        serializedSignals = serializeSafetySignals(urlSignals, config.maxSignalPayloadBytes);
      }

      // Remember the original bytes' hash for this source (takedowns may name
      // it; ours and remote media alike) and stop here if those bytes are
      // taken down, before any processing.
      if (message.sourceUrl) {
        const originSha256 = await sha256File(path.join(scratchDir!, 'source.bin'));
        const remote = await remoteMediaCache();
        await remote.noteOrigin(message.sourceUrl, originSha256);
        if (await remote.isBlocked(message.sourceUrl, originSha256)) {
          throw new NonRetryableMediaPipelineError({
            code: 'MEDIA_TAKEN_DOWN',
            message: 'Media was taken down'
          });
        }
      }

      const spoolPath = path.join(scratchDir!, 'source.bin');

      const visibility = normalizeVisibility(message.visibility);
      const fromPod = message.sourceResolver === 'activitypods-file' && trustedPodSourceUsed;
      if (visibility === 'private' && !fromPod) {
        throw new NonRetryableMediaPipelineError({
          code: 'PRIVATE_SOURCE_NOT_FROM_POD',
          message: 'Private media must be read through the pod\'s trusted source resolver'
        });
      }

      // Hand-off to the process worker. Private sources never go through the
      // public bucket: they use the private store when one is configured, and
      // otherwise the process worker re-reads them from the pod.
      const refetchFromPod = visibility === 'private' && !privateStoreEnabled();

      // Our own users' animated GIFs with no transparency are published as a
      // short silent video (presentation "gif"). Remote GIFs keep the image
      // path: the remote post names them as images. So does private media
      // with no private store, which the pod keeps serving as uploaded.
      const gifAsVideo = validatedMedia.kind === 'image'
        && !isRemoteOwner(message.ownerId)
        && !refetchFromPod
        && (await inspectGif(spoolPath, validatedMedia.mimeType)).publishAs === 'video';
      // Audio goes to the ffmpeg workers with video.
      const targetStream = validatedMedia.kind === 'image' && !gifAsVideo
        ? MediaStreams.PROCESS_IMAGE
        : MediaStreams.PROCESS_VIDEO;
      if (!refetchFromPod) {
        transientObjectKey = (await uploadTransientToFilebase({
          filePath: spoolPath,
          contentType: validatedMedia.mimeType,
          traceId: message.traceId,
          private: visibility === 'private'
        })).key;
      }

      await enqueue(targetStream, {
        visibility,
        refetchFromPod: refetchFromPod ? 'true' : 'false',
        traceId: message.traceId,
        ownerId: message.ownerId,
        alt: message.alt || '',
        contentWarning: message.contentWarning || '',
        isSensitive: message.isSensitive || 'false',
        sourceUrl: resolvedSourceUrl,
        sourceResolver: message.sourceResolver || '',
        mimeType: validatedMedia.mimeType,
        presentation: gifAsVideo ? 'gif' : '',
        onlyIfWanted: message.onlyIfWanted || '',
        sourceObjectKey: transientObjectKey || '',
        signals: serializedSignals
      });
    } catch (error) {
      if (transientObjectKey) {
        await deleteTransientObject(transientObjectKey, message.traceId);
      }
      // A remote source that failed for good is not fetched again on every view.
      if (isRemoteOwner(message.ownerId) && message.sourceUrl) {
        const originWaitSeconds = error instanceof MediaPipelineError && error.retryNotBeforeMs !== undefined
          ? Math.ceil(Math.max(0, error.retryNotBeforeMs - Date.now()) / 1000) : 0;
        if (!isLikelyTransientError(error) || !canScheduleRetry(message)) {
          await remoteMediaCache()
            .then(cache => cache.markFailed(message.sourceUrl!, Math.max(config.remoteMediaFailureTtlSeconds, originWaitSeconds)))
            .catch(() => undefined);
        } else if (originWaitSeconds > 0) {
          // Keep the existing source claim through the accepted origin floor,
          // scheduler jitter (<=60s) and ordinary ten-minute fetch lease. The
          // durable retry does not consult this claim; it is for new view dedupe.
          await remoteMediaCache().then(cache => cache.deferFetch(message.sourceUrl!, originWaitSeconds + 660))
            .catch(() => undefined);
        }
      }
      throw error;
    } finally {
      await cleanupWorkerScratchDir(scratchDir);
    }
  }
});

// Every remote connection re-checks the address it dials (DNS rebinding) and
// stops reading past the download cap.
const remoteDispatcher = createRemoteFetchDispatcher({
  connectTimeoutMs: config.requestTimeoutMs,
  headersTimeoutMs: config.requestTimeoutMs,
  bodyTimeoutMs: config.requestTimeoutMs,
  maxResponseBytes: config.maxDownloadBytes
});

async function fetchWithValidatedRedirects(
  initialUrl: URL,
  options: { timeoutMs: number; maxRedirects: number }
): Promise<FetchResponse> {
  let currentUrl = initialUrl;

  for (let redirectCount = 0; redirectCount <= options.maxRedirects; redirectCount += 1) {
    const response = await fetch(currentUrl, {
      headers: { 'user-agent': 'media-pipeline-sidecar/1.0' },
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs),
      dispatcher: remoteDispatcher
    });

    if (!isRedirectStatus(response.status)) {
      return response;
    }

    // Release the redirect's connection before following it.
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (!location) {
      throw new Error('Redirect response missing location header');
    }

    if (redirectCount >= options.maxRedirects) {
      throw new Error('Too many redirects while fetching media');
    }

    const nextUrl = new URL(location, currentUrl);
    if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') {
      throw new Error('Refusing insecure redirect downgrade from https to non-https');
    }

    currentUrl = await assertSafeRemoteUrl(nextUrl.toString());
    await refuseBlockedMediaHost(currentUrl);
  }

  throw new Error('Unexpected redirect handling failure');
}

/** The provider's server blocks (from the sidecar): no media is fetched from a suspended server. */
async function refuseBlockedMediaHost(url: URL): Promise<void> {
  if (await mediaFederationBlocks().rejectsMediaFrom(url.hostname)) {
    throw new NonRetryableMediaPipelineError({
      code: 'FETCH_SOURCE_BLOCKED',
      message: 'Remote media server is blocked by this provider'
    });
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}





async function deleteTransientObject(key: string, traceId: string | undefined): Promise<void> {
  try {
    await deleteFromFilebase(key);
  } catch (error) {
    logger.warn({
      traceId: traceId || null,
      key,
      error: error instanceof Error ? error.message : String(error)
    }, 'fetch-worker-transient-cleanup-failed');
  }
}
