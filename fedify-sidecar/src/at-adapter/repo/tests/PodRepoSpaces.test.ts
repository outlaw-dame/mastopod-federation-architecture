import { describe, expect, it, vi } from 'vitest';
import { HttpPodRepoClient, PodRepoError } from '../PodRepoClient.js';
import { parsePodRepoShardMap } from '../PodRepoShardMap.js';

const DID = 'did:plc:clienttestaaaaaaaaaaaaaa';
const SPACE = 'at:space/did:plc:zyxwvutsrqponmlkjihgfedc/com.example.group/self';

function client(fetchImpl: typeof fetch) {
  return new HttpPodRepoClient({
    shardMap: parsePodRepoShardMap(JSON.stringify({ 0: { vshards: '00-ff', url: 'http://atproto-repo:3100' } })),
    token: 'client-test-token-value',
    backoffBaseMs: 1,
    backoffMaxMs: 2,
    fetchImpl,
  });
}

const okJson = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('PodRepoClient: spaces', () => {
  it('sends a space write once when the shard may have received it', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('socket hang up');
    });
    await expect(client(fetchImpl as never).spaceCall(DID, 'spaceApplyWrites', { space: SPACE, writes: [] })).rejects.toBeInstanceOf(
      PodRepoError,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('asks again after a refusal the shard answered before doing anything', async () => {
    let n = 0;
    const fetchImpl = vi.fn(async (_url: URL, init: RequestInit) => {
      n += 1;
      if (n === 1) {
        return new Response(JSON.stringify({ error: 'RepoBusy', message: 'busy' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      expect(JSON.parse(String(init.body))).toMatchObject({ did: DID, space: SPACE });
      return okJson({ commit: { rev: '3l3qo2vutsw2b' }, results: [] });
    });
    const result = await client(fetchImpl as never).spaceCall(DID, 'spaceApplyWrites', { space: SPACE, writes: [] });
    expect(result).toMatchObject({ commit: { rev: '3l3qo2vutsw2b' } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('reads with query parameters, and refuses an unknown method', async () => {
    const fetchImpl = vi.fn(async (url: URL) => {
      expect(url.pathname).toBe('/internal/atproto/repo/spaceListRecords');
      expect(Object.fromEntries(url.searchParams)).toEqual({ did: DID, space: SPACE, limit: '5' });
      return okJson({ records: [] });
    });
    expect(await client(fetchImpl as never).spaceCall(DID, 'spaceListRecords', { space: SPACE, limit: 5, cursor: undefined })).toEqual({
      records: [],
    });
    await expect(client(fetchImpl as never).spaceCall(DID, 'getHead' as never, {})).rejects.toMatchObject({ status: 400 });
  });

  it('reads a STAR export with its rev and MAC headers', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(Buffer.from('star-bytes'), {
          status: 200,
          headers: {
            'content-type': 'application/vnd.dasl.star',
            'atproto-space-rev': '3l3qo2vutsw2b',
            'x-space-mac-headers': JSON.stringify({ signature: 'sig' }),
          },
        }),
    );
    const exported = await client(fetchImpl as never).spaceGetRepo(DID, { space: SPACE, acceptSignature: 'mac=()' });
    expect(exported).toEqual({ rev: '3l3qo2vutsw2b', star: Buffer.from('star-bytes'), macHeaders: { signature: 'sig' } });
  });
});
