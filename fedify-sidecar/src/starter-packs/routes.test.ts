import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { RemotePackUnavailableError } from './RemoteStarterPackReader.js';
import { registerRemoteStarterPackRoute } from './routes.js';

const TOKEN = 'sidecar-token-for-tests';

async function app(read: (uri: string) => Promise<unknown>, available = true) {
  const instance = Fastify();
  registerRemoteStarterPackRoute(instance, {
    sidecarToken: TOKEN,
    getReader: () => (available ? { read: read as never } : null),
  });
  await instance.ready();
  return instance;
}

const get = (instance: Awaited<ReturnType<typeof app>>, query: string, token = TOKEN) =>
  instance.inject({ method: 'GET', url: `/internal/starter-packs/remote${query}`, headers: { authorization: `Bearer ${token}` } });

describe('GET /internal/starter-packs/remote', () => {
  it('answers what the reader found, and only with the sidecar token', async () => {
    const instance = await app(async () => ({ state: 'absent' }));
    expect((await get(instance, '?uri=https://masto.example/collections/1', 'wrong')).statusCode).toBe(401);
    expect((await get(instance, '')).statusCode).toBe(400);
    const ok = await get(instance, '?uri=https://masto.example/collections/1');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ state: 'absent' });
  });

  it('answers 503 when the origin cannot be read now, or the reader is not ready', async () => {
    const down = await app(async () => { throw new RemotePackUnavailableError('timeout'); });
    expect((await get(down, '?uri=https://masto.example/collections/1')).json()).toEqual({ error: 'unavailable', retryable: true });
    const notReady = await app(async () => ({ state: 'absent' }), false);
    expect((await get(notReady, '?uri=https://masto.example/collections/1')).statusCode).toBe(503);
  });
});
