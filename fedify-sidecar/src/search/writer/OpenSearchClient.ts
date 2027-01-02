/**
 * OpenSearch client implementations for the canonical public read projection.
 *
 * Ordinary writes and single-document deletions rely on the index refresh
 * interval. Exceptional author/publication lifecycle purges require a
 * searchable snapshot and complete deletion receipt. OS4b adds bounded
 * `_mget` + `_bulk` capabilities
 * used only by the conservative fresh-document batch path.
 */

import { PublicContentDocument } from '../models/PublicContentDocument.js';
import { PublicAuthorDocument } from '../models/PublicAuthorDocument.js';
import { PublicContentMapping } from '../mappings/PublicContentMapping.js';
import { PublicAuthorMapping } from '../mappings/PublicAuthorMapping.js';
import { OpenSearchClient as IOpenSearchClient, type BulkUpsertResult } from './PublicContentIndexWriter.js';
import { OpenSearchAuthorClient as IOpenSearchAuthorClient } from './PublicAuthorIndexWriter.js';

/** A failed receipt is not evidence that the lifecycle operation completed. */
export class OpenSearchIncompleteOperationError extends Error {}

/** Preserve item-level HTTP status; bulk HTTP success does not imply item success. */
export class OpenSearchBulkItemError extends Error {
  constructor(readonly statusCode: unknown, readonly detail: unknown) {
    super('OpenSearch bulk item failed');
  }
}

/** Exceptional consent/lifecycle purge, not the normal mutation path.
 * Refresh the searchable snapshot before the query, then require a
 * synchronous, complete deletion acknowledgement and refreshed results.
 * This is not a revision fence against a concurrent/replayed upsert. */
async function deleteLifecycleProjection(client: any, index: string, query: Record<string, unknown>): Promise<void> {
  const refreshed = await client.indices.refresh({ index: index });
  const shards = refreshed.body?._shards;
  if (!shards || shards.failed !== 0 ||
      !Number.isSafeInteger(shards.successful) || shards.successful < 1) {
    throw new OpenSearchIncompleteOperationError('OpenSearch lifecycle pre-refresh incomplete');
  }
  const response = await client.deleteByQuery({
    index: index,
    conflicts: 'abort',
    wait_for_completion: true,
    refresh: true,
    body: { query },
  });
  const body = response.body;
  if (!body || body.timed_out !== false || body.version_conflicts !== 0 ||
      !Array.isArray(body.failures) || body.failures.length !== 0 ||
      !Number.isSafeInteger(body.total) || body.total < 0 ||
      !Number.isSafeInteger(body.deleted) || body.deleted !== body.total) {
    throw new OpenSearchIncompleteOperationError('OpenSearch lifecycle deletion incomplete');
  }
}

/** Leaves these documents to be found by hashtag only. As strict about its receipt as the deletion. */
async function narrowToHashtags(client: any, index: string, query: Record<string, unknown>): Promise<void> {
  const refreshed = await client.indices.refresh({ index });
  const shards = refreshed.body?._shards;
  if (!shards || shards.failed !== 0 ||
      !Number.isSafeInteger(shards.successful) || shards.successful < 1) {
    throw new OpenSearchIncompleteOperationError('OpenSearch hashtag narrowing pre-refresh incomplete');
  }
  const response = await client.updateByQuery({
    index,
    conflicts: 'abort',
    wait_for_completion: true,
    refresh: true,
    body: { query, script: { lang: 'painless', source: 'ctx._source.hashtagOnly = true' } },
  });
  const body = response.body;
  if (!body || body.timed_out !== false || body.version_conflicts !== 0 ||
      !Array.isArray(body.failures) || body.failures.length !== 0 ||
      !Number.isSafeInteger(body.total) || body.total < 0 || body.updated !== body.total) {
    throw new OpenSearchIncompleteOperationError('OpenSearch hashtag narrowing incomplete');
  }
}

export class DefaultOpenSearchClient implements IOpenSearchClient {
  private readonly indexName = 'public-content-v1';

  constructor(private readonly client: any) {}

  async get(id: string): Promise<PublicContentDocument | null> {
    try {
      const response = await this.client.get({ index: this.indexName, id });
      return response.body._source as PublicContentDocument;
    } catch (error: any) {
      if (error.meta?.statusCode === 404) return null;
      throw error;
    }
  }

  async getMany(ids: string[]): Promise<Map<string, PublicContentDocument | null>> {
    const result = new Map<string, PublicContentDocument | null>();
    if (ids.length === 0) return result;
    const response = await this.client.mget({
      index: this.indexName,
      body: { ids },
    });
    for (const row of response.body?.docs ?? []) {
      result.set(String(row._id), row.found ? row._source as PublicContentDocument : null);
    }
    for (const id of ids) if (!result.has(id)) result.set(id, null);
    return result;
  }

  async upsert(id: string, doc: Partial<PublicContentDocument>): Promise<void> {
    await this.client.update({
      index: this.indexName,
      id,
      body: { doc, doc_as_upsert: true },
    });
  }

  async upsertMany(entries: Array<{ id: string; doc: Partial<PublicContentDocument> }>): Promise<BulkUpsertResult[]> {
    if (entries.length === 0) return [];
    const body: any[] = [];
    for (const entry of entries) {
      body.push({ update: { _index: this.indexName, _id: entry.id } });
      body.push({ doc: entry.doc, doc_as_upsert: true });
    }
    const response = await this.client.bulk({ body, refresh: false });
    const items = response.body?.items ?? [];
    return entries.map((_, index) => {
      const item = items[index]?.update;
      if (!item || !Number.isInteger(item.status)) {
        return { ok: false, error: new OpenSearchIncompleteOperationError('missing or malformed bulk update result') };
      }
      return item.error || item.status < 200 || item.status >= 300
        ? { ok: false, error: new OpenSearchBulkItemError(item.status, item.error) }
        : { ok: true };
    });
  }

  async replace(id: string, doc: PublicContentDocument): Promise<void> {
    await this.client.index({ index: this.indexName, id, body: doc });
  }

  async updateScripted(id: string, script: string, params: Record<string, any>): Promise<void> {
    await this.client.update({
      index: this.indexName,
      id,
      body: { script: { source: script, params } },
    });
  }

  async delete(id: string): Promise<void> {
    try {
      await this.client.delete({ index: this.indexName, id });
    } catch (error: any) {
      if (error.meta?.statusCode !== 404) throw error;
    }
  }

  async deleteByAuthor(author: {
    canonicalId?: string;
    apUri?: string;
    did?: string;
    handle?: string;
  }, options: { keepSearchableByPost?: boolean; keepHashtagged?: boolean } = {}): Promise<void> {
    const should = [
      author.canonicalId ? { term: { 'author.canonicalId': author.canonicalId } } : null,
      author.apUri ? { term: { 'author.apUri': author.apUri } } : null,
      author.did ? { term: { 'author.did': author.did } } : null,
      author.handle ? { term: { 'author.handle': author.handle } } : null,
    ].filter(Boolean);
    if (should.length === 0) return;
    const kept: Array<Record<string, unknown>> = [
      ...(options.keepSearchableByPost ? [{ term: { searchableByPost: true } }] : []),
      ...(options.keepHashtagged ? [{ term: { hashtagOnly: true } }] : []),
    ];
    if (options.keepHashtagged) {
      // Narrow first, then delete the rest. If the second step fails, the
      // retry finds these already narrowed.
      await narrowToHashtags(this.client, this.indexName, {
        bool: {
          should,
          minimum_should_match: 1,
          filter: [{ exists: { field: 'tags' } }, { term: { isDeleted: false } }],
          must_not: kept,
        },
      });
    }
    await deleteLifecycleProjection(this.client, this.indexName, {
      bool: {
        should,
        minimum_should_match: 1,
        ...(kept.length > 0 ? { must_not: kept } : {}),
      },
    });
  }

  async deleteByPublication(publicationUri: string): Promise<void> {
    await deleteLifecycleProjection(this.client, this.indexName, { term: { publicationUri } });
  }

  async initializeIndex(): Promise<void> {
    const exists = await this.client.indices.exists({ index: this.indexName });
    if (!exists.body) {
      await this.client.indices.create({
        index: this.indexName,
        body: { settings: PublicContentMapping.settings, mappings: PublicContentMapping.mappings },
      });
    }
  }
}

export class InMemoryOpenSearchClient implements IOpenSearchClient {
  private docs = new Map<string, PublicContentDocument>();

  async get(id: string): Promise<PublicContentDocument | null> {
    return this.docs.get(id) || null;
  }

  async getMany(ids: string[]): Promise<Map<string, PublicContentDocument | null>> {
    return new Map(ids.map((id) => [id, this.docs.get(id) ?? null]));
  }

  async upsert(id: string, doc: Partial<PublicContentDocument>): Promise<void> {
    const existing = this.docs.get(id) || ({} as PublicContentDocument);
    this.docs.set(id, { ...existing, ...doc } as PublicContentDocument);
  }

  async upsertMany(entries: Array<{ id: string; doc: Partial<PublicContentDocument> }>): Promise<BulkUpsertResult[]> {
    for (const entry of entries) await this.upsert(entry.id, entry.doc);
    return entries.map(() => ({ ok: true }));
  }

  async updateScripted(id: string, _script: string, params: Record<string, any>): Promise<void> {
    const existing = this.docs.get(id);
    if (!existing) return;
    if (!existing.engagement) existing.engagement = { likeCount: 0, repostCount: 0, replyCount: 0 };
    if (params['likeDelta']) existing.engagement.likeCount += params['likeDelta'];
    if (params['repostDelta']) existing.engagement.repostCount += params['repostDelta'];
    if (params['replyDelta']) existing.engagement.replyCount += params['replyDelta'];
    const origin = existing.bridge?.originEngagement;
    if (origin) {
      if (params['likeDelta']) origin.likeCount = (origin.likeCount ?? 0) + params['likeDelta'];
      if (params['repostDelta']) origin.repostCount = (origin.repostCount ?? 0) + params['repostDelta'];
      if (params['replyDelta']) origin.replyCount = (origin.replyCount ?? 0) + params['replyDelta'];
    }
    if (params['indexedAt']) existing.indexedAt = params['indexedAt'];
    this.docs.set(id, existing);
  }

  async replace(id: string, doc: PublicContentDocument): Promise<void> { this.docs.set(id, { ...doc }); }

  async delete(id: string): Promise<void> { this.docs.delete(id); }

  async deleteByAuthor(author: {
    canonicalId?: string;
    apUri?: string;
    did?: string;
    handle?: string;
  }, options: { keepSearchableByPost?: boolean; keepHashtagged?: boolean } = {}): Promise<void> {
    for (const [id, doc] of this.docs.entries()) {
      if (options.keepSearchableByPost && doc.searchableByPost === true) continue;
      if (
        (author.canonicalId && doc.author?.canonicalId === author.canonicalId) ||
        (author.apUri && doc.author?.apUri === author.apUri) ||
        (author.did && doc.author?.did === author.did) ||
        (author.handle && doc.author?.handle === author.handle)
      ) {
        if (options.keepHashtagged && !doc.isDeleted && (doc.tags?.length ?? 0) > 0) this.docs.set(id, { ...doc, hashtagOnly: true });
        else this.docs.delete(id);
      }
    }
  }

  async deleteByPublication(publicationUri: string): Promise<void> {
    for (const [id, doc] of this.docs.entries()) {
      if (doc.publicationUri === publicationUri) this.docs.delete(id);
    }
  }

  getAll(): PublicContentDocument[] { return Array.from(this.docs.values()); }
}

export class DefaultOpenSearchAuthorClient implements IOpenSearchAuthorClient {
  private readonly indexName = 'public-author-v1';
  constructor(private readonly client: any) {}

  async get(id: string): Promise<PublicAuthorDocument | null> {
    try {
      const response = await this.client.get({ index: this.indexName, id });
      return response.body._source as PublicAuthorDocument;
    } catch (error: any) {
      if (error.meta?.statusCode === 404) return null;
      throw error;
    }
  }

  async upsert(id: string, doc: Partial<PublicAuthorDocument>): Promise<void> {
    await this.client.update({ index: this.indexName, id, body: { doc, doc_as_upsert: true } });
  }

  async delete(id: string): Promise<void> {
    try { await this.client.delete({ index: this.indexName, id }); }
    catch (error: any) { if (error.meta?.statusCode !== 404) throw error; }
  }

  /** Candidate profile reconciliation: exact immutable DID only. */
  async deleteByDid(did: string): Promise<void> {
    if (typeof did !== 'string' || Buffer.byteLength(did) > 2048 || !/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(did)) {
      throw new Error('Invalid profile reconciliation identity');
    }
    await deleteLifecycleProjection(this.client, this.indexName, { term: { did } });
  }

  async initializeIndex(): Promise<void> {
    const exists = await this.client.indices.exists({ index: this.indexName });
    if (!exists.body) {
      await this.client.indices.create({
        index: this.indexName,
        body: { settings: PublicAuthorMapping.settings, mappings: PublicAuthorMapping.mappings },
      });
    }
  }
}

export class InMemoryOpenSearchAuthorClient implements IOpenSearchAuthorClient {
  private docs = new Map<string, PublicAuthorDocument>();
  async get(id: string): Promise<PublicAuthorDocument | null> { return this.docs.get(id) || null; }
  async upsert(id: string, doc: Partial<PublicAuthorDocument>): Promise<void> {
    const existing = this.docs.get(id) || ({} as PublicAuthorDocument);
    this.docs.set(id, { ...existing, ...doc } as PublicAuthorDocument);
  }
  async delete(id: string): Promise<void> { this.docs.delete(id); }
  getAll(): PublicAuthorDocument[] { return Array.from(this.docs.values()); }
}
