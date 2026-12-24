/**
 * Posts and their removals travel on separate topics, so search can read a
 * removal before the older public version it removes. Whatever the order, the
 * newest of them decides.
 */

import { describe, expect, it } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemoryRemovalMarkerStore, RedisRemovalMarkerStore, REMOVAL_MARKER_TTL_SECONDS } from '../writer/RemovalMarkerStore.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { resolvePublicSearchConsent } from '../../utils/searchConsent.js';
import type { SearchPublicUpsertV1 } from '../events/SearchEvents.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const ALICE = 'https://pod.example/alice';
const POST = `${ALICE}/posts/1`;
const T = Date.parse('2026-12-20T12:00:00Z');

class Store extends InMemoryOpenSearchClient {
  beforeWrite: (() => Promise<void>) | null = null;
  private async pause() {
    const hook = this.beforeWrite;
    this.beforeWrite = null;
    await hook?.();
  }
  override async upsert(id: string, doc: any) { await this.pause(); await super.upsert(id, doc); }
  override async upsertMany(entries: any[]) { await this.pause(); return super.upsertMany(entries); }
}

function setup() {
  const store = new Store();
  const aliases = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases));
  const collected: SearchPublicUpsertV1[] = [];
  let collecting = false;
  const id = async () => ({ apUri: ALICE }) as any;
  const projector = new ApSearchProjector(
    { resolveByCanonicalId: id, resolveByApUri: id, resolveByAtDid: id },
    {
      publish: async (topic: string, event: any) => {
        if (topic === 'search.public.delete.v1') await writer.onDelete(event);
        else if (topic === 'search.public.upsert.v1') {
          if (collecting) collected.push(event);
          else await writer.onUpsert(event);
        }
      },
      publishBatch: async () => undefined,
    } as any,
  );
  const send = (type: 'Create' | 'Update', at: number, extra: Record<string, unknown> = {}, post = POST, origin = 'local') =>
    projector.onApFirehoseEvent({
      origin,
      actorUri: ALICE,
      streamTimestamp: at,
      activity: {
        id: `${post}#${type}-${at}`, type, actor: ALICE,
        object: { type: 'Note', id: post, attributedTo: ALICE, content: 'hello', to: [PUBLIC], ...extra },
      },
      meta: {
        visibility: 'public',
        searchConsent: resolvePublicSearchConsent({}, { attributedToActor: { id: ALICE, type: 'Person', indexable: true } }),
      },
    });
  const remove = (at: number, reason?: 'made_private', actorUri = ALICE) =>
    projector.onApTombstoneEvent({ activityId: 'x', objectId: POST, actorUri, deletedAt: at, ...(reason ? { reason } : {}) });
  const batch = async (work: () => Promise<void>) => {
    collecting = true;
    await work();
    collecting = false;
    await writer.onUpsertBatch(collected.splice(0));
  };
  const visible = () => store.getAll().filter((doc) => !doc.isDeleted).map((doc) => doc.ap?.objectUri);
  return { store, send, remove, batch, visible };
}

for (const origin of ['local', 'remote']) {
  describe(`removals read out of order (${origin} post)`, () => {
    it('a post made private stays out when its older public version comes later', async () => {
      const { send, remove, visible } = setup();
      await remove(T + 2, 'made_private');
      await send('Create', T, {}, POST, origin);
      await send('Update', T + 1, { content: 'edited' }, POST, origin);
      expect(visible()).toEqual([]);
    });

    it('a deleted post stays out when any version of it comes later', async () => {
      const { send, remove, visible } = setup();
      await remove(T + 2);
      await send('Create', T, {}, POST, origin);
      await send('Update', T + 3, {}, POST, origin);
      expect(visible()).toEqual([]);
    });

    it('a post made public again comes back, and a late removal does not hide it', async () => {
      const { send, remove, visible } = setup();
      await send('Create', T, {}, POST, origin);
      await remove(T + 1, 'made_private');
      expect(visible()).toEqual([]);
      await send('Update', T + 2, {}, POST, origin);
      expect(visible()).toEqual([POST]);
      await remove(T + 1, 'made_private');
      expect(visible()).toEqual([POST]);
      await remove(T + 3, 'made_private');
      expect(visible()).toEqual([]);
    });

    it('nor when search never saw the removal in between and the text is unchanged', async () => {
      const { send, remove, visible } = setup();
      await send('Create', T, {}, POST, origin);
      await send('Update', T + 2, {}, POST, origin);
      await remove(T + 1, 'made_private');
      expect(visible()).toEqual([POST]);
    });
  });
}

describe('removals read while search is writing', () => {
  for (const reason of ['made_private', undefined] as const) {
    it(`a removal that lands mid-write still wins (${reason ?? 'delete'})`, async () => {
      const { store, send, remove, visible } = setup();
      store.beforeWrite = () => remove(T + 1, reason);
      await send('Create', T);
      expect(visible()).toEqual([]);
    });

    it(`also in a batch (${reason ?? 'delete'})`, async () => {
      const { store, send, remove, batch, visible } = setup();
      store.beforeWrite = () => remove(T + 1, reason);
      await batch(async () => {
        await send('Create', T);
        await send('Create', T, {}, `${ALICE}/posts/2`);
      });
      expect(visible()).toEqual([`${ALICE}/posts/2`]);
    });

    it(`a batch skips a post already removed (${reason ?? 'delete'})`, async () => {
      const { send, remove, batch, visible } = setup();
      await remove(T + 1, reason);
      await batch(async () => {
        await send('Create', T);
        await send('Create', T, {}, `${ALICE}/posts/2`);
      });
      expect(visible()).toEqual([`${ALICE}/posts/2`]);
    });
  }
});

describe('who and what a removal can affect', () => {
  it('a public post is indexed', async () => {
    const { send, visible } = setup();
    await send('Create', T);
    expect(visible()).toEqual([POST]);
  });

  it('nobody but the author can keep a post out', async () => {
    const { send, remove, visible } = setup();
    for (const other of ['https://evil.example/mallory', 'https://pod.example/bob']) {
      await remove(T + 1, undefined, other);
      await remove(T + 1, 'made_private', other);
    }
    await send('Create', T);
    expect(visible()).toEqual([POST]);
  });

  it('an older version does not replace a newer one', async () => {
    const { store, send } = setup();
    await send('Update', T + 2, { content: 'new text' });
    await send('Create', T, { content: 'old text' });
    expect(store.getAll()[0]?.text).toBe('new text');
  });

  it('a delete is not undone by an earlier change of audience', async () => {
    const { send, remove, visible } = setup();
    await remove(T + 2);
    await remove(T + 1, 'made_private');
    await send('Update', T + 3);
    expect(visible()).toEqual([]);
  });
});

describe('removal notes', () => {
  const redis = () => {
    const values = new Map<string, string>();
    const writes: unknown[][] = [];
    return {
      values, writes,
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string, ...rest: Array<string | number>) => { writes.push([key, value, ...rest]); values.set(key, value); },
    };
  };

  for (const kind of ['redis', 'memory']) {
    it(`keep the stronger removal, per post and actor (${kind})`, async () => {
      const store = kind === 'redis' ? new RedisRemovalMarkerStore(redis()) : new InMemoryRemovalMarkerStore();
      await store.record(POST, ALICE, { kind: 'hidden', at: T + 2 });
      await store.record(POST, ALICE, { kind: 'hidden', at: T });
      expect(await store.get(POST, ALICE)).toEqual({ kind: 'hidden', at: T + 2 });
      await store.record(POST, ALICE, { kind: 'deleted', at: T + 3 });
      await store.record(POST, ALICE, { kind: 'hidden', at: T + 4 });
      expect((await store.get(POST, ALICE))?.kind).toBe('deleted');
      expect(await store.get(POST, 'https://pod.example/bob')).toBeNull();
      expect(await store.get(`${POST}0`, ALICE)).toBeNull();
    });
  }

  it('expire, and name neither the post nor its author', async () => {
    const client = redis();
    await new RedisRemovalMarkerStore(client).record(POST, ALICE, { kind: 'hidden', at: T });
    expect(client.writes[0]!.slice(1)).toEqual([String(T), 'EX', REMOVAL_MARKER_TTL_SECONDS]);
    expect(String(client.writes[0]![0])).not.toContain('pod.example');
  });

  it('a failed lookup stops the write, so the message is read again', async () => {
    const store = new Store();
    const aliases = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases), {}, {
      get: async () => { throw new Error('redis down'); },
      record: async () => undefined,
    });
    const event = {
      upsertKind: 'full', stableDocId: `ap:${POST}`, protocolSource: 'ap', sourceKind: 'remote', ap: { objectUri: POST },
      author: { apUri: ALICE }, content: { text: 'x', createdAt: '2026-12-20T12:00:00Z' }, indexedAt: '2026-12-20T12:00:00Z',
    } as SearchPublicUpsertV1;
    await expect(writer.onUpsert(event)).rejects.toThrow('redis down');
    await expect(writer.onUpsertBatch([event, { ...event, ap: { objectUri: `${POST}2` }, stableDocId: `ap:${POST}2` }])).rejects.toThrow();
    expect(store.getAll()).toEqual([]);
  });
});
