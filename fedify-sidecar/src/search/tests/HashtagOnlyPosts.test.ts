/**
 * Posts by authors who are out of search, found by their hashtags only (as on
 * Mastodon): what is indexed, what never is, and which queries may return it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApSearchProjector } from '../projectors/ApSearchProjector.js';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { DefaultOpenSearchClient, InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import { DefaultFeedCandidateService } from '../queries/FeedCandidateService.js';
import { HybridQueryBuilder } from '../queries/HybridQueryBuilder.js';
import { normalizePublicSearchConsent, resolvePublicSearchConsent } from '../../utils/searchConsent.js';

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';
const AUTHOR = 'https://remote.example/users/alice';
const FOLLOWERS = `${AUTHOR}/followers`;
const POST = 'https://remote.example/notes/1';
const HIDDEN = { term: { hashtagOnly: true } };

const actor = (extra: Record<string, unknown> = {}) => ({ id: AUTHOR, type: 'Person', ...extra });
const note = (extra: Record<string, unknown> = {}) => ({
  type: 'Note', id: POST, attributedTo: AUTHOR, content: '<p>I love my #cats</p>', to: [PUBLIC], ...extra,
});

describe('hashtag-only posts', () => {
  let store: InMemoryOpenSearchClient;
  let projector: ApSearchProjector;

  beforeEach(() => {
    store = new InMemoryOpenSearchClient();
    const aliases = new InMemorySearchDocAliasCache();
    const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases));
    const identity = async () => ({ apUri: AUTHOR }) as any;
    projector = new ApSearchProjector(
      { resolveByCanonicalId: identity, resolveByApUri: identity, resolveByAtDid: identity } as any,
      {
        publish: async (topic: string, event: any) => {
          if (topic === 'search.public.upsert.v1') await writer.onUpsert(event);
          if (topic === 'search.public.delete.v1') await writer.onDelete(event);
          if (topic === 'search.public.delete-by-author.v1') await writer.onDeleteByAuthor(event);
        },
      } as any,
    );
  });

  /** Sends a post as the inbound worker does: consent travels in meta, the actor as an id. */
  async function send(type: string, object: Record<string, unknown>, author: Record<string, unknown> | null, visibility = 'public') {
    const searchConsent = resolvePublicSearchConsent(object, { attributedToActor: author, actorUnavailable: author === null });
    await projector.onApFirehoseEvent({
      origin: 'remote',
      actorUri: AUTHOR,
      activity: { id: `${POST}#${type}`, type, actor: AUTHOR, object },
      meta: { visibility, isPublicIndexable: searchConsent.isPublic, searchConsent: JSON.parse(JSON.stringify(searchConsent)) },
    } as any);
  }
  const doc = () => store.getAll()[0];

  it.each([
    ['search off', { indexable: false }],
    ['no preference stated', {}],
    ['searchable by followers only', { searchableBy: [FOLLOWERS] }],
  ])('indexes a hashtagged public post for its hashtags: %s', async (_name, extra) => {
    await send('Create', note(), actor(extra));
    expect(doc()).toMatchObject({ hashtagOnly: true, tags: ['cats'], isDeleted: false });
  });

  it('leaves a searchable author fully searchable, with or without hashtags', async () => {
    await send('Create', note(), actor({ indexable: true }));
    expect(doc()).toMatchObject({ hashtagOnly: false });
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown> | null, string?]>([
    ['no hashtag', note({ content: 'I love my cats' }), actor({ indexable: false })],
    ['an opt-out tag on the post', note({ content: '#cats #NoIndex' }), actor({ indexable: false })],
    ['an opt-out tag in the bio', note(), actor({ indexable: false, summary: '<p>Hi #NoAI</p>' })],
    ['noindex on the profile', note(), actor({ noindex: true })],
    ['the post itself limits who can search it', note({ searchableBy: [FOLLOWERS] }), actor({ indexable: false })],
    ['an unread profile', note(), null],
    ['unlisted', note({ to: [FOLLOWERS], cc: [PUBLIC] }), actor({ indexable: false }), 'unlisted'],
    ['followers-only', note({ to: [FOLLOWERS] }), actor({ indexable: false }), 'followers'],
    ['direct', note({ to: ['https://pod.example/bob'] }), actor({ indexable: false }), 'direct'],
    ['not addressed to Public, whatever the metadata says', note({ to: [FOLLOWERS] }), actor({ indexable: false })],
  ])('never indexes: %s', async (_name, object, author, visibility) => {
    await send('Create', object, author, visibility);
    expect(store.getAll()).toEqual([]);
  });

  it('needs the sender to say hashtags are allowed: older Pods do not', async () => {
    const { hashtagDiscoverable: _left, ...old } = resolvePublicSearchConsent(note(), { attributedToActor: actor({ indexable: false }) });
    expect(normalizePublicSearchConsent(old)?.hashtagDiscoverable).toBeUndefined();
    await projector.onApFirehoseEvent({
      origin: 'local', activity: { id: 'x', type: 'Create', actor: AUTHOR, object: note() }, meta: { visibility: 'public', searchConsent: old },
    } as any);
    expect(store.getAll()).toEqual([]);
  });

  it("follows the author's edits in both directions", async () => {
    await send('Create', note(), actor({ indexable: true }));
    await send('Update', note(), actor({ indexable: false }));
    expect(doc()).toMatchObject({ hashtagOnly: true });
    await send('Update', note(), actor({ indexable: true }));
    expect(doc()).toMatchObject({ hashtagOnly: false });
    await send('Update', note(), actor({ indexable: false }));
    await send('Update', note({ content: 'no tags now' }), actor({ indexable: false }));
    expect(store.getAll()).toEqual([]);
  });

  it('does not take a post out of search because a copy arrives without consent, or the profile is unread', async () => {
    await send('Create', note(), actor({ indexable: true }));
    await send('Create', note(), actor());
    await send('Update', note({ content: 'edited #cats' }), null);
    expect(doc()).toMatchObject({ hashtagOnly: false });
  });

  it('narrows hashtagged posts and removes the rest when account search is turned off', async () => {
    await send('Create', note(), actor({ indexable: true }));
    await send('Create', note({ id: 'https://remote.example/notes/2', content: 'plain' }), actor({ indexable: true }));
    const profile = (extra: Record<string, unknown>) => projector.onApFirehoseEvent({
      origin: 'remote', actorUri: AUTHOR, activity: { id: 'u', type: 'Update', actor: AUTHOR, object: actor(extra) },
    } as any);
    await profile({ indexable: false });
    expect(store.getAll()).toHaveLength(1);
    expect(doc()).toMatchObject({ hashtagOnly: true, tags: ['cats'] });
    await profile({ indexable: false, summary: '#NoIndex' });
    expect(store.getAll()).toEqual([]);
  });

  it('narrows before deleting, and reports an incomplete narrowing as a failure', async () => {
    const refresh = vi.fn(async () => ({ body: { _shards: { successful: 1, failed: 0 } } }));
    const updateByQuery = vi.fn(async (_args: any) => ({ body: { timed_out: false, version_conflicts: 0, failures: [], total: 2, updated: 2 } }));
    const deleteByQuery = vi.fn(async (_args: any) => ({ body: { timed_out: false, version_conflicts: 0, failures: [], total: 1, deleted: 1 } }));
    const client = new DefaultOpenSearchClient({ indices: { refresh }, updateByQuery, deleteByQuery });
    await client.deleteByAuthor({ apUri: AUTHOR }, { keepSearchableByPost: true, keepHashtagged: true });
    const kept = [{ term: { searchableByPost: true } }, HIDDEN];
    expect(updateByQuery.mock.calls[0]![0].body.query.bool).toMatchObject({ minimum_should_match: 1, must_not: kept });
    expect(deleteByQuery.mock.calls[0]![0].body.query.bool).toMatchObject({ minimum_should_match: 1, must_not: kept });
    expect(updateByQuery.mock.invocationCallOrder[0]).toBeLessThan(deleteByQuery.mock.invocationCallOrder[0]!);

    updateByQuery.mockResolvedValueOnce({ body: { timed_out: false, version_conflicts: 0, failures: [], total: 2, updated: 1 } });
    await expect(client.deleteByAuthor({ apUri: AUTHOR }, { keepHashtagged: true })).rejects.toThrow('narrowing incomplete');
    expect(deleteByQuery).toHaveBeenCalledTimes(1);
  });

  it('only the hashtag lookup may return them', async () => {
    const search = vi.fn(async (_args: any) => ({ body: { hits: { hits: [] } } }));
    await new DefaultFeedCandidateService({ search }).getCandidates({
      viewerCanonicalId: 'v', feedType: 'topic', limit: 9, interests: ['cats'], followedIds: ['a'],
    });
    const queries = search.mock.calls.map(([args]) => args.body.query.bool);
    expect(queries).toHaveLength(3);
    for (const query of queries) {
      const byTag = JSON.stringify(query).includes('"tags"');
      expect(query.must_not).toEqual(byTag ? undefined : [HIDDEN]);
    }
    const builder = new HybridQueryBuilder();
    expect(builder.buildLexicalQuery('cats').query.bool.must_not).toEqual([HIDDEN]);
    expect(builder.buildSemanticQuery([1]).query.bool.must_not).toEqual([HIDDEN]);
    for (const part of builder.buildHybridQuery('cats', [1]).query.hybrid.queries) {
      expect((part as any).bool.must_not).toEqual([HIDDEN]);
    }
  });
});
