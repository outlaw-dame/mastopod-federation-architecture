import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { PackOptOutObserver, packLeftNotifier, ReferenceListOptOut, registerReferenceListOptOutRoute } from './ReferenceListOptOut.js';

const ME = 'did:plc:memberaaaaaaaaaaaaaaaaaa';
const CREATOR = 'did:plc:creatoraaaaaaaaaaaaaaaaa';
const PACK = `at://${CREATOR}/app.bsky.graph.starterpack/3kpack`;
const LIST = `at://${CREATOR}/app.bsky.graph.list/3klist`;
const WEB_ID = 'https://pod.example/alice';

function setup(overrides: { existing?: string[]; binding?: object | null; list?: unknown; read?: object; otherPages?: number } = {}) {
  const commit = vi.fn(async (_ops: any[], _options: unknown) => ({}));
  const noted = vi.fn(async () => undefined);
  const binding = overrides.binding === undefined
    ? { atprotoDid: ME, atprotoManaged: true, atprotoSource: 'local', status: 'active', canonicalAccountId: 'acct' }
    : overrides.binding;
  const optOut = new ReferenceListOptOut({
    identityRepo: { getByWebId: async () => binding, getByActivityPubActorUri: async () => null } as never,
    commitWriter: { commit } as never,
    podRepo: {
      listRecords: async ({ cursor }: { cursor?: string }) => (Number(cursor ?? 1) > (overrides.otherPages ?? 1)
        ? { records: (overrides.existing ?? []).map((rkey) => ({ uri: `at://${ME}/app.bsky.graph.referencelistoptout/${rkey}`, cid: 'c', value: { subject: LIST } })) }
        : { records: [{ uri: `at://${ME}/app.bsky.graph.referencelistoptout/other`, cid: 'c', value: { subject: 'at://else' } }], cursor: String(Number(cursor ?? 1) + 1) }),
    } as never,
    fetchProvenRecord: async () => (overrides.read ?? { status: 'found', record: { list: overrides.list ?? LIST } }) as never,
    noted,
  });
  return { optOut, commit, noted };
}

describe('leaving a Bluesky starter pack', () => {
  it('writes the public opt-out Bluesky reads, once', async () => {
    const { optOut, commit, noted } = setup();
    expect(await optOut.set(WEB_ID, PACK, true)).toEqual({ state: 'left' });
    const ops = commit.mock.calls[0]![0];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ did: ME, opType: 'create', collection: 'app.bsky.graph.referencelistoptout', record: { $type: 'app.bsky.graph.referencelistoptout', subject: LIST } });
    expect(ops[0].rkey).toMatch(/^[234567a-z]{13}$/);
    expect(noted).toHaveBeenCalledWith({ uri: PACK, listUri: LIST }, ME, true);

    const again = setup({ existing: ['mine'] });
    expect(await again.optOut.set(WEB_ID, PACK, true)).toEqual({ state: 'left' });
    expect(again.commit).not.toHaveBeenCalled();
  });

  it('takes every opt-out from that list away on coming back, and no other', async () => {
    const { optOut, commit } = setup({ existing: ['a', 'b'] });
    expect(await optOut.set(WEB_ID, PACK, false)).toEqual({ state: 'back' });
    expect(commit.mock.calls[0]![0].map((op: any) => [op.opType, op.rkey, op.record])).toEqual([['delete', 'a', null], ['delete', 'b', null]]);
  });

  it('finds an opt-out behind a long list of others, and never says back when the list does not end', async () => {
    const long = setup({ existing: ['a'], otherPages: 30 });
    expect(await long.optOut.set(WEB_ID, PACK, false)).toEqual({ state: 'back' });
    expect(long.commit).toHaveBeenCalledTimes(1);
    const endless = setup({ otherPages: Infinity });
    await expect(endless.optOut.set(WEB_ID, PACK, false)).rejects.toThrow(/could not all be read/);
    expect(endless.noted).not.toHaveBeenCalled();
  });

  it('writes nothing for an account without a repo here, a pack that is gone, or a list in another repo', async () => {
    for (const [options, state] of [
      [{ binding: null }, 'skipped'],
      [{ binding: { atprotoDid: ME, atprotoSource: 'external', status: 'active' } }, 'skipped'],
      [{ read: { status: 'absent' } }, 'absent'],
      [{ list: `at://${ME}/app.bsky.graph.list/3k` }, 'absent'],
    ] as const) {
      const { optOut, commit } = setup(options);
      expect((await optOut.set(WEB_ID, PACK, true)).state).toBe(state);
      expect(commit).not.toHaveBeenCalled();
    }
    await expect(setup({ read: { status: 'failed', reason: 'timeout' } }).optOut.set(WEB_ID, PACK, true)).rejects.toThrow('timeout');
  });

  it('is asked with the sidecar token only', async () => {
    const app = Fastify();
    const set = vi.fn(async () => ({ state: 'left' as const }));
    registerReferenceListOptOutRoute(app, { sidecarToken: 'secret', getOptOut: () => ({ set }) });
    const put = (payload: object, token = 'secret') => app.inject({
      method: 'PUT', url: '/internal/starter-packs/atproto/membership', headers: { authorization: `Bearer ${token}` }, payload,
    });
    expect((await put({ webId: WEB_ID, packUri: PACK, left: true }, 'wrong')).statusCode).toBe(401);
    expect((await put({ webId: WEB_ID, packUri: LIST, left: true })).statusCode).toBe(400);
    expect((await put({ webId: WEB_ID, packUri: PACK })).statusCode).toBe(400);
    expect((await put({ webId: WEB_ID, packUri: PACK, left: true })).json()).toEqual({ state: 'left' });
    set.mockRejectedValueOnce(new Error('down'));
    expect((await put({ webId: WEB_ID, packUri: PACK, left: true })).statusCode).toBe(503);
    await app.close();
  });
});

describe('someone leaving one of our packs on Bluesky', () => {
  const commit = (overrides: object = {}) => ({ did: ME, operation: 'create', collection: 'app.bsky.graph.referencelistoptout', record: { subject: LIST }, ...overrides });

  it('tells the Pod which pack, trying again when it is down', async () => {
    const tellPod = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('down'));
    const observer = new PackOptOutObserver({
      getSync: () => ({ packOfList: async (uri: string) => (uri === LIST ? { packUri: 'https://pod.example/packs/1', curatorWebId: WEB_ID } : null) }),
      tellPod,
      retryDelayMs: 0,
    });
    await observer.observe(commit());
    expect(tellPod).toHaveBeenCalledTimes(2);
    expect(tellPod).toHaveBeenLastCalledWith({ packUri: 'https://pod.example/packs/1', curatorWebId: WEB_ID, memberDid: ME });
    tellPod.mockClear();
    for (const other of [{ operation: 'delete' }, { collection: 'app.bsky.feed.post' }, { record: { subject: PACK } }, { record: { subject: LIST.replace('3klist', 'else') } }, { record: null }]) {
      await observer.observe(commit(other));
    }
    expect(tellPod).not.toHaveBeenCalled();
  });

  it('sends the notice with the internal token', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}'));
    await packLeftNotifier('https://pod.example', 't', fetchImpl as never)({ curatorWebId: WEB_ID, packUri: 'https://pod.example/p', memberDid: ME });
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://pod.example/api/internal/starter-packs/left');
    expect(init.headers).toMatchObject({ authorization: 'Bearer t' });
    expect(() => packLeftNotifier('http://pod.example', 't')).toThrow();
  });
});
