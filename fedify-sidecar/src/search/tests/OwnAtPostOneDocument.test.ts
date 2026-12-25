import { describe, expect, it } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { AtSearchProjector } from '../projectors/AtSearchProjector.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const DID = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const URI = `at://${DID}/app.bsky.feed.post/3kown1`;
const ACTOR = 'https://pod.example/alice';
const NOTE = `${ACTOR}/note/1`;
const alice = { canonicalId: 'acct-1', apUri: ACTOR, atDid: DID, atHandle: 'alice.example' };

function build() {
  const store = new InMemoryOpenSearchClient();
  const aliases = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases));
  const bus = {
    publish: async (topic: string, event: any) => {
      if (topic === 'search.public.upsert.v1') await writer.onUpsert(event);
      if (topic === 'search.public.delete.v1') await writer.onDelete(event);
    },
    publishBatch: async (events: any[]) => {
      for (const { topic, event } of events) await bus.publish(topic, event);
    },
  };
  const resolver = {
    resolveByCanonicalId: async () => alice,
    resolveByApUri: async () => alice,
    resolveByAtDid: async () => alice,
  };
  return { store, ap: new ApSearchProjector(resolver, bus as never), at: new AtSearchProjector(resolver, bus as never) };
}

const atSide = {
  did: DID, canonicalAccountId: 'acct-1', rev: 'r', commitCid: 'c', prevCommitCid: null, repoVersion: 3 as const,
  emittedAt: '2026-12-25T10:00:00.000Z',
  ops: [{
    action: 'create' as const, collection: 'app.bsky.feed.post', rkey: '3kown1', uri: URI, cid: 'bafy', canonicalRefId: 'uuid-1',
    record: { $type: 'app.bsky.feed.post', text: 'hello', createdAt: '2026-12-25T10:00:00.000Z' },
  }],
};
const apSide = (type: 'Create' | 'Update', content: string, meta: Record<string, unknown> = {}) => ({
  origin: 'local',
  meta,
  activity: {
    id: `${NOTE}#${type}`, type, actor: { id: ACTOR, indexable: true }, to: [PUBLIC],
    object: { id: NOTE, type: 'Note', attributedTo: ACTOR, content, to: [PUBLIC], published: '2026-12-25T10:00:00.000Z' },
  },
});
const mark = { protocolBridge: { object: { canonicalRefId: 'uuid-1', atUri: URI } } };

describe('a post written in an ATProto app and published by the Pod too', () => {
  it.each([['the ATProto side', true], ['the Pod', false]])('is one document when %s is indexed first', async (_name, atFirst) => {
    const { store, ap, at } = build();
    const sides = [() => at.onAtCommitEvent(atSide, 'local'), () => ap.onApFirehoseEvent(apSide('Create', '<p>hello</p>', mark))];
    for (const side of atFirst ? sides : sides.reverse()) await side();
    const doc = await store.get('uuid-1');
    expect(doc).toMatchObject({ ap: { objectUri: NOTE }, at: { uri: URI } });
    // An edit made on the Pod names its own id only, and still finds that document.
    await ap.onApFirehoseEvent(apSide('Update', '<p>hello!</p>'));
    expect(await store.get(NOTE)).toBeNull();
    await ap.onApTombstoneEvent({ objectId: NOTE, actorUri: ACTOR, origin: 'local' });
    expect((await store.get('uuid-1'))?.isDeleted).toBe(true);
  });
});
