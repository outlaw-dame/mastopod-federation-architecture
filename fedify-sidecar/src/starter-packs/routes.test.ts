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

describe('POST /internal/starter-packs/originals', () => {
  const ask = async (getOriginals: (() => { lookup: (ids: readonly string[]) => Promise<{ originals: Map<string, string>; copies: Map<string, string>; members: Map<string, string>; unknown: string[] }> } | null) | undefined, payload: object, token = TOKEN) => {
    const instance = Fastify();
    registerRemoteStarterPackRoute(instance, { sidecarToken: TOKEN, getReader: () => null, ...(getOriginals ? { getOriginals } : {}) });
    return instance.inject({ method: 'POST', url: '/internal/starter-packs/originals', headers: { authorization: `Bearer ${token}` }, payload });
  };
  const known = () => ({ lookup: async (ids: readonly string[]) => ({ originals: new Map(ids.filter((id) => id === 'did:plc:copy').map((id) => [id, 'https://masto.example/users/bob'])), copies: new Map(), members: new Map([['did:plc:copy', 'https://masto.example/users/bob']]), unknown: [] }) });

  it('names the original of each copy, with the sidecar token only', async () => {
    expect((await ask(known, { accounts: ['did:plc:copy'] }, 'wrong')).statusCode).toBe(401);
    const answer = await ask(known, { accounts: ['did:plc:copy', 'did:plc:other'] });
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toEqual({ originals: { 'did:plc:copy': 'https://masto.example/users/bob' }, copies: {}, members: { 'did:plc:copy': 'https://masto.example/users/bob' }, unknown: [] });
  });

  it('refuses a malformed list, and says so when it cannot look now', async () => {
    for (const accounts of [undefined, [], [1], Array.from({ length: 51 }, () => 'did:plc:copy')]) {
      expect((await ask(known, { accounts })).statusCode).toBe(400);
    }
    expect((await ask(undefined, { accounts: ['did:plc:copy'] })).statusCode).toBe(503);
    expect((await ask(() => ({ lookup: async () => { throw new Error('redis'); } }), { accounts: ['did:plc:copy'] })).statusCode).toBe(503);
  });
});
