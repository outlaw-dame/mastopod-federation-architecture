import { describe, expect, it } from 'vitest';
import { PublicContentMapping } from '../mappings/PublicContentMapping.js';
import type { PublicContentDocument } from '../models/PublicContentDocument.js';

/**
 * The content index is `dynamic: strict`: a field the writer sends that the
 * mapping lacks makes OpenSearch refuse the whole document. The record below
 * must name every field of PublicContentDocument (the compiler checks), so a
 * new field cannot ship without a decision here.
 */
const DOCUMENT_FIELDS: Record<keyof PublicContentDocument, 'mapped' | 'never-written'> = {
  stableDocId: 'mapped',
  canonicalContentId: 'mapped',
  protocolPresence: 'mapped',
  sourceKind: 'mapped',
  ap: 'mapped',
  at: 'mapped',
  author: 'mapped',
  text: 'mapped',
  searchText: 'mapped',
  textRaw: 'mapped',
  contentKind: 'mapped',
  sourceSafety: 'mapped',
  title: 'mapped',
  summary: 'mapped',
  url: 'mapped',
  publicationUri: 'mapped',
  createdAt: 'mapped',
  updatedAt: 'mapped',
  langs: 'mapped',
  tags: 'mapped',
  emojis: 'mapped',
  replyToStableId: 'mapped',
  quoteOfStableId: 'mapped',
  hasMedia: 'mapped',
  mediaCount: 'mapped',
  mediaItems: 'mapped',
  engagement: 'mapped',
  ranking: 'mapped',
  // The writer deletes these before every write (no vector fields in OS3).
  embedding: 'never-written',
  sparseEmbedding: 'never-written',
  embeddingStatus: 'never-written',
  embeddingUpdatedAt: 'never-written',
  bridge: 'mapped',
  searchableByPost: 'mapped',
  hashtagOnly: 'mapped',
  sourceObservedAt: 'mapped',
  isDeleted: 'mapped',
  indexedAt: 'mapped',
};

describe('public-content mapping', () => {
  const properties = PublicContentMapping.mappings.properties as Record<string, Record<string, unknown>>;

  it('maps every field the writer sends, so the strict mapping refuses none', () => {
    for (const [field, kind] of Object.entries(DOCUMENT_FIELDS)) {
      if (kind === 'mapped') expect(properties[field], field).toBeDefined();
    }
    expect(properties['emojis']).toEqual({ type: 'keyword' });
  });

  it('indexes post text once, as searchable text, with no keyword copy', () => {
    // A keyword copy of the full text cost ~29% of the index, nothing read
    // it, and long CJK posts broke Lucene's 32,766-byte term limit.
    expect(properties['text']).toEqual({ type: 'text', analyzer: 'content_text_analyzer' });
  });
});
