/**
 * SearchIndexerService — Acceptance Tests
 *
 * Tests the full pipeline from raw AP firehose event through the projector
 * and in-process bus to the OpenSearch index writer, using in-memory stubs
 * for OpenSearch and the alias cache.
 *
 * Does NOT require Kafka, Redis, or a live OpenSearch node.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { PublicContentIndexWriter, deleterOwns } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient, InMemoryOpenSearchAuthorClient } from '../writer/OpenSearchClient.js';
import { PublicAuthorIndexWriter } from '../writer/PublicAuthorIndexWriter.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { SearchEventBus } from '../service/SearchEventBus.js';
import { maxRecordLagMs } from '../service/SearchIndexerService.js';
import type { SearchPublicUpsertV1, SearchPublicDeleteV1, SearchAuthorUpsertV1, SearchAuthorDeleteV1 } from '../events/SearchEvents.js';
import type { IdentityAliasResolver, ResolvedIdentity } from '../identity/IdentityAliasResolver.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

class NoopIdentityResolver implements IdentityAliasResolver {
  async resolveByCanonicalId(id: string): Promise<ResolvedIdentity> { return { canonicalId: id }; }
  async resolveByApUri(uri: string): Promise<ResolvedIdentity> { return { apUri: uri }; }
  async resolveByAtDid(did: string): Promise<ResolvedIdentity> { return { atDid: did }; }
}

function buildPipeline() {
  const osClient = new InMemoryOpenSearchClient();
  const aliasCache = new InMemorySearchDocAliasCache();
  const dedupService = new DefaultSearchDedupService(aliasCache);
  const writer = new PublicContentIndexWriter(osClient, aliasCache, dedupService);
  const bus = new SearchEventBus();
  const projector = new ApSearchProjector(new NoopIdentityResolver(), bus);
  const authorStore = new InMemoryOpenSearchAuthorClient();
  const authorWriter = new PublicAuthorIndexWriter(authorStore);
  bus.on('search.author.upsert.v1', async p => authorWriter.onUpsert(p as SearchAuthorUpsertV1));
  bus.on('search.author.delete.v1', async p => authorWriter.onDelete(p as SearchAuthorDeleteV1));

  bus.on('search.public.upsert.v1', async (p) => writer.onUpsert(p as SearchPublicUpsertV1));
  bus.on('search.public.delete.v1', async (p) => writer.onDelete(p as SearchPublicDeleteV1));
  bus.on('search.public.delete-by-author.v1', async (p: any) => writer.onDeleteByAuthor(p));

  return { osClient, bus, projector, authorStore };
}

/** Minimal public Create/Note firehose event */
function makeCreateNote(overrides: Record<string, unknown> = {}) {
  return {
    origin: 'local',
    actorUri: 'https://pod.example/alice',
    receivedAt: new Date().toISOString(),
    meta: {
      searchConsent: {
        raw: [],
        isPublic: true,
        explicitlySet: true,
        source: 'actor_indexable',
        objectSearchableBy: [],
        actorSearchableBy: [],
        actorIndexable: true,
        actorIndexableExplicit: true,
      },
    },
    activity: {
      id: 'https://pod.example/alice/activities/1',
      type: 'Create',
      actor: 'https://pod.example/alice',
      to: ['https://www.w3.org/ns/activitystreams#Public'],
      cc: [],
      published: new Date().toISOString(),
      object: {
        id: 'https://pod.example/alice/notes/1',
        type: 'Note',
        content: '<p>Hello world</p>',
        to: ['https://www.w3.org/ns/activitystreams#Public'],
        cc: [],
        published: new Date().toISOString(),
      },
    },
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SearchEventBus', () => {
  it('routes a publish to the registered handler', async () => {
    const bus = new SearchEventBus();
    const received: unknown[] = [];
    bus.on('test.topic', async (p) => { received.push(p); });
    await bus.publish('test.topic', { id: 1 } as any);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ id: 1 });
  });

  it('supports multiple handlers for the same topic', async () => {
    const bus = new SearchEventBus();
    let count = 0;
    bus.on('my.topic', async () => { count++; });
    bus.on('my.topic', async () => { count++; });
    await bus.publish('my.topic', {} as any);
    expect(count).toBe(2);
  });

  it('delivers nothing when no handler is registered', async () => {
    const bus = new SearchEventBus();
    await expect(bus.publish('unknown.topic', {} as any)).resolves.toBeUndefined();
  });

  it('off() removes all handlers for a topic', async () => {
    const bus = new SearchEventBus();
    let called = false;
    bus.on('x', async () => { called = true; });
    bus.off('x');
    await bus.publish('x', {} as any);
    expect(called).toBe(false);
  });
});

describe('SearchIndexerService pipeline — basic indexing', () => {
  it('indexes a public Create/Note event into OpenSearch', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeCreateNote());

    const docs = osClient.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.text).toBe('Hello world');
    expect(docs[0]!.protocolPresence).toContain('ap');
    expect(docs[0]!.sourceKind).toBe('local');
    expect(docs[0]!.isDeleted).toBe(false);
  });

  it('sets ap.objectUri on the indexed document', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeCreateNote());

    const docs = osClient.getAll();
    expect(docs[0]!.ap?.objectUri).toBe('https://pod.example/alice/notes/1');
  });

  it('sets author.apUri to the actor URI', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeCreateNote());

    const docs = osClient.getAll();
    expect(docs[0]!.author.apUri).toBe('https://pod.example/alice');
  });

  it('does NOT index non-public activities (no Public in to/cc)', async () => {
    const { osClient, projector } = buildPipeline();

    const event = makeCreateNote();
    event.activity.to = ['https://pod.example/bob'];
    (event.activity.object as any).to = ['https://pod.example/bob'];

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('does NOT index non-content activity types (e.g. Like)', async () => {
    const { osClient, projector } = buildPipeline();

    const event = makeCreateNote();
    (event.activity as any).type = 'Like';

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('does NOT index an Announce carrying an inline object without Tier 2 relay hydration', async () => {
    // A remote booster's inline copy of someone else's post is only its claim:
    // Tier 3 must not index it (it could overwrite the real post's document).
    const { osClient, projector } = buildPipeline();

    const event = makeCreateNote();
    (event.activity as any).type = 'Announce';

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('does NOT index Create activities with non-Note object types', async () => {
    const { osClient, projector } = buildPipeline();

    const event = makeCreateNote();
    (event.activity.object as any).type = 'Image';

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('strips HTML tags from Note content for the indexed text field', async () => {
    const { osClient, projector } = buildPipeline();

    const event = makeCreateNote();
    (event.activity.object as any).content = '<p>Check out <a href="...">this link</a>!</p>';

    await projector.onApFirehoseEvent(event);

    const docs = osClient.getAll();
    expect(docs[0]!.text).toBe('Check out this link!');
  });

  it('deduplicates two indexing events for the same object URI', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeCreateNote());
    await projector.onApFirehoseEvent(makeCreateNote());

    // Same stableDocId → single doc (upsert semantics)
    expect(osClient.getAll()).toHaveLength(1);
  });
});

describe('SearchIndexerService pipeline — FEP-268d consent gate', () => {
  it('refuses a public-addressed post without an explicit consent signal', async () => {
    const { osClient, projector } = buildPipeline();
    await projector.onApFirehoseEvent(makeCreateNote({ meta: undefined }));
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('accepts explicit object-level public search consent', async () => {
    const { osClient, projector } = buildPipeline();
    const event = makeCreateNote({ meta: undefined });
    Object.assign(event.activity.object, { searchableBy: 'https://www.w3.org/ns/activitystreams#Public' });
    await projector.onApFirehoseEvent(event);
    expect(osClient.getAll()).toHaveLength(1);
  });

  it('refuses explicit account and object opt-outs even with positive metadata', async () => {
    for (const change of [
      { actor: { id: 'https://pod.example/alice', indexable: false } },
      { actor: { id: 'https://pod.example/alice', indexable: true, summary: '#NoIndex' } },
    ]) {
      const { osClient, projector } = buildPipeline();
      const event = makeCreateNote();
      Object.assign(event.activity, change);
      await projector.onApFirehoseEvent(event);
      expect(osClient.getAll()).toHaveLength(0);
    }
    const { osClient, projector } = buildPipeline();
    const event = makeCreateNote();
    Object.assign(event.activity.object, { content: '#NoSearch' });
    await projector.onApFirehoseEvent(event);
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('refuses object search restrictions even if older metadata says public', async () => {
    const { osClient, projector } = buildPipeline();
    const event = makeCreateNote();
    Object.assign(event.activity.object, { searchableBy: 'https://pod.example/alice' });
    await projector.onApFirehoseEvent(event);
    expect(osClient.getAll()).toHaveLength(0);
    const contradictory = makeCreateNote();
    Object.assign(contradictory.meta.searchConsent, { objectSearchableBy: ['https://pod.example/alice'] });
    await projector.onApFirehoseEvent(contradictory);
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('removes opted-out profiles and distinguishes profile discovery from post consent', async () => {
    const { osClient, projector, authorStore } = buildPipeline();
    const profile = (fields: Record<string, unknown>) => ({
      origin: 'local', actorUri: 'https://pod.example/alice',
      activity: { type: 'Update', actor: 'https://pod.example/alice',
        object: { type: 'Person', id: 'https://pod.example/alice', indexable: true, summary: 'profile', ...fields } },
    });
    await projector.onApFirehoseEvent(profile({ discoverable: true }));
    await projector.onApFirehoseEvent(makeCreateNote());
    expect(authorStore.getAll()).toHaveLength(1);
    expect(osClient.getAll()).toHaveLength(1);
    await projector.onApFirehoseEvent(profile({ discoverable: false }));
    expect(authorStore.getAll()).toHaveLength(0);
    expect(osClient.getAll()).toHaveLength(1);
    await projector.onApFirehoseEvent(profile({ discoverable: true }));
    await projector.onApFirehoseEvent(profile({ summary: '#NoSearch' }));
    expect(authorStore.getAll()).toHaveLength(0);
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('removes previously indexed text when its author edits away public consent', async () => {
    for (const change of [
      { content: '#NoSearch' },
      { to: ['https://pod.example/alice/followers'], cc: ['https://www.w3.org/ns/activitystreams#Public'] },
      { searchableBy: 'https://pod.example/alice' },
    ]) {
      const { osClient, projector } = buildPipeline();
      await projector.onApFirehoseEvent(makeCreateNote());
      const edit = makeCreateNote({ meta: undefined });
      Object.assign(edit.activity, { type: 'Update', actor: { id: 'https://pod.example/alice', indexable: true } });
      Object.assign(edit.activity.object, { attributedTo: 'https://pod.example/alice' }, change);
      await projector.onApFirehoseEvent(edit);
      expect(osClient.getAll()).toHaveLength(0);
    }
  });

  it.each([
    ['one of our posts, when its Pod could not read the profile', 'local', {}],
    ['a remote post, when its profile was unavailable', 'remote', { unresolved: true }],
  ])('an edit never removes %s', async (_label, origin, extra) => {
    const { osClient, projector } = buildPipeline();
    await projector.onApFirehoseEvent(makeCreateNote({ origin }));
    const unknown = { raw: [], isPublic: false, explicitlySet: false, source: 'none', objectSearchableBy: [],
      actorSearchableBy: [], actorIndexable: null, actorIndexableExplicit: false, ...extra };
    const edit = makeCreateNote({ origin, meta: { visibility: 'public', isPublicIndexable: false, searchConsent: unknown } });
    Object.assign(edit.activity, { type: 'Update' });
    Object.assign(edit.activity.object, { attributedTo: 'https://pod.example/alice', content: 'edited' });
    await projector.onApFirehoseEvent(edit);
    expect(osClient.getAll()).toHaveLength(1);

    // What the edit itself says still counts, whatever the profile says.
    Object.assign(edit.activity.object, { content: '#NoSearch' });
    await projector.onApFirehoseEvent(edit);
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('removes a post made private, only for its author, and takes it back when public again', async () => {
    const { osClient, projector } = buildPipeline();
    await projector.onApFirehoseEvent(makeCreateNote());
    const madePrivate = { objectId: 'https://pod.example/alice/notes/1', actorUri: 'https://pod.example/alice', reason: 'made_private' };
    await projector.onApTombstoneEvent({ ...madePrivate, actorUri: 'https://pod.example/mallory' });
    expect(osClient.getAll()).toHaveLength(1);
    await projector.onApTombstoneEvent(madePrivate);
    expect(osClient.getAll()).toHaveLength(0);

    const publicAgain = makeCreateNote();
    Object.assign(publicAgain.activity, { type: 'Update' });
    Object.assign(publicAgain.activity.object, { attributedTo: 'https://pod.example/alice' });
    await projector.onApFirehoseEvent(publicAgain);
    expect(osClient.getAll()).toHaveLength(1);
    expect(osClient.getAll()[0]!.isDeleted).not.toBe(true);
  });

  it('does not let an unrelated profile or post update purge indexed content', async () => {
    const { osClient, projector } = buildPipeline();
    await projector.onApFirehoseEvent(makeCreateNote());
    await projector.onApFirehoseEvent({
      origin: 'remote', actorUri: 'https://pod.example/bob',
      activity: { type: 'Update', actor: 'https://pod.example/bob',
        object: { type: 'Person', id: 'https://pod.example/alice', indexable: false } },
    });
    const edit = makeCreateNote({ origin: 'remote', actorUri: 'https://pod.example/bob', meta: undefined });
    Object.assign(edit.activity, { type: 'Update', actor: { id: 'https://pod.example/bob', indexable: false } });
    Object.assign(edit.activity.object, { attributedTo: 'https://pod.example/bob', content: '#NoSearch' });
    await projector.onApFirehoseEvent(edit);
    expect(osClient.getAll()).toHaveLength(1);
    expect(osClient.getAll()[0]!.text).toBe('Hello world');
  });

  it('keeps only posts marked searchable when their author turns account search off', async () => {
    const setup = async () => {
      const pipeline = buildPipeline();
      await pipeline.projector.onApFirehoseEvent(makeCreateNote());
      const marked = makeCreateNote({ meta: undefined });
      Object.assign(marked.activity.object, {
        id: 'https://pod.example/alice/notes/2', searchableBy: 'https://www.w3.org/ns/activitystreams#Public',
      });
      await pipeline.projector.onApFirehoseEvent(marked);
      expect(pipeline.osClient.getAll()).toHaveLength(2);
      const account = (profile: Record<string, unknown>) => pipeline.projector.onApFirehoseEvent({
        origin: 'local', actorUri: 'https://pod.example/alice',
        activity: { type: 'Update', actor: 'https://pod.example/alice',
          object: { id: 'https://pod.example/alice', type: 'Person', ...profile } },
      });
      return { ...pipeline, marked, account };
    };

    const off = await setup();
    await off.account({ indexable: false });
    expect(off.osClient.getAll().map(doc => doc.ap?.objectUri)).toEqual(['https://pod.example/alice/notes/2']);

    // An opt-out tag on the profile is respected for every post.
    const tagged = await setup();
    await tagged.account({ indexable: false, summary: '#NoIndex' });
    expect(tagged.osClient.getAll()).toHaveLength(0);

    // Taking the post's own choice back, with nothing else changed, makes it follow the account again.
    const undone = await setup();
    const edit = makeCreateNote();
    Object.assign(edit.activity, { type: 'Update' });
    Object.assign(edit.activity.object, { id: 'https://pod.example/alice/notes/2', attributedTo: 'https://pod.example/alice' });
    await undone.projector.onApFirehoseEvent(edit);
    await undone.account({ indexable: false });
    expect(undone.osClient.getAll()).toHaveLength(0);
  });

  it('removes existing documents when an actor revokes public search consent', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeCreateNote());
    expect(osClient.getAll()).toHaveLength(1);

    await projector.onApFirehoseEvent({
      origin: 'local',
      actorUri: 'https://pod.example/alice',
      activity: {
        id: 'https://pod.example/alice/activities/actor-update',
        type: 'Update',
        actor: 'https://pod.example/alice',
        object: {
          id: 'https://pod.example/alice',
          type: 'Person',
          preferredUsername: 'alice',
          indexable: false,
        },
      },
    });

    expect(osClient.getAll()).toHaveLength(0);
  });
});

describe('SearchIndexerService pipeline — tombstone / delete', () => {
  it('marks an existing document as deleted on AP tombstone', async () => {
    const { osClient, projector } = buildPipeline();

    // First index the document
    await projector.onApFirehoseEvent(makeCreateNote());
    expect(osClient.getAll()).toHaveLength(1);

    // Then tombstone it
    await projector.onApTombstoneEvent({
      objectId: 'https://pod.example/alice/notes/1',
      actorUri: 'https://pod.example/alice',
      origin: 'local',
    });

    const docs = osClient.getAll();
    // The writer's onDelete with deleteMode 'soft' sets isDeleted = true
    expect(docs[0]!.isDeleted).toBe(true);
  });

  it('ignores a tombstone sent by someone other than the post author', async () => {
    const { osClient, projector } = buildPipeline();
    await projector.onApFirehoseEvent(makeCreateNote());

    await projector.onApTombstoneEvent({
      objectId: 'https://pod.example/alice/notes/1',
      actorUri: 'https://evil.example/mallory',
      origin: 'remote',
    });
    // Same server, different account: still not the author.
    await projector.onApTombstoneEvent({
      objectId: 'https://pod.example/alice/notes/1',
      actorUri: 'https://pod.example/bob',
      origin: 'remote',
    });

    expect(osClient.getAll()[0]!.isDeleted).not.toBe(true);
  });

  it('ignores a tombstone that does not say who sent it', async () => {
    const { osClient, projector } = buildPipeline();
    await projector.onApFirehoseEvent(makeCreateNote());

    await projector.onApTombstoneEvent({
      objectId: 'https://pod.example/alice/notes/1',
      origin: 'remote',
    });

    expect(osClient.getAll()[0]!.isDeleted).not.toBe(true);
  });
});

describe('SearchEventBus — publishBatch', () => {
  it('delivers all events in order', async () => {
    const bus = new SearchEventBus();
    const received: number[] = [];
    bus.on('seq', async (p: any) => { received.push(p.n); });

    await bus.publishBatch([
      { topic: 'seq', event: { n: 1 } as any },
      { topic: 'seq', event: { n: 2 } as any },
      { topic: 'seq', event: { n: 3 } as any },
    ]);

    expect(received).toEqual([1, 2, 3]);
  });
});

// ─── Relay-hydrated Announce (Tier 2 verified) ───────────────────────────────

const AS_PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const RELAYED_NOTE_ID = 'https://origin.example/users/carol/statuses/42';
const RELAYED_AUTHOR = 'https://origin.example/users/carol';

function makeRelayedNote(overrides: Record<string, unknown> = {}) {
  return {
    id: RELAYED_NOTE_ID,
    type: 'Note',
    attributedTo: RELAYED_AUTHOR,
    content: '<p>Relayed #fediverse post</p>',
    searchableBy: AS_PUBLIC,
    to: [AS_PUBLIC],
    cc: [`${RELAYED_AUTHOR}/followers`],
    published: '2026-12-01T10:00:00Z',
    ...overrides,
  };
}

/** The Stream2 event the inbound worker publishes after hydrating a relay Announce. */
function makeHydratedRelayAnnounce(objectOverrides: Record<string, unknown> = {}, metaOverrides: Record<string, unknown> = {}): any {
  return {
    origin: 'remote',
    actorUri: 'https://relay.example/actor',
    receivedAt: Date.now(),
    meta: {
      isPublicActivity: true,
      visibility: 'public',
      relayHydration: {
        relayActorUri: 'https://relay.example/actor',
        objectId: RELAYED_NOTE_ID,
        authorUri: RELAYED_AUTHOR,
        hydratedAt: Date.now(),
      },
      ...metaOverrides,
    } as Record<string, unknown>,
    activity: {
      id: 'https://relay.example/activities/1',
      type: 'Announce',
      actor: 'https://relay.example/actor',
      to: ['https://relay.example/actor/followers'],
      object: makeRelayedNote(objectOverrides),
    } as Record<string, any>,
  };
}

describe('SearchIndexerService pipeline — relay-hydrated Announce', () => {
  it('indexes the hydrated object under its own id, authored by attributedTo (not the relay)', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeHydratedRelayAnnounce());

    const docs = osClient.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.ap?.objectUri).toBe(RELAYED_NOTE_ID);
    expect(docs[0]!.author.apUri).toBe(RELAYED_AUTHOR);
    expect(docs[0]!.text).toBe('Relayed #fediverse post');
    expect(docs[0]!.sourceKind).toBe('remote');
  });

  it('indexes Article and Page objects from a hydrated Announce', async () => {
    for (const type of ['Article', 'Page']) {
      const { osClient, projector } = buildPipeline();
      await projector.onApFirehoseEvent(makeHydratedRelayAnnounce({ type, name: 'Title' }));
      expect(osClient.getAll()).toHaveLength(1);
    }
  });

  it('collapses a hydrated relay Announce and the origin Create of the same post into one document', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeHydratedRelayAnnounce());
    await projector.onApFirehoseEvent({
      origin: 'remote',
      actorUri: RELAYED_AUTHOR,
      receivedAt: Date.now(),
      meta: undefined,
      activity: {
        id: `${RELAYED_NOTE_ID}/activity`,
        type: 'Create',
        actor: RELAYED_AUTHOR,
        to: [AS_PUBLIC],
        object: makeRelayedNote(),
      },
    });

    expect(osClient.getAll()).toHaveLength(1);
  });

  it('still indexes a relayed Create (Mastodon-style relay) exactly as before', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent({
      origin: 'remote',
      actorUri: RELAYED_AUTHOR,
      receivedAt: Date.now(),
      activity: {
        id: `${RELAYED_NOTE_ID}/activity`,
        type: 'Create',
        actor: RELAYED_AUTHOR,
        to: [AS_PUBLIC],
        object: makeRelayedNote(),
      },
    });

    const docs = osClient.getAll();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.author.apUri).toBe(RELAYED_AUTHOR);
  });

  it('does NOT index a relay Announce whose object is still a bare URL', async () => {
    const { osClient, projector } = buildPipeline();
    const event = makeHydratedRelayAnnounce();
    event.activity.object = RELAYED_NOTE_ID;

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('does NOT index when the inline object is not the one Tier 2 verified', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeHydratedRelayAnnounce({ id: 'https://origin.example/users/carol/statuses/43' }));

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('does NOT index a hydrated object that is not public (the relay Announce addressing does not count)', async () => {
    const { osClient, projector } = buildPipeline();
    const event = makeHydratedRelayAnnounce({ to: [`${RELAYED_AUTHOR}/followers`], cc: [] });
    event.activity.to = [AS_PUBLIC];

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('honours an explicit opt-out consent signal on the hydrated event', async () => {
    const { osClient, projector } = buildPipeline();

    await projector.onApFirehoseEvent(makeHydratedRelayAnnounce({}, {
      searchConsent: {
        raw: [],
        isPublic: false,
        explicitlySet: true,
        source: 'actor_indexable',
        objectSearchableBy: [],
        actorSearchableBy: [],
        actorIndexable: false,
        actorIndexableExplicit: true,
      },
    }));

    expect(osClient.getAll()).toHaveLength(0);
  });

  it('does NOT index a local-origin Announce even when marked hydrated', async () => {
    const { osClient, projector } = buildPipeline();
    const event = makeHydratedRelayAnnounce();
    event.origin = 'local';

    await projector.onApFirehoseEvent(event);

    expect(osClient.getAll()).toHaveLength(0);
  });
});

describe('SearchIndexerService OS4b batching — relay-hydrated Announce', () => {
  it('batches a hydrated relay Announce like Create/Note, but not a bare-URL or unverified Announce', async () => {
    const { createSearchIndexerService } = await import('../service/SearchIndexerService.js');
    const service = createSearchIndexerService({ maxBatchSize: 100 }) as any;
    const msg = (event: unknown) => ({ offset: '0', value: Buffer.from(JSON.stringify(event)), headers: {} });

    expect(service.canUseContentBatch('ap.firehose.v1', msg(makeCreateNote()))).toBe(true);
    expect(service.canUseContentBatch('ap.firehose.v1', msg(makeHydratedRelayAnnounce()))).toBe(true);

    const bare = makeHydratedRelayAnnounce();
    bare.activity.object = RELAYED_NOTE_ID;
    expect(service.canUseContentBatch('ap.firehose.v1', msg(bare))).toBe(false);

    const unverified = makeHydratedRelayAnnounce();
    delete (unverified.meta as any).relayHydration;
    expect(service.canUseContentBatch('ap.firehose.v1', msg(unverified))).toBe(false);
  });
});

describe('SearchIndexerService starter pack index', () => {
  const payload = (topic: string) => ({
    batch: { topic, partition: 0 },
    resolveOffset: () => undefined,
    heartbeat: async () => undefined,
  });
  const msg = (event: unknown) => ({ offset: '0', value: Buffer.from(JSON.stringify(event)), headers: {} });

  it('hands public collections and starterpack records to the pack index, and a failing index never holds up search', async () => {
    const { createSearchIndexerService } = await import('../service/SearchIndexerService.js');
    const changes: unknown[] = [];
    let fail = false;
    const service = createSearchIndexerService({
      packIndex: { apply: async (change) => { if (fail) throw new Error('valkey down'); changes.push(change); } },
    }) as any;
    service.projector = { onApFirehoseEvent: async () => undefined };
    service.atProjector = { onAtIngressEvent: async () => undefined, onAtCommitEvent: async () => undefined };

    const curator = 'https://pods.example/alice';
    const collection = {
      origin: 'local',
      activity: {
        type: 'Create',
        actor: curator,
        object: { id: `${curator}/packs/ai`, type: 'FeaturedCollection', attributedTo: curator, name: 'AI', to: ['https://www.w3.org/ns/activitystreams#Public'] },
      },
    };
    await service.processSingleMessage(msg(collection), payload('ap.firehose.v1'));
    await service.processSingleMessage(msg({
      did: 'did:plc:abc', eventType: '#commit',
      commit: { operation: 'create', collection: 'app.bsky.graph.starterpack', rkey: '3mpack', record: { name: 'Birders' } },
    }), payload('at.ingress.v1'));
    // Our own accounts' records on the local commit topic are left to the ActivityPub side.
    await service.processSingleMessage(msg({ did: 'did:plc:local', ops: [] }), payload('at.commit.v1'));
    expect(changes).toMatchObject([
      { kind: 'upsert', pack: { uri: `${curator}/packs/ai`, protocol: 'ap' } },
      { kind: 'upsert', pack: { uri: 'at://did:plc:abc/app.bsky.graph.starterpack/3mpack', protocol: 'at' } },
    ]);

    // A Delete that only reaches the tombstone topic takes the pack out too.
    (service as any).projector.onApTombstoneEvent = async () => undefined;
    await service.processSingleMessage(msg({ objectId: `${curator}/packs/ai`, actorUri: curator, activityId: 'x', deletedAt: 1 }), payload('ap.tombstones.v1'));
    expect(changes.at(-1)).toEqual({ kind: 'remove', uri: `${curator}/packs/ai`, by: curator });

    fail = true;
    const halted = await service.processSingleMessage(msg(collection), payload('ap.firehose.v1'));
    expect(halted).toBe(false);
  });
});

describe('SearchIndexerService pack links', () => {
  it('shows posts to the pack finder from batches and one by one, once each', async () => {
    const { createSearchIndexerService } = await import('../service/SearchIndexerService.js');
    const seen: any[] = [];
    const service = createSearchIndexerService({ maxBatchSize: 100, packLinks: { observeActivity: (activity) => { seen.push(activity); } } }) as any;
    service.writer = { onUpsertBatch: async () => undefined };
    const payload = (topic: string) => ({ batch: { topic, partition: 0 }, resolveOffset: () => undefined, heartbeat: async () => undefined });
    const msg = (event: unknown) => ({ offset: '0', value: Buffer.from(JSON.stringify(event)), headers: {} });

    // An ordinary post, one its author keeps out of search, and one a relay only announced.
    const quiet = makeCreateNote({ meta: { searchConsent: { isPublic: false, explicitlySet: true } } });
    const group = [makeCreateNote(), quiet, makeHydratedRelayAnnounce()].map(msg);
    expect(group.every((message) => service.canUseContentBatch('ap.firehose.v1', message))).toBe(true);
    await service.processContentGroup(group, payload('ap.firehose.v1'));
    expect(seen.map((activity) => activity.type)).toEqual(['Create', 'Create', 'Create']);
    expect(seen[2].object.id).toBe(RELAYED_NOTE_ID);

    service.projector = { onApFirehoseEvent: async () => undefined };
    await service.processSingleMessage(msg({ activity: { type: 'Update', object: { type: 'Note' } } }), payload('ap.firehose.v1'));
    expect(seen).toHaveLength(4);
  });
});

describe('maxRecordLagMs', () => {
  it('measures from the oldest record timestamp', () => {
    expect(maxRecordLagMs([{ timestamp: '1000' }, { timestamp: '400' }, { timestamp: '900' }], 1500)).toBe(1100);
  });

  it('ignores missing or bad timestamps and clamps clock skew', () => {
    expect(maxRecordLagMs([{}, { timestamp: 'x' }], 1500)).toBeNull();
    expect(maxRecordLagMs([{ timestamp: '2000' }], 1500)).toBe(0);
  });
});

describe('deleterOwns', () => {
  const doc = (author: string | undefined, objectUri = 'https://a.example/notes/1') =>
    ({ author: { apUri: author }, ap: { objectUri } }) as any;

  it('accepts the post author only', () => {
    expect(deleterOwns('https://a.example/alice', doc('https://a.example/alice'), 'https://a.example/notes/1')).toBe(true);
    expect(deleterOwns('https://a.example/bob', doc('https://a.example/alice'), 'https://a.example/notes/1')).toBe(false);
  });

  it('falls back to the post server when the document names no author', () => {
    expect(deleterOwns('https://a.example/alice', doc(undefined), 'https://a.example/notes/1')).toBe(true);
    expect(deleterOwns('https://b.example/mallory', doc(undefined), 'https://a.example/notes/1')).toBe(false);
    expect(deleterOwns('not a url', doc(undefined), 'https://a.example/notes/1')).toBe(false);
  });
});
