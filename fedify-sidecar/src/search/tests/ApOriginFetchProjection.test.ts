/**
 * ActivityPub search projection of origin-read posts
 *
 * Posts read from their origin (conversation backfill, origin re-checks), author edits, origin counts and quotes.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { AtSearchProjector } from '../projectors/AtSearchProjector.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { IdentityAliasResolver, ResolvedIdentity } from '../identity/IdentityAliasResolver.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { EventPublisher } from '../../core-domain/events/CoreIdentityEvents.js';
import { SearchPublicUpsertV1, SearchPublicDeleteV1 } from '../events/SearchEvents.js';

// Mock Identity Resolver
class MockIdentityResolver implements IdentityAliasResolver {
  async resolveByCanonicalId(canonicalId: string): Promise<ResolvedIdentity> {
    return {
      canonicalId,
      apUri: `https://ap.example.com/users/${canonicalId}`,
      atDid: `did:plc:${canonicalId}`,
      atHandle: `${canonicalId}.bsky.social`
    };
  }

  async resolveByApUri(apUri: string): Promise<ResolvedIdentity> {
    const id = apUri.split('/').pop() || 'unknown';
    return this.resolveByCanonicalId(id);
  }

  async resolveByAtDid(did: string): Promise<ResolvedIdentity> {
    const id = did.split(':').pop() || 'unknown';
    return this.resolveByCanonicalId(id);
  }
}

// Mock Event Publisher that routes directly to IndexWriter
class DirectEventPublisher implements EventPublisher {
  constructor(private readonly writer: PublicContentIndexWriter) {}

  async publish(topic: string, event: any): Promise<void> {
    if (topic === 'search.public.upsert.v1') {
      await this.writer.onUpsert(event as SearchPublicUpsertV1);
    } else if (topic === 'search.public.delete.v1') {
      await this.writer.onDelete(event as SearchPublicDeleteV1);
    }
  }

  async publishBatch(events: any[]): Promise<void> {
    for (const { topic, event } of events) {
      await this.publish(topic, event);
    }
  }
}
const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const AUTHOR = 'https://remote.example/users/alice';
const POST = 'https://remote.example/notes/1';

// Posts are indexed only with explicit search consent (searchableBy).
function note(extra: Record<string, unknown> = {}) {
  return { type: 'Note', id: POST, attributedTo: AUTHOR, content: '<p>first</p>', to: [PUBLIC], searchableBy: [PUBLIC], ...extra };
}

function originFetched(object: Record<string, unknown>, meta: Record<string, unknown> = {}) {
  return {
    origin: 'remote',
    activity: { id: 'urn:fedify-sidecar:origin-fetch:x', type: 'Create', actor: AUTHOR, object },
    meta: {
      originFetch: { objectId: POST, authorUri: AUTHOR, fetchedAt: Date.now(), via: 'conversation-backfill', ...meta },
    },
  };
}

describe('AP projection of posts read from their origin', () => {
  let osClient: InMemoryOpenSearchClient;
  let projector: ApSearchProjector;

  beforeEach(() => {
    osClient = new InMemoryOpenSearchClient();
    const aliasCache = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(osClient, aliasCache, new DefaultSearchDedupService(aliasCache));
    projector = new ApSearchProjector(new MockIdentityResolver(), new DirectEventPublisher(writer));
  });

  it('indexes a backfilled post with its origin counts and reply link', async () => {
    await projector.onApFirehoseEvent(originFetched(
      note({ inReplyTo: 'https://other.example/notes/0' }),
      { counts: { likeCount: 4, repostCount: 2, replyCount: 1 } },
    ));
    const [doc] = osClient.getAll();
    expect(doc?.ap?.objectUri).toBe(POST);
    expect(doc?.engagement).toEqual({ likeCount: 4, repostCount: 2, replyCount: 1 });
    expect(doc?.replyToStableId).toBeDefined();
  });

  it('indexes a PeerTube video read from its origin or a relay, with its title, page and file', async () => {
    const link = (height: number, extra: Record<string, unknown> = {}) => ({ type: 'Link', mediaType: 'video/mp4', href: `https://remote.example/v/${height}.mp4`, height, width: height * 2, ...extra });
    const video = note({
      type: 'Video', name: 'Tides', attributedTo: [{ type: 'Person', id: AUTHOR }, { type: 'Group', id: 'https://remote.example/c/sea' }],
      url: [
        { type: 'Link', mediaType: 'text/html', href: 'https://remote.example/w/1' },
        { type: 'Link', mediaType: 'application/x-mpegURL', href: 'https://remote.example/v/1.m3u8', tag: [link(2160), link(1080, { size: 200_000_000 }), link(720), link(480)] },
      ],
    });
    const expected = { contentKind: 'article', title: 'Tides', url: 'https://remote.example/w/1', hasMedia: true, mediaCount: 1, mediaItems: [{ url: 'https://remote.example/v/720.mp4', mimeType: 'video/mp4', width: 1440, height: 720 }] };
    await projector.onApFirehoseEvent(originFetched(video));
    expect(osClient.getAll()).toMatchObject([expected]);

    const id = 'https://remote.example/videos/2';
    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { id: 'https://relay.example/a/1', type: 'Announce', actor: 'https://relay.example/actor', object: { ...video, id } },
      meta: { relayHydration: { objectId: id, authorUri: AUTHOR } },
    });
    expect(osClient.getAll().find((doc) => doc.ap?.objectUri === id)).toMatchObject(expected);

    const sound = note({ type: 'Audio', id: 'https://remote.example/uploads/3', name: 'Rain', url: [{ type: 'Link', mediaType: 'audio/ogg', href: 'https://remote.example/3.ogg' }] });
    await projector.onApFirehoseEvent({ origin: 'remote', activity: { type: 'Create', actor: AUTHOR, object: sound } });
    expect(osClient.getAll().find((doc) => doc.ap?.objectUri === sound.id)).toMatchObject({ title: 'Rain', mediaItems: [{ url: 'https://remote.example/3.ogg', mimeType: 'audio/ogg' }] });
  });

  it('refuses an origin-read Create that does not match what was verified', async () => {
    await projector.onApFirehoseEvent(originFetched(note({ id: 'https://remote.example/notes/other' })));
    const wrongActor = originFetched(note());
    wrongActor.activity.actor = 'https://remote.example/users/mallory';
    await projector.onApFirehoseEvent(wrongActor);
    await projector.onApFirehoseEvent({ ...originFetched(note()), origin: 'local' });
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('takes counts from a delivered post and lets the origin refresh them', async () => {
    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { type: 'Create', actor: AUTHOR, object: note({ likes: { type: 'Collection', totalItems: 3 } }) },
    });
    expect(osClient.getAll()[0]?.engagement).toEqual({ likeCount: 3, repostCount: 0, replyCount: 0 });

    await projector.onApFirehoseEvent(originFetched(note(), { counts: { likeCount: 10, replyCount: 5 } }));
    expect(osClient.getAll()[0]?.engagement).toEqual({ likeCount: 10, repostCount: 0, replyCount: 5 });
  });

  it("indexes an author's edit and ignores an Update from anyone else", async () => {
    await projector.onApFirehoseEvent({ origin: 'remote', activity: { type: 'Create', actor: AUTHOR, object: note() } });
    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { type: 'Update', actor: 'https://remote.example/users/mallory', object: note({ content: '<p>defaced</p>' }) },
    });
    expect(osClient.getAll()[0]?.text).toBe('first');

    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { type: 'Update', actor: AUTHOR, object: note({ content: '<p>edited</p>' }) },
    });
    expect(osClient.getAll()).toHaveLength(1);
    expect(osClient.getAll()[0]?.text).toBe('edited');
  });

  it('refuses a remote post whose id is on another host than its author', async () => {
    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { type: 'Create', actor: 'https://evil.example/users/m', object: note({ attributedTo: 'https://evil.example/users/m' }) },
    });
    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { type: 'Update', actor: 'https://evil.example/users/m', object: note({ attributedTo: 'https://evil.example/users/m' }) },
    });
    expect(osClient.getAll()).toHaveLength(0);
  });

  it('indexes Articles and FEP-044f quotes', async () => {
    await projector.onApFirehoseEvent({
      origin: 'remote',
      activity: { type: 'Create', actor: AUTHOR, object: note({ type: 'Article', quote: 'https://q.example/notes/9' }) },
    });
    const [doc] = osClient.getAll();
    expect(doc?.quoteOfStableId).toBeDefined();
  });
});
