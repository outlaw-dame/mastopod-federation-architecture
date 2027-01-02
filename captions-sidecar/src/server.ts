/**
 * Captions service, for the media pipeline alone (private network, bearer token):
 *
 *   POST /v1/captions?language=pt   body: 16 kHz mono 16-bit samples   -> 202 {id, status, …}
 *   GET  /v1/captions/{id}                                             -> 200 {id, status, progress, language, model, vtt}
 *   GET  /health
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import type { Jobs } from './jobs.ts';
import { knownLanguage } from './speech.ts';

const BYTES_PER_SECOND = 32_000;

export interface Settings {
  token: string;
  maxSeconds: number;
}

class TooLong extends Error {}

const hash = (value: string) => createHash('sha256').update(value).digest();
const allowed = (request: IncomingMessage, token: string) => timingSafeEqual(hash(request.headers.authorization ?? ''), hash(`Bearer ${token}`));

function answer(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(body));
}

export async function makeServer(jobs: Jobs, settings: Settings): Promise<Server> {
  if (settings.token.length < 16) throw new Error('CAPTIONS_TOKEN must hold at least 16 characters');
  const folder = await mkdtemp(path.join(tmpdir(), 'captions-'));

  async function take(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    if (jobs.full) return answer(response, 503, { error: 'busy' }, { 'retry-after': '60', connection: 'close' });
    const file = path.join(folder, randomUUID());
    let size = 0;
    const most = settings.maxSeconds * BYTES_PER_SECOND;
    const counted = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        done(size > most ? new TooLong() : null, chunk);
      },
    });
    try {
      await pipeline(request, counted, createWriteStream(file, { mode: 0o600 }));
      if (size < BYTES_PER_SECOND / 10) {
        await rm(file, { force: true });
        return answer(response, 400, { error: 'no_audio' });
      }
      // The line may have filled up while this clip came in.
      if (jobs.full) {
        await rm(file, { force: true });
        return answer(response, 503, { error: 'busy' }, { 'retry-after': '60' });
      }
      answer(response, 202, jobs.add(file, size / BYTES_PER_SECOND, knownLanguage(url.searchParams.get('language'))));
    } catch (error) {
      await rm(file, { force: true });
      if (response.headersSent || response.destroyed) return;
      if (error instanceof TooLong) answer(response, 413, { error: 'too_long' }, { connection: 'close' });
      else throw error;
    }
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://captions');
    const handle = async () => {
      if (request.method === 'GET' && url.pathname === '/health') return answer(response, 200, { status: 'ok' });
      if (!allowed(request, settings.token)) return answer(response, 401, { error: 'unauthorized' }, { connection: 'close' });
      if (request.method === 'POST' && url.pathname === '/v1/captions') return take(request, response, url);
      const id = request.method === 'GET' ? /^\/v1\/captions\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1] : undefined;
      const job = id ? jobs.get(id) : null;
      return job ? answer(response, 200, job) : answer(response, 404, { error: 'not_found' });
    };
    handle().catch((error: unknown) => {
      console.error(JSON.stringify({ msg: 'request failed', error: String(error) }));
      if (!response.headersSent && !response.destroyed) answer(response, 500, { error: 'failed' });
    });
  });
  server.requestTimeout = 10 * 60_000;
  server.on('close', () => void rm(folder, { recursive: true, force: true }));
  return server;
}
