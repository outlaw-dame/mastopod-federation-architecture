import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type RedisClientType } from 'redis';

/**
 * Runs the real media pipeline for the end-to-end test: the ingress server and
 * the workers as separate processes, exactly as deployed, against a real
 * Redis or Valkey (E2E_REDIS_URL, default database 14 on 127.0.0.1), with
 * the file object store.
 *
 * A fixture server on 127.0.0.1 plays three outside parties:
 *  - the pod's internal resolve-source endpoint (bearer token),
 *  - remote servers, reached through `<name>.e2e.test` host names that the
 *    SSRF guard resolves to 127.0.0.1 only under NODE_ENV=test with
 *    MEDIA_SSRF_TEST_LOOPBACK=true,
 *  - OpenSearch's _bulk endpoint and the CDN purge hook, which it records.
 */

const SIDECAR_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export interface FixtureFile {
  body: Buffer;
  contentType: string;
}

export interface FixtureState {
  podFiles: Map<string, FixtureFile>;
  remoteFiles: Map<string, FixtureFile>;
  remoteHits: Map<string, number>;
  bulkRequests: string[];
  /** Newest version indexed per asset: the stub keeps writes as OpenSearch's external_gte does. */
  indexVersions: Map<string, number>;
  purgeRequests: unknown[];
  openSearchStatus: number;
}

export interface PipelineHarness {
  baseUrl: string;
  fixtureUrl: string;
  fixturePort: number;
  token: string;
  env: NodeJS.ProcessEnv;
  state: FixtureState;
  redis: RedisClientType;
  dataDir: string;
  startWorkers(): Promise<void>;
  stopWorkers(): Promise<void>;
  stop(): Promise<void>;
  logs(): string;
}

export const SECRETS = {
  token: 'e2e-internal-token-0123456789abcdef',
  podToken: 'e2e-pod-source-token-0123456789abcdef',
  proxy: 'e2e-proxy-secret-0123456789abcdef0123',
  signing: 'e2e-signing-secret-0123456789abcdef012',
  privateName: 'e2e-private-name-secret-0123456789abcd'
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function startFixtureServer(state: FixtureState): Promise<{ server: Server; port: number }> {
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url || '/', 'http://fixture');
    const body = await readBody(request);
    if (request.method === 'POST' && url.pathname === '/api/internal/media-pipeline/resolve-source') {
      if (request.headers.authorization !== `Bearer ${SECRETS.podToken}`) {
        response.writeHead(401).end();
        return;
      }
      const { sourceUrl } = JSON.parse(body.toString('utf-8')) as { sourceUrl: string };
      const file = state.podFiles.get(sourceUrl);
      if (!file) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': file.contentType, 'content-length': String(file.body.length) }).end(file.body);
      return;
    }
    if (request.method === 'POST' && url.pathname === '/_bulk') {
      state.bulkRequests.push(body.toString('utf-8'));
      if (state.openSearchStatus !== 200) {
        response.writeHead(state.openSearchStatus, { 'content-type': 'application/json' }).end('{"error":"unavailable"}');
        return;
      }
      const lines = body.toString('utf-8').trim().split('\n');
      const items: Array<{ index: { _id: string; status: number; error?: { reason: string } } }> = [];
      for (let i = 0; i < lines.length; i += 2) {
        const action = (JSON.parse(lines[i]!) as { index: { _id: string; version?: number } }).index;
        const current = state.indexVersions.get(action._id);
        const version = action.version ?? (current ?? 0) + 1;
        if (current !== undefined && action.version !== undefined && version < current) {
          items.push({ index: { _id: action._id, status: 409, error: { reason: 'version conflict' } } });
        } else {
          state.indexVersions.set(action._id, version);
          items.push({ index: { _id: action._id, status: 201 } });
        }
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ errors: items.some((item) => item.index.error), items }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/cdn/purge') {
      state.purgeRequests.push(JSON.parse(body.toString('utf-8') || '{}'));
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"success":true}');
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/remote/')) {
      const host = String(request.headers.host || '');
      const key = `${host.split(':')[0]}${url.pathname}`;
      state.remoteHits.set(key, (state.remoteHits.get(key) ?? 0) + 1);
      const file = state.remoteFiles.get(key);
      if (!file) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': file.contentType, 'content-length': String(file.body.length) }).end(file.body);
      return;
    }
    response.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: typeof address === 'object' && address ? address.port : 0 });
    });
  });
}

function spawnTsx(entry: string, env: NodeJS.ProcessEnv, sink: string[]): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: SIDECAR_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const collect = (chunk: Buffer) => {
    sink.push(chunk.toString('utf-8'));
    if (sink.length > 4000) sink.splice(0, sink.length - 4000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  return child;
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(timer);
}

export async function waitFor<T>(label: string, probe: () => Promise<T | null | undefined | false>, timeoutMs = 60_000, intervalMs = 200): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`);
}

/**
 * The test flushes its database, so it only takes one that is plainly its
 * own: on loopback, and a numbered database other than 0 (the default every
 * app uses). REDIS_URL is never used, since it names the app's database.
 */
export function assertTestOwnedRedis(url: string): void {
  const parsed = new URL(url);
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
    throw new Error(`E2E tests flush their Redis database; refusing non-local host ${parsed.hostname}`);
  }
  const db = parsed.pathname.replace(/^\//, '');
  if (!/^[1-9][0-9]*$/.test(db)) {
    throw new Error(`E2E tests flush their Redis database; E2E_REDIS_URL must name a database other than 0 (got "${url}")`);
  }
}

export async function startPipeline(extraEnv: NodeJS.ProcessEnv = {}): Promise<PipelineHarness> {
  const redisUrl = process.env.E2E_REDIS_URL || 'redis://127.0.0.1:6379/14';
  assertTestOwnedRedis(redisUrl);
  const redis = createClient({ url: redisUrl }) as RedisClientType;
  await redis.connect();
  await redis.flushDb();

  const state: FixtureState = {
    podFiles: new Map(),
    remoteFiles: new Map(),
    remoteHits: new Map(),
    bulkRequests: [],
    indexVersions: new Map(),
    purgeRequests: [],
    openSearchStatus: 200
  };
  const fixture = await startFixtureServer(state);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const fixtureUrl = `http://127.0.0.1:${fixture.port}`;
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-e2e-'));

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    // The minimized runtime deliberately does not ship npm fallback binaries.
    FFMPEG_PATH: process.env.FFMPEG_PATH,
    FFPROBE_PATH: process.env.FFPROBE_PATH,
    NODE_ENV: 'test',
    MEDIA_SSRF_TEST_LOOPBACK: 'true',
    LOG_LEVEL: process.env.E2E_LOG_LEVEL || 'warn',
    HOST: '127.0.0.1',
    PORT: String(port),
    INTERNAL_BEARER_TOKEN: SECRETS.token,
    REDIS_URL: redisUrl,
    MEDIA_DATA_DIR: dataDir,
    MEDIA_OBJECT_ROOT: path.join(dataDir, 'objects'),
    WORKER_SCRATCH_DIR: path.join(dataDir, 'scratch'),
    MEDIA_OBJECT_STORE_BACKEND: 'file',
    MEDIA_OBJECT_PUBLIC_BASE_URL: `${baseUrl}/media`,
    ASSET_STORE_BACKEND: 'redis',
    OPENSEARCH_URL: fixtureUrl,
    ACTIVITYPODS_MEDIA_SOURCE_BASE_URL: fixtureUrl,
    ACTIVITYPODS_MEDIA_SOURCE_TOKEN: SECRETS.podToken,
    MEDIA_PROXY_SECRET: SECRETS.proxy,
    MEDIA_PROXY_PUBLIC_BASE_URL: baseUrl,
    MEDIA_PRIVATE_STORE: 'local',
    MEDIA_PRIVATE_BASE_URL: `${baseUrl}/media`,
    MEDIA_URL_SIGNING_SECRET: SECRETS.signing,
    MEDIA_PRIVATE_NAME_SECRET: SECRETS.privateName,
    MEDIA_DEFAULT_VISIBILITY: 'private',
    CDN_PURGE_URL: `${fixtureUrl}/cdn/purge`,
    CDN_PURGE_TOKEN: 'e2e-purge-token',
    REQUEST_TIMEOUT_MS: '5000',
    REMOTE_MEDIA_WAIT_MS: '30000',
    REMOTE_MEDIA_EVICTION_INTERVAL_MS: '500',
    MEDIA_INDEX_RETRY_INTERVAL_MS: '500',
    WORKER_BLOCK_MS: '250',
    WORKER_RETRY_BASE_DELAY_MS: '100',
    WORKER_RETRY_MAX_DELAY_MS: '500',
    WORKER_MAX_SCHEDULED_RETRIES: '2',
    PENDING_MIN_IDLE_MS: '2000',
    VIDEO_PLAYBACK_RENDITION_WIDTHS: '240',
    VIDEO_PREVIEW_WIDTH: '160',
    VIDEO_THUMBNAIL_WIDTH: '96',
    VIDEO_POSTER_CAPTURE_OFFSET_SECONDS: '1',
    ...extraEnv
  };

  const logLines: string[] = [];
  const ingress = spawnTsx('src/server/queueIngress.ts', env, logLines);
  let workers: ChildProcess | null = null;

  const harness: PipelineHarness = {
    baseUrl,
    fixtureUrl,
    fixturePort: fixture.port,
    token: SECRETS.token,
    env,
    state,
    redis,
    dataDir,
    async startWorkers() {
      if (workers && workers.exitCode === null) return;
      workers = spawnTsx('src/workers/allWorkers.ts', env, logLines);
      // Every worker's consumer group exists once it has read once.
      await waitFor('worker consumer groups', async () => {
        const groups = await Promise.all(['media:ingest', 'media:fetch', 'media:finalize'].map(async (stream) => {
          try {
            const info = await redis.xInfoGroups(stream);
            return info.length > 0;
          } catch {
            return false;
          }
        }));
        return groups.every(Boolean);
      }, 60_000);
    },
    async stopWorkers() {
      await stopChild(workers);
      workers = null;
    },
    async stop() {
      await stopChild(workers);
      await stopChild(ingress);
      await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
      fixture.server.closeAllConnections();
      await redis.flushDb().catch(() => undefined);
      await redis.quit().catch(() => undefined);
      await fs.rm(dataDir, { recursive: true, force: true });
    },
    logs() {
      return logLines.join('');
    }
  };

  try {
    await waitFor('ingress /ready', async () => {
      if (ingress.exitCode !== null) throw new Error(`ingress exited with ${ingress.exitCode}\n${harness.logs()}`);
      const response = await fetch(`${baseUrl}/ready`).catch(() => null);
      if (!response?.ok) return false;
      return ((await response.json()) as { status: string }).status === 'ready';
    }, 60_000);
    await harness.startWorkers();
  } catch (error) {
    const logs = harness.logs();
    await harness.stop().catch(() => undefined);
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- pipeline logs ---\n${logs}`);
  }
  return harness;
}
