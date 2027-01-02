/**
 * A deleted post keeps a tombstone that stops a late copy of it from coming
 * back, without keeping its text, tags or media.
 */

import { describe, expect, it } from 'vitest';
import { PublicContentIndexWriter } from '../writer/PublicContentIndexWriter.js';
import { InMemoryOpenSearchClient } from '../writer/OpenSearchClient.js';
import { InMemorySearchDocAliasCache } from '../writer/SearchDocAliasCache.js';
import { DefaultSearchDedupService } from '../aliases/SearchDedupService.js';
import type { SearchPublicUpsertV1 } from '../events/SearchEvents.js';

const AUTHOR = 'https://mstdn.social/users/dave';
const POST = 'https://mstdn.social/users/dave/statuses/42';

function setup() {
  const store = new InMemoryOpenSearchClient();
  const aliases = new InMemorySearchDocAliasCache();
  const writer = new PublicContentIndexWriter(store, aliases, new DefaultSearchDedupService(aliases));
  return { store, writer };
}

const post = (text: string): SearchPublicUpsertV1 => ({
  upsertKind: 'full',
  stableDocId: `ap:${POST}`,
  protocolSource: 'ap',
  sourceKind: 'remote',
  ap: { objectUri: POST },
  author: { apUri: AUTHOR, handle: 'dave@mstdn.social' },
  content: { text, createdAt: '2026-12-12T18:00:00Z', tags: ['fediverse'] },
  engagement: { likeCount: 3 },
  indexedAt: '2026-12-12T18:00:00Z',
});

describe('deleted post tombstone', () => {
  it('drops the text, tags, author name and counts but keeps the ids', async () => {
    const { store, writer } = setup();
    await writer.onUpsert(post('a long post about the fediverse'));
    await writer.onDelete({ stableDocId: `ap:${POST}`, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: 'x' });

    const [doc] = store.getAll();
    expect(doc).toMatchObject({
      stableDocId: `ap:${POST}`,
      ap: { objectUri: POST },
      author: { apUri: AUTHOR },
      text: '',
      isDeleted: true,
      createdAt: '2026-12-12T18:00:00Z',
    });
    expect(doc?.tags).toBeUndefined();
    expect(doc?.engagement).toBeUndefined();
    expect(doc?.author.handle).toBeUndefined();
    expect(JSON.stringify(doc)).not.toContain('fediverse');
  });

  it('still stops a late copy of the deleted post from coming back', async () => {
    const { store, writer } = setup();
    await writer.onUpsert(post('first version'));
    await writer.onDelete({ stableDocId: `ap:${POST}`, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: 'x' });
    await writer.onUpsert(post('first version'));
    await writer.onUpsert(post('an edit that arrived late'));

    const [doc] = store.getAll();
    expect(doc?.isDeleted).toBe(true);
    expect(doc?.text).toBe('');
  });

  it('keeps a post\'s own search choice, so an account opt-out leaves the tombstone', async () => {
    const { store, writer } = setup();
    await writer.onUpsert({ ...post('text'), searchableByPost: true });
    expect(store.getAll()[0]?.searchableByPost).toBe(true);
    await writer.onDelete({ stableDocId: `ap:${POST}`, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: 'x' });
    await writer.onDeleteByAuthor({
      author: { apUri: AUTHOR },
      reason: 'search_consent_revoked',
      deleteMode: 'hard',
      deletedAt: 'y',
      keepSearchableByPost: true,
    });
    await writer.onUpsert({ ...post('text'), searchableByPost: true });

    const [doc] = store.getAll();
    expect(doc).toMatchObject({ isDeleted: true, text: '', searchableByPost: true });
  });

  it('lets the author delete it again after it is a tombstone', async () => {
    const { store, writer } = setup();
    await writer.onUpsert(post('text'));
    await writer.onDelete({ stableDocId: `ap:${POST}`, reason: 'ap_tombstone', deleteMode: 'soft', deletedAt: 'x' });
    await writer.onDelete({
      stableDocId: `ap:${POST}`,
      reason: 'search_consent_revoked',
      deleteMode: 'hard',
      deletedAt: 'y',
      apOwner: { objectUri: POST, actorUri: AUTHOR },
    });
    expect(store.getAll()).toHaveLength(0);
  });
});
