import type { IncomingMessage, ServerResponse } from 'node:http';
import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fetch, type BodyInit } from 'undici';
import { z } from 'zod';
import { config } from '../config/config';
import { logger } from '../logger';
import { NoSoundError, speechSamples } from '../processing/audio';
import { normalizeSourceUrl, tryResolveTrustedActivityPodsSource } from '../ingest/trustedPodSource';
import { MediaPipelineError } from '../utils/errorHandling';
import { cleanupWorkerScratchDir, createWorkerScratchDir } from '../utils/tempFiles';
import { isInternalBearerAuthorized } from './internalBlobs';
import { spoolRequestBody } from './spoolBody';

/**
 * Captions for a Pod's own video or sound, made by the captions service (captions-sidecar/):
 *
 *   POST /internal/captions       { sourceUrl, language? }  -> 202 { id, status, progress, language, vtt }
 *   GET  /internal/captions/<id>                            -> 200, the same
 *
 * The pipeline reads the file through the Pod's internal route and hands over only the sound, as 16 kHz samples. The
 * author sees the captions before anyone else does: nothing is stored or published here.
 *
 * Bearer-authenticated with INTERNAL_BEARER_TOKEN; never exposed publicly. Off without CAPTIONS_SERVICE_URL.
 */
const JOB_PATH = /^\/internal\/captions\/([0-9a-f-]{36})$/;
const requestSchema = z.object({ sourceUrl: z.string().min(1).max(2048), language: z.string().max(35).nullish() });
const jobSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(['waiting', 'working', 'done', 'failed']),
  progress: z.number().min(0).max(1),
  language: z.string().max(35).nullable(),
  vtt: z.string().max(4_000_000).nullable()
});

function writeJson(response: ServerResponse, status: number, payload: unknown): true {
  if (response.headersSent || response.destroyed) return true;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(payload));
  return true;
}

type Init = NonNullable<Parameters<typeof fetch>[1]>;

/** The service's answer for the Pod, or the status that says what went wrong. */
async function ask(response: ServerResponse, address: string, init: Init, timeoutMs: number): Promise<true> {
  const answer = await fetch(new URL(address, config.captionsServiceUrl), {
    ...init, headers: { authorization: `Bearer ${config.captionsServiceToken}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs)
  });
  const body: unknown = await answer.json().catch(() => null);
  if (answer.ok) return writeJson(response, answer.status, jobSchema.parse(body));
  if (answer.status === 404) return writeJson(response, 404, { error: 'not-found' });
  if (answer.status === 400) return writeJson(response, 422, { error: 'no-sound' });
  if (answer.status === 413) return writeJson(response, 422, { error: 'too-long' });
  logger.warn({ status: answer.status }, 'captions-service-refused');
  return writeJson(response, 503, { error: answer.status === 503 ? 'busy' : 'captions-unavailable' });
}

export async function handleCaptions(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
  const url = new URL(request.url || '/', 'http://media-pipeline.local');
  if (url.pathname !== '/internal/captions' && !url.pathname.startsWith('/internal/captions/')) return false;
  if (!isInternalBearerAuthorized(request.headers.authorization)) return writeJson(response, 401, { error: 'unauthorized' });
  if (!config.captionsServiceUrl || !config.captionsServiceToken) return writeJson(response, 501, { error: 'captions-off' });
  try {
    const id = JOB_PATH.exec(url.pathname)?.[1];
    if (id && request.method === 'GET') return await ask(response, `/v1/captions/${id}`, {}, 15_000);
    if (url.pathname !== '/internal/captions') return writeJson(response, 404, { error: 'not-found' });
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      return writeJson(response, 405, { error: 'method-not-allowed' });
    }
    return await startCaptions(request, response);
  } catch (error) {
    logger.error({ error: error instanceof Error ? error.message : String(error) }, 'captions-request-failed');
    return writeJson(response, 503, { error: 'captions-unavailable' });
  }
}

async function startCaptions(request: IncomingMessage, response: ServerResponse): Promise<true> {
  const dir = await createWorkerScratchDir('captions');
  try {
    const body = await spoolRequestBody(request, path.join(dir, 'request.json'), 8_192);
    let wanted: z.infer<typeof requestSchema>;
    let sourceUrl: string;
    try {
      wanted = requestSchema.parse(body ? JSON.parse(await readFile(body.path, 'utf8')) : null);
      sourceUrl = normalizeSourceUrl(wanted.sourceUrl);
    } catch {
      return writeJson(response, 400, { error: 'sourceUrl is required' });
    }
    if (!(await tryResolveTrustedActivityPodsSource({ sourceUrl }, dir))) return writeJson(response, 404, { error: 'not-found' });
    const samples = path.join(dir, 'speech.pcm');
    await speechSamples(path.join(dir, 'source.bin'), samples);
    const language = wanted.language ? `?language=${encodeURIComponent(wanted.language)}` : '';
    // Node's own Blob, which fetch sends from the disk as it goes; its types and fetch's come from two packages.
    const speech = (await openAsBlob(samples)) as unknown as BodyInit;
    return await ask(response, `/v1/captions${language}`, { method: 'POST', body: speech }, 120_000);
  } catch (error) {
    if (error instanceof NoSoundError) return writeJson(response, 422, { error: 'no-sound' });
    // A file the pipeline doesn't take, as opposed to a Pod that can't answer.
    if (error instanceof MediaPipelineError && !error.retryable && error.statusCode === undefined) return writeJson(response, 422, { error: 'unsupported-media-type' });
    throw error;
  } finally {
    await cleanupWorkerScratchDir(dir).catch((error: unknown) => {
      logger.warn({ dir, error: error instanceof Error ? error.message : String(error) }, 'captions-scratch-cleanup-failed');
    });
  }
}
