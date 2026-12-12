/**
 * ATProto content in public search.
 *
 * Verified relay/Jetstream events on at.ingress.v1 and local repo commits on
 * at.commit.v1 are indexed into the same public-content index as
 * ActivityPub, with deletes, account removals and the ATProto
 * "!no-unauthenticated" self-label honoured.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AtSearchProjector, InMemoryAtSearchConsentStore } from '../projectors/AtSearchProjector.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { SearchEventBus } from '../service/SearchEventBus.js';
import { createSearchIndexerService, RedisAtSearchConsentStore } from '../service/SearchIndexerService.js';
import type { IdentityAliasResolver, ResolvedIdentity } from '../identity/IdentityAliasResolver.js';
import type { AtIngressEvent } from '../../at-adapter/ingress/AtIngressEvents.js';

class PassThroughResolver implements IdentityAliasResolver {
  async resolveByCanonicalId(id: string): Promise<ResolvedIdentity> { return { canonicalId: id }; }
  async resolveByApUri(uri: string): Promise<ResolvedIdentity> { return { apUri: uri }; }
  async resolveByAtDid(did: string): Promise<ResolvedIdentity> { return { atDid: did }; }
}

const REMOTE = 'did:plc:remotebobbbbbbbbbbbbbbbb';

function pipeline() {
  const osClient = new InMemoryOpenSearchClient();
  const aliasCache = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
  const bus = new SearchEventBus();
  const authors: any[] = [];
  bus.on('search.public.upsert.v1', async (p) => writer.onUpsert(p as any));
  bus.on('search.public.delete.v1', async (p) => writer.onDelete(p as any));
  bus.on('search.public.delete-by-author.v1', async (p) => writer.onDeleteByAuthor(p as any));
  bus.on('search.author.upsert.v1', async (p) => { authors.push(p); });
  const projector = new AtSearchProjector(new PassThroughResolver(), bus, new InMemoryAtSearchConsentStore());
  return { osClient, projector, authors };
}

function commitEvent(
  operation: 'create' | 'update' | 'delete',
  collection: string,
  rkey: string,
  record: Record<string, unknown> | null,
  did = REMOTE,
  seq = 1,
): AtIngressEvent {
  return {
    seq,
    did,
    eventType: '#commit',
    verifiedAt: '2026-12-01T00:00:00.000Z',
    source: 'wss://relay.example.net',
    commit: { rev: '3kabc', operation, collection, rkey, cid: operation === 'delete' ? null : 'bafyrecord', record, signatureValid: true },
  };
}

const post = (text: string, extra: Record<string, unknown> = {}) => ({
  $type: 'app.bsky.feed.post', text, createdAt: '2026-12-01T00:00:00.000Z', ...extra,
});
const noUnauth = { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: '!no-unauthenticated' }] };

describe('AtSearchProjector — verified ATProto ingress', () => {
  it('indexes a verified remote post next to ActivityPub content', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', '3kpost', post('hello #atproto', {
      reply: { root: { uri: 'at://did:plc:x/app.bsky.feed.post/1' }, parent: { uri: 'at://did:plc:x/app.bsky.feed.post/1' } },
    })));
    const [doc] = osClient.getAll();
    expect(doc).toMatchObject({
      stableDocId: `at:at://${REMOTE}/app.bsky.feed.post/3kpost`,
      protocolPresence: ['at'],
      sourceKind: 'remote',
      text: 'hello #atproto',
      replyToStableId: 'at:at://did:plc:x/app.bsky.feed.post/1',
    });
    expect(doc!.author.did).toBe(REMOTE);
    expect(doc!.at).toMatchObject({ uri: `at://${REMOTE}/app.bsky.feed.post/3kpost`, did: REMOTE, cid: 'bafyrecord' });
  });

  it('applies a verified delete', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', '3kpost', post('soon gone')));
    await projector.onAtIngressEvent(commitEvent('delete', 'app.bsky.feed.post', '3kpost', null));
    expect(osClient.getAll()[0]!.isDeleted).toBe(true);
  });

  it('ignores non-post records such as likes', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.like', '3klike', { subject: { uri: 'at://x/y/z' } }));
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('keeps self-labelled "!no-unauthenticated" posts out of public search, and removes one on an edit', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', 'a', post('private-ish', { labels: noUnauth })));
    expect(osClient.getAll()).toHaveLength(0);

    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', 'b', post('public')));
    expect(osClient.getAll()).toHaveLength(1);
    await projector.onAtIngressEvent(commitEvent('update', 'app.bsky.feed.post', 'b', post('public', { labels: noUnauth })));
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('honours an account-level "!no-unauthenticated" profile label for existing and later posts', async () => {
    const { osClient, projector, authors } = pipeline();
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', 'a', post('before')));
    expect(osClient.getAll()).toHaveLength(1);

    await projector.onAtIngressEvent(commitEvent('update', 'app.bsky.actor.profile', 'self', {
      $type: 'app.bsky.actor.profile', displayName: 'Bob', labels: noUnauth,
    }));
    expect(osClient.getAll()).toHaveLength(0);
    expect(authors.at(-1)).toMatchObject({ did: REMOTE, searchConsent: { publicSearchable: false } });
    expect(authors.at(-1).displayName).toBeUndefined();

    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', 'b', post('after')));
    expect(osClient.getAll()).toHaveLength(0);

    await projector.onAtIngressEvent(commitEvent('update', 'app.bsky.actor.profile', 'self', {
      $type: 'app.bsky.actor.profile', displayName: 'Bob',
    }));
    expect(authors.at(-1)).toMatchObject({ displayName: 'Bob', searchConsent: { publicSearchable: true } });
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', 'c', post('back')));
    expect(osClient.getAll().map((d) => d.text)).toEqual(['back']);
  });

  it('keeps an account opt-out until a profile change clears it, with no expiry', async () => {
    const data = new Map<string, string>();
    const setArgs: unknown[][] = [];
    const redis = {
      get: async (key: string) => data.get(key) ?? null,
      set: async (key: string, value: string, ...args: Array<string | number>) => { setArgs.push(args); data.set(key, value); return 'OK'; },
      del: async (key: string) => { data.delete(key); return 1; },
    };
    const store = new RedisAtSearchConsentStore(redis);
    await store.setOptedOut('did:plc:optedout', true);
    expect(await store.isOptedOut('did:plc:optedout')).toBe(true);
    // No EX/PX: an author who never edits their profile again stays out.
    expect(setArgs).toEqual([[]]);
    await store.setOptedOut('did:plc:optedout', false);
    expect(await store.isOptedOut('did:plc:optedout')).toBe(false);
    expect(data.size).toBe(0);
  });

  it('removes a deleted or taken-down account, but not a deactivated one', async () => {
    const { osClient, projector } = pipeline();
    await projector.onAtIngressEvent(commitEvent('create', 'app.bsky.feed.post', 'a', post('x')));
    const account = (status: 'deactivated' | 'deleted'): AtIngressEvent => ({
      seq: 9, did: REMOTE, eventType: '#account', verifiedAt: '2026-12-01T00:00:00.000Z',
      source: 'wss://relay.example.net', account: { active: false, status },
    });
    await projector.onAtIngressEvent(account('deactivated'));
    expect(osClient.getAll()).toHaveLength(1);
    await projector.onAtIngressEvent(account('deleted'));
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('never uses a bare rkey as a canonical id for local commits (rkeys repeat across repos)', async () => {
    const { osClient, projector } = pipeline();
    for (const did of ['did:plc:alice', 'did:plc:carol']) {
      await projector.onAtCommitEvent({
        did, canonicalAccountId: did, rev: '1', commitCid: 'c', prevCommitCid: null, repoVersion: 3,
        ops: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'samerkey', record: post(`from ${did}`) }],
        emittedAt: '2026-12-01T00:00:00.000Z',
      }, 'local');
    }
    expect(osClient.getAll()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// SearchIndexerService wiring
// ---------------------------------------------------------------------------

function payloadFor(topic: string, values: unknown[], startOffset = 0) {
  return {
    batch: {
      topic,
      partition: 0,
      messages: values.map((value, i) => ({
        offset: String(startOffset + i),
        value: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8'),
        headers: {},
      })),
    },
    resolveOffset: vi.fn(),
    heartbeat: vi.fn(async () => undefined),
    isRunning: () => true,
    isStale: () => false,
    pause: vi.fn(() => vi.fn()),
  } as any;
}

describe('SearchIndexerService — ATProto topics', () => {
  const saved = process.env['SEARCH_INDEXER_AT_ENABLED'];
  afterEach(() => {
    if (saved === undefined) delete process.env['SEARCH_INDEXER_AT_ENABLED'];
    else process.env['SEARCH_INDEXER_AT_ENABLED'] = saved;
  });

  it('subscribes to at.ingress.v1 and at.commit.v1 by default, with an off-switch', () => {
    delete process.env['SEARCH_INDEXER_AT_ENABLED'];
    const on = createSearchIndexerService({ brokers: ['localhost:9092'] });
    expect((on as any).subscribedTopics()).toEqual(['ap.firehose.v1', 'ap.tombstones.v1', 'at.ingress.v1', 'at.commit.v1']);

    process.env['SEARCH_INDEXER_AT_ENABLED'] = 'false';
    const off = createSearchIndexerService({ brokers: ['localhost:9092'] });
    expect((off as any).subscribedTopics()).toEqual(['ap.firehose.v1', 'ap.tombstones.v1']);
  });

  it('routes verified ingress as remote and local commits as local', async () => {
    const service = createSearchIndexerService({ brokers: ['localhost:9092'], maxBatchSize: 1 });
    const atProjector = { onAtIngressEvent: vi.fn(async () => undefined), onAtCommitEvent: vi.fn(async () => undefined) };
    (service as any).atProjector = atProjector;

    const del = commitEvent('delete', 'app.bsky.feed.post', 'a', null);
    const ingress = payloadFor('at.ingress.v1', [del]);
    await (service as any).processBatch(ingress);
    expect(atProjector.onAtIngressEvent).toHaveBeenCalledWith(del);
    expect(ingress.resolveOffset).toHaveBeenCalledWith('0');

    const local = { did: 'did:plc:alice', ops: [] };
    await (service as any).processBatch(payloadFor('at.commit.v1', [local]));
    expect(atProjector.onAtCommitEvent).toHaveBeenCalledWith(local, 'local');
  });

  it('bulk-indexes consecutive verified post creates through the OS4b batch path', async () => {
    const service = createSearchIndexerService({ brokers: ['localhost:9092'], maxBatchSize: 100 });
    const onUpsertBatch = vi.fn(async () => undefined);
    (service as any).writer = { onUpsertBatch };
    const events = [
      commitEvent('create', 'app.bsky.feed.post', 'a', post('one'), REMOTE, 1),
      commitEvent('create', 'app.bsky.feed.post', 'b', post('two', { labels: noUnauth }), REMOTE, 2),
      commitEvent('create', 'app.bsky.feed.post', 'c', post('three'), REMOTE, 3),
    ];
    const payload = payloadFor('at.ingress.v1', events);
    await (service as any).processBatch(payload);

    expect(onUpsertBatch).toHaveBeenCalledTimes(1);
    const upserts = (onUpsertBatch.mock.calls[0] as any)[0] as any[];
    expect(upserts.map((u) => u.content.text)).toEqual(['one', 'three']);
    expect(upserts.every((u) => u.protocolSource === 'at' && u.sourceKind === 'remote')).toBe(true);
    expect(payload.resolveOffset.mock.calls.map((c: any[]) => c[0])).toEqual(['0', '1', '2']);
  });

  it('moves a poison AT event to the DLQ after the retry budget', async () => {
    const service = createSearchIndexerService({
      brokers: ['localhost:9092'], maxProcessingAttempts: 2, backpressureRetryDelayMs: 60_000,
    });
    const send = vi.fn(async () => []);
    (service as any).producer = { send };
    (service as any).atProjector = {
      onAtIngressEvent: vi.fn(async () => { throw new Error('index down'); }),
      onAtCommitEvent: vi.fn(),
    };
    const poison = commitEvent('delete', 'app.bsky.feed.post', 'a', null);

    await (service as any).processBatch(payloadFor('at.ingress.v1', [poison]));
    expect(send).not.toHaveBeenCalled();
    (service as any).backpressureActive = false;
    const retry = payloadFor('at.ingress.v1', [poison]);
    await (service as any).processBatch(retry);

    expect(send).toHaveBeenCalledTimes(1);
    const sent = (send.mock.calls[0] as any)[0];
    expect(sent.topic).toBe('ap.firehose.dlq.v1');
    expect(sent.messages[0].headers['search-dlq-source-topic']).toBe('at.ingress.v1');
    expect(retry.resolveOffset).toHaveBeenCalledWith('0');
  });
});
