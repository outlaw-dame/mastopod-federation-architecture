import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { fetch } from 'undici';
import { config } from '../config/config';
import { validateMediaPayload } from './mimeValidation';
import { logger } from '../logger';
import { NonRetryableMediaPipelineError, RetryableMediaPipelineError, isLikelyTransientError } from '../utils/errorHandling';
import { retryAsync } from '../utils/retry';

export type FetchResponse = Awaited<ReturnType<typeof fetch>>;

/**
 * Pulls a pod upload's bytes through the pod's internal resolve-source
 * endpoint (bearer-authenticated, never through the public file URL).
 *
 * Private uploads are no longer anonymously readable on the pod, so this is
 * the only way the pipeline can read them. Process workers also use it to
 * re-read a private source when no private store is configured, so the raw
 * upload is never handed off through the public bucket.
 */
export async function tryResolveTrustedActivityPodsSource(
  message: Record<string, string>,
  scratchDir: string,
): Promise<{
  sourceUrl: string;
  download: { sniffBuffer: Buffer };
  validatedMedia: Awaited<ReturnType<typeof validateMediaPayload>>;
} | null> {
  const endpointUrl = buildTrustedMediaSourceEndpointUrl();
  if (!endpointUrl) {
    return null;
  }

  const sourceUrl = normalizeSourceUrl(message.sourceUrl);
  const requestBody = JSON.stringify({ sourceUrl });

  try {
    const response = await retryAsync(async () => {
      const nextResponse = await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.activityPodsMediaSourceToken}`
        },
        body: requestBody,
        redirect: 'manual',
        // The body counts too: the largest file has time to arrive at 1 MB a second.
        signal: AbortSignal.timeout(config.requestTimeoutMs + Math.ceil(config.maxDownloadBytes / 1000))
      });

      if (nextResponse.status === 429 || nextResponse.status >= 500) {
        throw new RetryableMediaPipelineError({
          code: 'TRUSTED_SOURCE_TRANSIENT_FAILURE',
          message: `Trusted media source resolver failed with HTTP ${nextResponse.status}`,
          statusCode: nextResponse.status
        });
      }

      return nextResponse;
    }, {
      retries: 3,
      baseDelayMs: 400,
      maxDelayMs: 4000,
      shouldRetry: isLikelyTransientError
    });

    if ([404, 415, 422, 501].includes(response.status)) {
      logger.warn({
        sourceUrl,
        statusCode: response.status
      }, 'fetch-worker-trusted-source-fallback');
      return null;
    }

    if (!response.ok) {
      throw new NonRetryableMediaPipelineError({
        code: 'TRUSTED_SOURCE_REJECTED',
        message: `Trusted media source resolver failed with HTTP ${response.status}`,
        statusCode: response.status
      });
    }

    const contentLength = parseContentLength(response.headers.get('content-length'));
    if (contentLength !== undefined && contentLength > config.maxDownloadBytes) {
      throw new NonRetryableMediaPipelineError({
        code: 'TRUSTED_SOURCE_CONTENT_LENGTH_EXCEEDED',
        message: 'Trusted media source exceeds configured maximum before download'
      });
    }

    const spoolPath = path.join(scratchDir, 'source.bin');
    const download = await readBodyToTempFile(response, {
      destinationPath: spoolPath,
      maxBytes: config.maxDownloadBytes,
      sniffBytes: config.mediaSniffBytes
    });
    const declaredMimeType = response.headers.get('content-type') || 'application/octet-stream';
    const validatedMedia = await validateMediaPayload({
      buffer: download.sniffBuffer,
      declaredMimeType
    });

    return {
      sourceUrl,
      download,
      validatedMedia
    };
  } catch (error) {
    if (isLikelyTransientError(error)) {
      throw error;
    }

    if (
      error instanceof NonRetryableMediaPipelineError &&
      error.statusCode !== undefined &&
      [404, 415, 422, 501].includes(error.statusCode)
    ) {
      logger.warn({
        sourceUrl,
        statusCode: error.statusCode,
        error: error.message
      }, 'fetch-worker-trusted-source-fallback');
      return null;
    }

    throw error;
  }
}


export function parseContentLength(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function buildTrustedMediaSourceEndpointUrl(): string | null {
  if (!config.activityPodsMediaSourceBaseUrl || !config.activityPodsMediaSourceToken) {
    return null;
  }

  return new URL(
    config.activityPodsMediaSourcePath,
    config.activityPodsMediaSourceBaseUrl,
  ).toString();
}

export function normalizeSourceUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  if (parsed.username || parsed.password) {
    throw new Error('Userinfo is not permitted in media URLs');
  }
  return parsed.toString();
}

export async function readBodyToTempFile(
  response: FetchResponse,
  options: { destinationPath: string; maxBytes: number; sniffBytes: number }
): Promise<{ sniffBuffer: Buffer }> {
  const body = response.body;
  if (!body) {
    throw new Error('Remote response had no body');
  }

  const writer = createWriteStream(options.destinationPath, { flags: 'w' });
  const sniffChunks: Buffer[] = [];
  let sniffCollected = 0;
  let total = 0;

  if (typeof body.getReader !== 'function') {
    const fallback = Buffer.from(await response.arrayBuffer());
    if (fallback.byteLength > options.maxBytes) {
      throw new Error('Downloaded media exceeds configured maximum');
    }

    writer.end(fallback);
    await once(writer, 'finish');

    return {
      sniffBuffer: fallback.subarray(0, Math.min(fallback.byteLength, options.sniffBytes))
    };
  }

  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > options.maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Best-effort cancellation to stop upstream transfer.
        }
        throw new Error('Downloaded media exceeds configured maximum');
      }

      if (sniffCollected < options.sniffBytes) {
        const remaining = options.sniffBytes - sniffCollected;
        const slice = chunk.subarray(0, Math.min(chunk.byteLength, remaining));
        sniffChunks.push(slice);
        sniffCollected += slice.byteLength;
      }

      if (!writer.write(chunk)) {
        await once(writer, 'drain');
      }
    }

    writer.end();
    await once(writer, 'finish');
  } catch (error) {
    writer.destroy();
    throw error;
  }

  return {
    sniffBuffer: Buffer.concat(sniffChunks, sniffCollected)
  };
}
