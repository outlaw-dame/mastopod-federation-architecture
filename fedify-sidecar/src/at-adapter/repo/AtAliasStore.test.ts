import { describe, expect, it, vi } from 'vitest';
import { RedisAtAliasStore, type AtAliasRecord } from './AtAliasStore.js';

function alias(name: string, did: string, deletedAt?: string): AtAliasRecord {
  return {
    canonicalRefId: `canonical:${name}`,
    canonicalType: 'post',
    did,
    collection: 'app.bsky.feed.post',
    rkey: name,
    atUri: `at://${did}/app.bsky.feed.post/${name}`,
    createdAt: '2026-08-14T20:00:00.000Z',
    updatedAt: deletedAt ?? '2026-08-14T20:00:00.000Z',
    deletedAt: deletedAt ?? null,
  };
}

describe('RedisAtAliasStore bounded enumeration', () => {
  it('uses SCAN plus page MGET for listByDid and never Redis KEYS', async () => {
    const alice = alias('alice-1', 'did:plc:alice');
    const bob = alias('bob-1', 'did:plc:bob');
    const aliceTwo = alias('alice-2', 'did:plc:alice');
    const redis = {
      scan: vi
        .fn()
        .mockResolvedValueOnce(['17', ['at:alias:canonical:a', 'at:alias:canonical:b']])
        .mockResolvedValueOnce(['0', ['at:alias:canonical:c']]),
      mget: vi
        .fn()
        .mockResolvedValueOnce([JSON.stringify(alice), JSON.stringify(bob)])
        .mockResolvedValueOnce([JSON.stringify(aliceTwo)]),
      keys: vi.fn(),
      get: vi.fn(),
    };

    const store = new RedisAtAliasStore(redis);
    const result = await store.listByDid('did:plc:alice');

    expect(result).toEqual([alice, aliceTwo]);
    expect(redis.scan).toHaveBeenCalledTimes(2);
    expect(redis.mget).toHaveBeenCalledTimes(2);
    expect(redis.keys).not.toHaveBeenCalled();
    expect(redis.get).not.toHaveBeenCalled();
  });

  it('deduplicates a key repeated by SCAN on a later page', async () => {
    const first = alias('first', 'did:plc:alice');
    const second = alias('second', 'did:plc:alice');
    const redis = {
      scan: vi
        .fn()
        .mockResolvedValueOnce(['7', ['at:alias:canonical:first']])
        .mockResolvedValueOnce([
          '0',
          ['at:alias:canonical:first', 'at:alias:canonical:second'],
        ]),
      mget: vi
        .fn()
        .mockResolvedValueOnce([JSON.stringify(first)])
        .mockResolvedValueOnce([JSON.stringify(second)]),
    };

    const store = new RedisAtAliasStore(redis);
    const result = await store.listActive();

    expect(result).toEqual([first, second]);
    expect(redis.mget).toHaveBeenNthCalledWith(1, 'at:alias:canonical:first');
    expect(redis.mget).toHaveBeenNthCalledWith(2, 'at:alias:canonical:second');
  });

  it('filters active aliases after bounded page reads', async () => {
    const active = alias('active', 'did:plc:alice');
    const deleted = alias('deleted', 'did:plc:alice', '2026-08-14T21:00:00.000Z');
    const redis = {
      scan: vi.fn().mockResolvedValue(['0', ['at:alias:canonical:a', 'at:alias:canonical:b']]),
      mget: vi.fn().mockResolvedValue([JSON.stringify(active), JSON.stringify(deleted)]),
      keys: vi.fn(),
    };

    const store = new RedisAtAliasStore(redis);
    const result = await store.listActive();

    expect(result).toEqual([active]);
    expect(redis.keys).not.toHaveBeenCalled();
  });

  it('caps each MGET even when one SCAN reply exceeds the COUNT hint', async () => {
    const records = Array.from({ length: 250 }, (_, i) => alias(`a${i}`, 'did:plc:alice'));
    const keys = records.map((_, i) => `at:alias:canonical:a${i}`);
    const byKey = new Map(keys.map((key, i) => [key, JSON.stringify(records[i])]));
    const redis = {
      scan: vi.fn().mockResolvedValue(['0', keys]),
      mget: vi.fn(async (...batch: string[]) => batch.map((key) => byKey.get(key) ?? null)),
    };

    const store = new RedisAtAliasStore(redis);
    await expect(store.listActive()).resolves.toEqual(records);
    expect(redis.mget).toHaveBeenCalledTimes(3);
    for (const call of redis.mget.mock.calls) {
      expect(call.length).toBeLessThanOrEqual(100);
    }
  });

  it('skips aliases removed between SCAN and MGET', async () => {
    const active = alias('active', 'did:plc:alice');
    const redis = {
      scan: vi.fn().mockResolvedValue(['0', ['at:alias:canonical:gone', 'at:alias:canonical:a']]),
      mget: vi.fn().mockResolvedValue([null, JSON.stringify(active)]),
    };

    const store = new RedisAtAliasStore(redis);
    await expect(store.listActive()).resolves.toEqual([active]);
  });

  it('finds the live alias of a record by its key, without a scan once older aliases have theirs', async () => {
    const values = new Map<string, string>();
    const redis = {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, mode?: string) => {
        if (mode === 'NX' && values.has(key)) return null;
        values.set(key, value);
        return 'OK';
      }),
      mget: async (...keys: string[]) => keys.map((key) => values.get(key) ?? null),
      scan: vi.fn(async () => ['0', [...values.keys()].filter((key) => key.startsWith('at:alias:canonical:'))]),
    };
    const store = new RedisAtAliasStore(redis);
    const at = (canonicalRefId: string, rkey: string, deletedAt: string | null = null) => ({
      canonicalRefId, canonicalType: 'post' as const, did: 'did:plc:a', collection: 'app.bsky.feed.post' as const, rkey,
      atUri: `at://did:plc:a/app.bsky.feed.post/${rkey}`, createdAt: '', updatedAt: '', deletedAt,
    });
    const find = (rkey: string) => store.getByRecord('did:plc:a', 'app.bsky.feed.post', rkey);
    // Written before record keys existed.
    values.set('at:alias:canonical:old', JSON.stringify(at('old', 'r1')));
    expect((await find('r1'))?.canonicalRefId).toBe('old');
    expect(redis.scan).toHaveBeenCalledTimes(1);

    expect(await store.indexRecords()).toBe(1);
    redis.scan.mockClear();
    await store.put(at('new', 'r2'));
    expect((await find('r1'))?.canonicalRefId).toBe('old');
    expect((await find('r2'))?.canonicalRefId).toBe('new');
    expect(await find('r3')).toBeNull();
    // Deleted, then written again at the same address: the late mark on the first leaves the second findable.
    await store.markDeleted('new', '2026-12-25T00:00:00.000Z');
    expect(await find('r2')).toBeNull();
    await store.put(at('newer', 'r2'));
    await store.markDeleted('new', '2026-12-25T00:01:00.000Z');
    expect((await find('r2'))?.canonicalRefId).toBe('newer');
    expect(redis.scan).not.toHaveBeenCalled();
  });

  it('lists the blocks of an account from its own set, once older ones are in it', async () => {
    const values = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const redis = {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string, mode?: string) => {
        if (mode === 'NX' && values.has(key)) return null;
        values.set(key, value);
        return 'OK';
      },
      mget: async (...keys: string[]) => keys.map((key) => values.get(key) ?? null),
      sadd: async (key: string, id: string) => void sets.set(key, (sets.get(key) ?? new Set()).add(id)),
      smembers: async (key: string) => [...(sets.get(key) ?? [])],
      scan: vi.fn(async () => ['0', [...values.keys()].filter((key) => key.startsWith('at:alias:canonical:'))]),
    };
    const store = new RedisAtAliasStore(redis);
    const block = (id: string, did = 'did:plc:a', deletedAt?: string): AtAliasRecord => ({
      ...alias(id, did, deletedAt), canonicalType: 'block', collection: 'app.bsky.graph.block',
    });
    const ids = async () => (await store.listBlocksByDid('did:plc:a')).map((found) => found.canonicalRefId).sort();
    // Written before the set existed, one of them deleted since: Settings needs to hear of that too.
    values.set('at:alias:canonical:canonical:old', JSON.stringify(block('old')));
    values.set('at:alias:canonical:canonical:gone', JSON.stringify(block('gone', 'did:plc:a', '2026-12-25T00:00:00.000Z')));
    await store.put(alias('post', 'did:plc:a'));
    await store.put(block('other', 'did:plc:b'));
    expect(await ids()).toEqual(['canonical:gone', 'canonical:old']);

    await store.indexRecords();
    redis.scan.mockClear();
    await store.put({ ...block('list'), canonicalType: 'listblock', collection: 'app.bsky.graph.listblock' });
    await store.markDeleted('canonical:old', '2026-12-25T01:00:00.000Z');
    expect(await ids()).toEqual(['canonical:gone', 'canonical:list', 'canonical:old']);
    expect((await store.listBlocksByDid('did:plc:a')).filter((found) => !found.deletedAt)).toHaveLength(1);
    expect(await store.listBlocksByDid('did:plc:nobody')).toEqual([]);
    expect(redis.scan).not.toHaveBeenCalled();
  });
});
